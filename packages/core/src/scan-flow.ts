import { balanceKey, binContents, productLocations, type BalanceKey } from './balances';
import { encodeQr, parseQr } from './labels';
import type { MovementDraft } from './outbox';
import { putawayHints, type PlacedBin, type PutawayHints, type RackPlace } from './putaway';
import { ScanSession, type ScanLookup } from './scan';
import type { BinRow, DocumentLineRow, DocumentRow, PackUnitRow, ProductRow, UUID, ZoneType } from './types';
import { formatQty } from './units';
import { scanErrors } from './i18n/uk';

/**
 * Кроки головного екрана сканування (приймання / переміщення / довідка) без залежності від UI.
 * Екран лише показує `state`, передає скани й натискання кнопок і реалізує порти:
 * запис рухів у чергу, діалог підтвердження, звуковий і кольоровий відгук.
 */

export type FlowMode = 'receive' | 'move' | 'info';

export interface FlowLookup extends ScanLookup {
  bin(id: UUID): BinRow | undefined;
  zoneTypeOfBin(binId: UUID): ZoneType | undefined;
  packsOf(productId: UUID): PackUnitRow[];
  findByText(text: string, warehouseId: UUID): { bin?: BinRow; product?: ProductRow };
  documentLines(documentId: UUID): DocumentLineRow[];
  binsOf(warehouseId: UUID): PlacedBin[];
  racksOf(warehouseId: UUID): ReadonlyMap<UUID, RackPlace>;
  zoneType(zoneId: UUID): ZoneType | undefined;
}

export interface FlowPorts {
  /** Записати рухи в чергу. Помилка = нічого не записано, крок не змінюється. */
  record(drafts: MovementDraft[]): Promise<void>;
  /** Діалог «Скасувати / ok». */
  confirm(title: string, message: string, ok: string): Promise<boolean>;
  /** Звук, вібрація, спалах і текст повідомлення. */
  signal(ok: boolean, text: string): void;
  /** Поточні залишки (знімок + черга). Функція, бо залишки змінюються після кожного запису. */
  balances(): ReadonlyMap<BalanceKey, number>;
}

export interface ItemCard {
  product: ProductRow;
  qty: number;
}

export type InfoResult =
  | { kind: 'bin'; bin: BinRow; lines: Array<{ product_id: UUID; product: ProductRow | undefined; qty: number }> }
  | { kind: 'product'; product: ProductRow; lines: Array<{ bin_id: UUID; bin: BinRow | undefined; qty: number }> };

export interface FlowState {
  mode: FlowMode;
  /** Приймання: комірка зони приймання. Переміщення: комірка-джерело. */
  bin: BinRow | null;
  card: ItemCard | null;
  /** Переміщення: обрано «Перенести весь вміст», чекаємо комірку призначення. */
  wholeBin: boolean;
  info: InfoResult | null;
  /** Іде запис або діалог: нові скани ігноруються. */
  busy: boolean;
  /** Приймання за документом: рухи записуються з його id. null — приймання без документа. */
  document: DocumentRow | null;
}

export const flowText = {
  rack: 'Це етикетка стелажа. Скануйте комірку',
  notReceiving: 'Для приймання відскануйте комірку зони «Приймання»',
  emptyBin: 'За обліком комірка порожня — переносити нічого',
  sameBin: 'Це та сама комірка. Відскануйте комірку призначення',
  changeModeTitle: 'Змінити режим?',
  changeModeMessage: 'Поточна картка не записана й буде скасована.',
  changeModeOk: 'Змінити',
  overBookTitle: 'Фактично взято більше, ніж за обліком?',
  overBookOk: 'Так, записати',
  recordFailed: (reason: string) => `Не вдалося записати: ${reason}`,
  unplannedTitle: 'Товару немає в документі',
  unplannedMessage: (product: string, doc: string) => `${product} не очікується за документом ${doc}. Прийняти все одно? Завідувач побачить це як позицію поза документом.`,
  unplannedOk: 'Прийняти',
  unplannedSkipped: 'Не прийнято: товару немає в документі',
};

const EMPTY: Omit<FlowState, 'mode' | 'document'> = { bin: null, card: null, wholeBin: false, info: null, busy: false };

export class ScanFlow {
  private readonly session: ScanSession;
  private _state: FlowState = { mode: 'receive', document: null, ...EMPTY };
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly lookup: FlowLookup,
    private readonly warehouseId: UUID,
    private readonly ports: FlowPorts,
  ) {
    this.session = new ScanSession(lookup, warehouseId);
  }

  get state(): FlowState {
    return this._state;
  }

  /** Для useSyncExternalStore: повертає функцію відписки. */
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getState = (): FlowState => this._state;

  qtyText(product: ProductRow, qty: number): string {
    return formatQty(qty, this.lookup.packsOf(product.id), product.base_unit || 'шт');
  }

  bookQty(productId: UUID, binId: UUID): number {
    return this.ports.balances().get(balanceKey(productId, binId)) ?? 0;
  }

  /** Розміщення: товар узято із зони приймання — куди його покласти (лише підказка). */
  putawayHints(): PutawayHints | null {
    const { mode, bin, card } = this._state;
    if (mode !== 'move' || !bin || !card || this.lookup.zoneTypeOfBin(bin.id) !== 'receiving') return null;
    return putawayHints({
      productId: card.product.id,
      warehouseId: this.warehouseId,
      bins: this.lookup.binsOf(this.warehouseId),
      racks: this.lookup.racksOf(this.warehouseId),
      zoneTypeOf: (z) => this.lookup.zoneType(z),
      balances: this.ports.balances(),
    });
  }

  /** Позиції «всього вмісту» джерела: лише додатні залишки. */
  wholeBinLines(): Array<{ product_id: UUID; product: ProductRow | undefined; qty: number }> {
    if (!this._state.bin) return [];
    return binContents(this.ports.balances(), this._state.bin.id)
      .filter((l) => l.qty > 0)
      .map((l) => ({ ...l, product: this.lookup.product(l.product_id) }));
  }

  // ───────────── дії користувача ─────────────

  async setMode(mode: FlowMode): Promise<void> {
    const s = this._state;
    if (mode === s.mode || s.busy) return;
    if (s.card || s.wholeBin) {
      const yes = await this.guard(() => this.ports.confirm(flowText.changeModeTitle, flowText.changeModeMessage, flowText.changeModeOk));
      if (!yes) return;
    }
    this.session.reset();
    this.set({ mode, ...EMPTY });
  }

  /** Приймання: обрати документ (або null — без документа). Відкрита картка спершу записується в попередній. */
  async setDocument(doc: DocumentRow | null): Promise<void> {
    const s = this._state;
    if (s.busy || s.document?.id === (doc?.id ?? null)) return;
    if (s.card) {
      const ok = await this.guard(() => this.commitReceive());
      if (!ok) return;
    }
    this.set({ document: doc, card: null });
  }

  /** Скан камерою або розпізнаний вміст QR. */
  async scan(raw: string): Promise<void> {
    if (this._state.busy) return;
    await this.guard(() => this.process(raw));
  }

  /** Ручне введення: вміст QR, код комірки або SKU. */
  async manual(text: string): Promise<void> {
    if (parseQr(text).kind !== 'unknown') return this.scan(text);
    const found = this.lookup.findByText(text, this.warehouseId);
    // Код збігся і з коміркою, і з SKU: якщо комірку вже обрано (чекаємо товар) — товар, інакше — комірка.
    const preferProduct = !!found.product && (!found.bin || (this._state.mode !== 'info' && !!this._state.bin));
    if (preferProduct && found.product) return this.scan(encodeQr('product', found.product.label));
    if (found.bin) return this.scan(encodeQr('bin', found.bin.label));
    this.ports.signal(false, scanErrors.not_found);
  }

  setQty(qty: number): void {
    const s = this._state;
    if (!s.card || !Number.isFinite(qty)) return;
    this.set({ card: { ...s.card, qty: Math.max(1, Math.floor(qty)) } });
  }

  /** Приймання: кнопка «Прийняти N». */
  async acceptReceive(): Promise<void> {
    const s = this._state;
    if (s.busy || s.mode !== 'receive' || !s.card || !s.bin) return;
    await this.guard(async () => {
      if (await this.commitReceive()) this.set({ card: null });
    });
  }

  /** Переміщення: «Перенести весь вміст». */
  chooseWholeBin(): void {
    const s = this._state;
    if (s.mode !== 'move' || !s.bin || s.busy) return;
    if (this.wholeBinLines().length === 0) return this.ports.signal(false, flowText.emptyBin);
    this.set({ card: null, wholeBin: true });
  }

  cancelCard(): void {
    if (this._state.busy) return;
    this.set({ card: null, wholeBin: false });
  }

  // ───────────── внутрішнє ─────────────

  private set(patch: Partial<FlowState>): void {
    this._state = { ...this._state, ...patch };
    for (const l of this.listeners) l();
  }

  private async guard<T>(fn: () => Promise<T>): Promise<T> {
    this.set({ busy: true });
    try {
      return await fn();
    } finally {
      this.set({ busy: false });
    }
  }

  private async commit(drafts: MovementDraft[], okText: string): Promise<boolean> {
    try {
      await this.ports.record(drafts);
      this.ports.signal(true, okText);
      return true;
    } catch (e) {
      this.ports.signal(false, flowText.recordFailed(e instanceof Error ? e.message : String(e)));
      return false;
    }
  }

  private commitReceive(): Promise<boolean> {
    const { card, bin } = this._state;
    if (!card || !bin) return Promise.resolve(true);
    const { product, qty } = card;
    return this.commit(
      [{ product_id: product.id, from_bin_id: null, to_bin_id: bin.id, qty_base: qty, ...(this._state.document ? { document_id: this._state.document.id } : {}) }],
      `Прийнято: ${product.name}, ${this.qtyText(product, qty)} → ${bin.code}`,
    );
  }

  private async commitMove(dest: BinRow): Promise<boolean> {
    const { bin: source, card, wholeBin } = this._state;
    if (!source) return false;
    if (wholeBin) {
      const lines = this.wholeBinLines();
      if (lines.length === 0) {
        this.ports.signal(false, flowText.emptyBin);
        return false;
      }
      return this.commit(
        lines.map((l) => ({ product_id: l.product_id, from_bin_id: source.id, to_bin_id: dest.id, qty_base: l.qty })),
        `Перенесено весь вміст ${source.code} → ${dest.code} (${lines.length} поз.)`,
      );
    }
    if (!card) return false;
    const { product, qty } = card;
    const book = this.bookQty(product.id, source.id);
    if (qty > book) {
      const yes = await this.ports.confirm(
        flowText.overBookTitle,
        `${product.name}: за обліком у ${source.code} — ${this.qtyText(product, Math.max(book, 0))}, ` +
          `переносите ${this.qtyText(product, qty)}. Сервер зафіксує розбіжність для завідувача.`,
        flowText.overBookOk,
      );
      if (!yes) return false;
    }
    return this.commit(
      [{ product_id: product.id, from_bin_id: source.id, to_bin_id: dest.id, qty_base: qty }],
      `Перенесено: ${product.name}, ${this.qtyText(product, qty)}, ${source.code} → ${dest.code}`,
    );
  }

  private infoForBin(bin: BinRow): InfoResult {
    return {
      kind: 'bin',
      bin,
      lines: binContents(this.ports.balances(), bin.id).map((l) => ({ ...l, product: this.lookup.product(l.product_id) })),
    };
  }

  private infoForProduct(product: ProductRow): InfoResult {
    return {
      kind: 'product',
      product,
      lines: productLocations(this.ports.balances(), product.id)
        .map((l) => ({ ...l, bin: this.lookup.bin(l.bin_id) }))
        .filter((l) => !l.bin || l.bin.warehouse_id === this.warehouseId)
        .sort((a, b) => (a.bin?.code ?? '').localeCompare(b.bin?.code ?? '', 'uk', { numeric: true })),
    };
  }

  /** Довідка про товар не потребує активної комірки, тому товар шукається напряму. */
  private productForInfo(raw: string): ProductRow | 'not_found' | 'inactive' | null {
    const parsed = parseQr(raw);
    let product: ProductRow | undefined;
    if (parsed.kind === 'product') product = this.lookup.productByLabel(parsed.label);
    else if (parsed.kind === 'pack') {
      const pack = this.lookup.packByLabel(parsed.label);
      product = pack ? this.lookup.product(pack.product_id) : undefined;
    } else return null;
    if (!product) return 'not_found';
    return product.is_active ? product : 'inactive';
  }

  private async process(raw: string): Promise<void> {
    const s = this._state;
    const signal = this.ports.signal;

    if (s.mode === 'info') {
      const product = this.productForInfo(raw);
      if (product === 'not_found') return signal(false, scanErrors.not_found);
      if (product === 'inactive') return signal(false, scanErrors.inactive_product);
      if (product) {
        this.set({ info: this.infoForProduct(product) });
        return signal(true, product.name);
      }
    }

    const prevBin = this.session.activeBin;
    const out = this.session.scan(raw);
    if (out.type === 'error') return signal(false, scanErrors[out.code]);
    if (out.type === 'rack') return signal(false, flowText.rack);

    if (s.mode === 'info') {
      if (out.type === 'bin') {
        this.set({ info: this.infoForBin(out.bin) });
        signal(true, `Комірка ${out.bin.code}`);
      }
      return;
    }

    if (s.mode === 'receive') {
      if (out.type === 'bin') {
        if (this.lookup.zoneTypeOfBin(out.bin.id) !== 'receiving') {
          this.session.activeBin = prevBin;
          return signal(false, flowText.notReceiving);
        }
        if (s.card && s.bin && s.bin.id !== out.bin.id) {
          // Інша комірка приймання: відкрита картка записується в попередню.
          if (!(await this.commitReceive())) {
            this.session.activeBin = prevBin;
            return;
          }
          this.set({ bin: out.bin, card: null });
          return;
        }
        this.set({ bin: out.bin });
        return signal(true, `Комірка приймання ${out.bin.code}`);
      }
      if (s.card && s.card.product.id === out.product.id) {
        this.set({ card: { ...s.card, qty: s.card.qty + out.qty_base } });
        return signal(true, `+${this.qtyText(out.product, out.qty_base)}`);
      }
      // Інший товар: попередня картка спершу записується.
      if (s.card && !(await this.commitReceive())) return;
      if (s.document && !this.lookup.documentLines(s.document.id).some((l) => l.product_id === out.product.id)) {
        const yes = await this.ports.confirm(flowText.unplannedTitle, flowText.unplannedMessage(out.product.name, s.document.number), flowText.unplannedOk);
        if (!yes) {
          this.set({ card: null });
          return signal(false, flowText.unplannedSkipped);
        }
      }
      this.set({ bin: out.bin, card: { product: out.product, qty: out.qty_base } });
      if (!s.card) signal(true, out.product.name);
      return;
    }

    // Переміщення
    if (out.type === 'bin') {
      if (s.bin && (s.card || s.wholeBin)) {
        if (out.bin.id === s.bin.id) {
          this.session.activeBin = s.bin;
          return signal(false, flowText.sameBin);
        }
        // Комірка призначення: записати; джерело лишається активним.
        const ok = await this.commitMove(out.bin);
        this.session.activeBin = s.bin;
        if (ok) this.set({ card: null, wholeBin: false });
        return;
      }
      this.set({ bin: out.bin, card: null, wholeBin: false });
      return signal(true, `Джерело: ${out.bin.code}`);
    }
    if (s.card && s.card.product.id === out.product.id) {
      this.set({ wholeBin: false, card: { ...s.card, qty: s.card.qty + out.qty_base } });
      return signal(true, `+${this.qtyText(out.product, out.qty_base)}`);
    }
    // Призначення ще невідоме — попередня картка замінюється, а не записується.
    this.set({ bin: out.bin, wholeBin: false, card: { product: out.product, qty: out.qty_base } });
    signal(true, s.card ? `Картку замінено: ${out.product.name}` : out.product.name);
  }
}
