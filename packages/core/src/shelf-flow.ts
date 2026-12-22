import { balanceKey } from './balances';
import { scanErrors } from './i18n/uk';
import { encodeQr, parseQr } from './labels';
import type { MovementDraft } from './outbox';
import type { PlacedBin } from './putaway';
import { resolveBin, resolveItem } from './scan';
import { documentFitsMode, flowText, type FlowPorts } from './scan-flow';
import type { BinRow, DocumentLineRow, DocumentRow, PackUnitRow, ProductRow, StorageType, UnitLabelRow, UUID, ZoneType } from './types';
import { UNIT_RETURN_REASON, unitState, unitText, type UnitState } from './unit-flow';
import { formatQty } from './units';

/**
 * Потік товару через полички (вимога власника 22.12.2026), однаковий для наклейок і звичайних кодів товару:
 * - прийняття: спершу поличка, далі товар за товаром на неї, доки не натиснуто «Змінити поличку»;
 * - повернення: так само;
 * - вивантаження: товар → поличка, з якої його взято, і знову товар.
 * Відкритий склад (єдине місце зберігання, товар на підлозі): код складу → вибір «прийняти чи відвантажити» →
 * далі лише товари, місце більше не питаємо.
 *
 * Штука з наклейкою записується самим сканом; коробка — після введення кількості; товар без наклейки
 * накопичується на картці й записується кнопкою, сканом іншого товару або зміною полички.
 */

export type ShelfMode = 'receive' | 'ship' | 'return';

export const RETURN_REASON = 'returned';

export interface ShelfLookup {
  binByLabel(label: string): BinRow | undefined;
  bin(id: UUID): BinRow | undefined;
  binsOf(warehouseId: UUID): PlacedBin[];
  zoneTypeOfBin(binId: UUID): ZoneType | undefined;
  productByLabel(label: string): ProductRow | undefined;
  packByLabel(label: string): PackUnitRow | undefined;
  product(id: UUID): ProductRow | undefined;
  packsOf(productId: UUID): PackUnitRow[];
  unitByLabel(label: string): UnitLabelRow | undefined;
  findByText(text: string, warehouseId: UUID): { bin?: BinRow; product?: ProductRow };
  documentLines(documentId: UUID): DocumentLineRow[];
}

export interface ShelfPorts extends FlowPorts {
  /** Годинник для паузи камери; у тестах підставляється. */
  now?(): number;
}

export interface ShelfCard {
  product: ProductRow;
  /** null — коробку ще не перераховано. */
  qty: number | null;
  /** Кількість підтверджено (введено або накопичено сканами): картку можна записати без кнопки. */
  confirmed: boolean;
  /** null — звичайний код товару чи упаковки, без унікальної наклейки. */
  unit: { label: string; kind: StorageType; bin: BinRow | null } | null;
}

export interface ShelfFlowState {
  mode: ShelfMode;
  /** Поличка, на яку зараз кладуть; на відкритому складі — також місце, з якого вивантажують. */
  shelf: BinRow | null;
  /** Відкритий склад: код відскановано, чекаємо вибору «прийняти чи відвантажити». */
  choice: BinRow | null;
  card: ShelfCard | null;
  /** Прийняття за документом. */
  document: DocumentRow | null;
  busy: boolean;
}

export const shelfText = {
  scanShelf: 'Скануйте поличку',
  scanItem: (shelf: string) => `Поличка ${shelf}: скануйте товар`,
  scanShipItem: 'Скануйте товар для відвантаження',
  scanFloor: 'Скануйте код складу',
  floorFirst: 'Спершу скануйте код складу',
  chooseAction: 'Прийняти чи відвантажити?',
  chooseFirst: 'Спершу оберіть: прийняти чи відвантажити',
  floorOnly: 'На цьому складі одне місце — скануйте товар',
  floorItem: (mode: ShelfMode) => `${{ receive: 'Прийняття', ship: 'Відвантаження', return: 'Повернення' }[mode]}: скануйте товар`,
  scanSource: (shelf?: string) => `Скануйте поличку, з якої берете${shelf ? ` (за обліком ${shelf})` : ''}`,
  enterQty: 'Введіть кількість у коробці',
  shelfFirst: 'Спершу скануйте поличку',
  itemFirst: 'Спершу скануйте товар',
  shelfChosen: (shelf: string) => `Поличка ${shelf}`,
  shelfLocked: (shelf: string) => `Зараз вибрано поличку ${shelf}. Щоб узяти іншу, натисніть «Змінити поличку»`,
  wrongZone: 'Класти можна на поличку зберігання або в зону приймання',
  qtyFirst: 'Спершу введіть кількість у коробці або скасуйте картку',
  finishFirst: (name: string) => `Спершу скануйте поличку, з якої взято: ${name}`,
  alreadyShipped: 'Цю наклейку вже вивантажено. Якщо товар повернувся, оберіть «Повернення»',
  noReceivingBin: 'На складі немає комірки приймання — зверніться до завідувача',
  noShippingBin: 'На складі немає комірки відвантаження — зверніться до завідувача',
  shipFromTransit: 'Товар «В дорозі» спершу прийміть на склад',
  otherShelfTitle: 'Товар на іншій поличці?',
  otherShelfMessage: (name: string, book: string, actual: string) => `${name}: за обліком лежить на ${book}, а ви взяли з ${actual}. Записати, що взято з ${actual}?`,
  shipped: (name: string, qty: string, shelf: string) => `Вивантажено: ${name}, ${qty} ← ${shelf}`,
  received: (name: string, qty: string, shelf: string) => `Прийнято: ${name}, ${qty} → ${shelf}`,
  returned: (name: string, qty: string, shelf: string) => `Повернено: ${name}, ${qty} → ${shelf}`,
};

/** Що робити далі — один рядок поверх камери. openFloor — на складі єдине місце зберігання. */
export function shelfPrompt(s: ShelfFlowState, openFloor = false): string {
  if (s.choice) return shelfText.chooseAction;
  if (openFloor && !s.shelf) return shelfText.scanFloor;
  if (s.shelf && (openFloor || s.mode === 'ship') && (!s.card || s.card.confirmed)) return shelfText.floorItem(s.mode);
  if (s.mode === 'ship') return s.card ? shelfText.scanSource(s.card.unit?.bin?.code) : shelfText.scanShipItem;
  if (!s.shelf) return shelfText.scanShelf;
  if (s.card?.unit && !s.card.confirmed) return shelfText.enterQty;
  return shelfText.scanItem(s.shelf.code);
}

/** Камера бачить оброблений код ще якийсь час: доки він у кадрі, не повторюємо ні дію, ні звук помилки. */
const LINGER_MS = 3000;

export class ShelfFlow {
  private _state: ShelfFlowState = { mode: 'receive', shelf: null, choice: null, card: null, document: null, busy: false };
  private readonly listeners = new Set<() => void>();
  private lingering: { raw: string; at: number } | null = null;

  constructor(
    private readonly lookup: ShelfLookup,
    private readonly warehouseId: UUID,
    private readonly ports: ShelfPorts,
  ) {}

  get state(): ShelfFlowState {
    return this._state;
  }
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  getState = (): ShelfFlowState => this._state;

  qtyText(product: ProductRow, qty: number): string {
    return formatQty(qty, this.lookup.packsOf(product.id), product.base_unit || 'шт');
  }

  /** Єдине місце зберігання складу: полички скрізь ті самі, тож питати про них нема сенсу. */
  openFloor(): BinRow | null {
    const places = this.lookup.binsOf(this.warehouseId).filter((b) => b.is_active && this.lookup.zoneTypeOfBin(b.id) === 'storage');
    return places.length === 1 ? places[0]! : null;
  }

  // ───────────── дії користувача ─────────────

  /** Вийти з режиму: незаписану картку — лише після підтвердження. false — користувач лишається. */
  async leave(): Promise<boolean> {
    if (this._state.busy) return false;
    if (this._state.card) {
      const yes = await this.guard(() => this.ports.confirm(flowText.changeModeTitle, flowText.changeModeMessage, flowText.changeModeOk));
      if (!yes) return false;
    }
    this.lingering = null;
    this.set({ shelf: null, choice: null, card: null });
    return true;
  }

  async setMode(mode: ShelfMode): Promise<boolean> {
    if (mode === this._state.mode) return true;
    if (!(await this.leave())) return false;
    this.set({ mode });
    return true;
  }

  /** Обрати документ приймання (null — без документа). Відкрита картка спершу записується в попередній. */
  async setDocument(document: DocumentRow | null): Promise<void> {
    const s = this._state;
    if (s.busy || s.document?.id === document?.id || (document && !documentFitsMode(document, 'receive', this.warehouseId))) return;
    await this.guard(async () => {
      if (await this.settle()) this.set({ document });
    });
  }

  /** Відкритий склад: що робимо з товарами, які зараз скануватимуть. */
  choose(mode: 'receive' | 'ship'): boolean {
    const { busy, choice } = this._state;
    if (busy || !choice) return false;
    // Код складу ще може бути в кадрі: не питати вдруге одразу після відповіді.
    if (this.lingering) this.lingering.at = this.now();
    this.set({ mode, shelf: choice, choice: null });
    this.ports.signal(true, shelfText.floorItem(mode));
    return true;
  }

  /** «Змінити поличку» (на відкритому складі — «Змінити дію»): записати відкриту картку й чекати нового вибору. */
  async changeShelf(): Promise<void> {
    if (this._state.busy || !this._state.shelf) return;
    await this.guard(async () => {
      if (!(await this.settle())) return;
      this.lingering = null;
      const { shelf, mode } = this._state;
      const floor = mode !== 'return' && shelf?.id === this.openFloor()?.id;
      this.set({ shelf: null, choice: floor ? shelf : null });
    });
  }

  setQty(qty: number): void {
    const card = this._state.card;
    if (!card || !Number.isFinite(qty)) return;
    const n = Math.floor(qty);
    if (!card.unit) return this.set({ card: { ...card, qty: Math.max(1, n) } });
    // Кількість наклейки вводять лише для коробки, яку кладуть; вивантажується вона цілою.
    if (this._state.mode === 'ship' || card.unit.kind !== 'box') return;
    this.set({ card: { ...card, qty: n > 0 ? n : null, confirmed: n > 0 } });
  }

  /** Кнопка «Прийняти N» / «Повернути N» / «Відвантажити N». */
  async accept(): Promise<void> {
    const { busy, mode, card } = this._state;
    if (busy || (mode === 'ship' && !this._state.shelf) || !card?.qty) return;
    await this.guard(async () => {
      if (await this.store(card)) this.set({ card: null });
    });
  }

  cancelCard(): void {
    if (!this._state.busy) this.set({ card: null });
  }

  /** Скан камерою. */
  async scan(raw: string): Promise<void> {
    if (this._state.busy) return;
    const at = this.now();
    if (this.lingering?.raw === raw && at - this.lingering.at < LINGER_MS) {
      this.lingering.at = at;
      return;
    }
    await this.guard(() => this.process(raw));
  }

  /** Ручне введення: вміст QR, код полички або артикул. */
  async manual(text: string): Promise<void> {
    if (this._state.busy) return;
    if (parseQr(text).kind !== 'unknown') return this.guard(() => this.process(text));
    const { bin, product } = this.lookup.findByText(text, this.warehouseId);
    const { mode, card, shelf } = this._state;
    const wantsBin = !shelf && (mode !== 'ship' || !!card || !!this.openFloor());
    if (bin && (wantsBin || !product)) return this.guard(() => this.process(encodeQr('bin', bin.label)));
    if (product) return this.guard(() => this.process(encodeQr('product', product.label)));
    this.ports.signal(false, scanErrors.not_found);
  }

  // ───────────── скани ─────────────

  private async process(raw: string): Promise<void> {
    const p = parseQr(raw);
    switch (p.kind) {
      case 'unknown':
        return this.ports.signal(false, scanErrors.unknown_code);
      case 'rack':
        return this.ports.signal(false, flowText.rack);
      case 'bin':
        return this.scanBin(p.label, raw);
      case 'unit':
        return this.scanUnit(p.product, p.label, raw);
      case 'product':
      case 'pack':
        return this.scanProduct({ kind: p.kind, label: p.label });
    }
  }

  private async scanBin(label: string, raw: string): Promise<void> {
    const { mode, shelf, card } = this._state;
    const signal = this.ports.signal;
    const bin = resolveBin(this.lookup, this.warehouseId, label);
    if (typeof bin === 'string') return signal(false, scanErrors[bin]);
    const floor = this.openFloor();
    if (floor?.id === bin.id && mode !== 'return') {
      if (!(await this.settle())) return;
      this.linger(raw);
      this.set({ shelf: null, choice: floor });
      return signal(true, shelfText.chooseAction);
    }
    if (this._state.choice) return signal(false, shelfText.chooseFirst);
    if (floor && floor.id !== bin.id) return signal(false, shelf ? shelfText.floorOnly : shelfText.floorFirst);
    if (mode === 'ship') {
      if (!card) return signal(false, shelfText.itemFirst);
      if (await this.take(card, bin)) {
        this.linger(raw);
        this.set({ card: null });
      }
      return;
    }
    // Чужа поличка в кадрі не має непомітно перемкнути приймання — лише кнопка.
    if (shelf) return shelf.id === bin.id ? signal(true, floor ? shelfText.floorItem(mode) : shelfText.scanItem(shelf.code)) : signal(false, shelfText.shelfLocked(shelf.code));
    const zone = this.lookup.zoneTypeOfBin(bin.id);
    if (zone !== 'storage' && zone !== 'receiving') return signal(false, shelfText.wrongZone);
    this.linger(raw);
    this.set({ shelf: bin });
    signal(true, floor ? shelfText.floorItem(mode) : shelfText.shelfChosen(bin.code));
  }

  private async scanUnit(productLabel: string, label: string, raw: string): Promise<void> {
    const { mode, shelf, card } = this._state;
    const signal = this.ports.signal;
    const missing = this.placeProblem();
    if (missing) return signal(false, missing);
    const product = this.lookup.productByLabel(productLabel);
    if (!product) return signal(false, unitText.productUnknown);
    const snapshot = this.lookup.unitByLabel(label);
    const st = unitState(snapshot, this.ports.unsynced?.() ?? [], label);
    const kind: StorageType = snapshot?.kind ?? product.storage_type ?? 'piece';
    const bin = st?.bin_id ? (this.lookup.bin(st.bin_id) ?? null) : null;
    const repeated = card?.unit?.label === label;

    if (mode === 'ship') {
      if (repeated && !shelf) return signal(true, shelfText.scanSource(bin?.code));
      if (card && !shelf) return signal(false, shelfText.finishFirst(card.product.name));
      if (!st || st.status === 'printed' || st.status === 'lost') return signal(false, unitText.notInStock);
      if (st.status === 'shipped') return signal(false, unitText.alreadyShipped);
      if (!bin || bin.warehouse_id !== this.warehouseId) return signal(false, unitText.otherWarehouse);
      if (this.lookup.zoneTypeOfBin(bin.id) === 'transit') return signal(false, shelfText.shipFromTransit);
      const picked: ShelfCard = { product, qty: st.qty, confirmed: true, unit: { label, kind, bin } };
      if (shelf) {
        // Звідки взято — відомо: сам скан вивантажує.
        if (!(await this.settle())) return;
        this.linger(raw);
        await this.take(picked, shelf);
        return;
      }
      this.linger(raw);
      this.set({ card: picked });
      return signal(true, shelfText.scanSource(bin.code));
    }

    if (repeated) return signal(true, shelfText.enterQty);
    const problem = this.unitProblem(st, bin);
    if (problem) return signal(false, problem);
    if (!(await this.settle())) return;
    if (!(await this.allowedByDocument(product))) return;

    // Штука й коробка з дороги мають відому кількість: сам скан кладе їх на поличку.
    const inTransit = st?.status === 'in_stock';
    const next: ShelfCard = {
      product,
      qty: kind === 'piece' ? 1 : (st?.status === 'lost' ? null : (st?.qty ?? null)),
      confirmed: kind === 'piece' || inTransit,
      unit: { label, kind, bin: inTransit ? bin : null },
    };
    this.linger(raw);
    if (next.confirmed) {
      // Не записалося — картка лишається на екрані, щоб повторити кнопкою.
      if (!(await this.put(next))) this.set({ card: next });
      return;
    }
    this.set({ card: next });
    signal(true, mode === 'return' ? unitText.returnQty : st?.status === 'lost' ? unitText.foundBox : shelfText.enterQty);
  }

  /** Чого бракує, перш ніж сканувати товар. */
  private placeProblem(): string | null {
    const { mode, shelf, choice } = this._state;
    if (choice) return shelfText.chooseFirst;
    if (shelf) return null;
    if (this.openFloor()) return shelfText.floorFirst;
    return mode === 'ship' ? null : shelfText.shelfFirst;
  }

  /** Чому наклейку не можна покласти в поточному режимі. */
  private unitProblem(st: UnitState | null, bin: BinRow | null): string | null {
    if (this._state.mode === 'return') {
      if (st?.status === 'in_stock') return unitText.inStockNoReturn(bin?.code ?? '?');
      // Телефон знає вивантажені з цього складу; невідома — ще не прийнята (надруковані на телефон не йдуть).
      return st?.status === 'shipped' ? null : unitText.notShipped;
    }
    if (st?.status === 'shipped') return shelfText.alreadyShipped;
    if (st?.status !== 'in_stock') return null;
    const arriving = bin && bin.warehouse_id === this.warehouseId && this.lookup.zoneTypeOfBin(bin.id) === 'transit';
    return arriving ? null : unitText.alreadyInStock(bin?.code ?? '?');
  }

  private async scanProduct(p: { kind: 'product' | 'pack'; label: string }): Promise<void> {
    const { mode, shelf, card } = this._state;
    const signal = this.ports.signal;
    const missing = this.placeProblem();
    if (missing) return signal(false, missing);
    const item = resolveItem(this.lookup, p);
    if (typeof item === 'string') return signal(false, scanErrors[item]);
    const { product, qty_base } = item;
    if (card && !card.unit && card.product.id === product.id) {
      this.set({ card: { ...card, qty: (card.qty ?? 0) + qty_base } });
      return signal(true, `+${this.qtyText(product, qty_base)}`);
    }
    if (mode === 'ship' && !shelf) {
      if (card) return signal(false, shelfText.finishFirst(card.product.name));
    } else {
      if (!(await this.settle())) return;
      if (!(await this.allowedByDocument(product))) return;
    }
    this.set({ card: { product, qty: qty_base, confirmed: true, unit: null } });
    // Після запису попередньої картки на екрані лишається її підсумок.
    if (!card) signal(true, product.name);
  }

  // ───────────── записи ─────────────

  /** Записати відкриту картку перед наступним кроком. false — крок робити не можна. */
  private async settle(): Promise<boolean> {
    const card = this._state.card;
    if (!card) return true;
    if (!card.confirmed) {
      this.ports.signal(false, shelfText.qtyFirst);
      return false;
    }
    if (!(await this.store(card))) return false;
    this.set({ card: null });
    return true;
  }

  private async allowedByDocument(product: ProductRow): Promise<boolean> {
    const doc = this.activeDocument();
    if (!doc || this.lookup.documentLines(doc.id).some((l) => l.product_id === product.id)) return true;
    if (await this.ports.confirm(flowText.unplannedTitle, flowText.unplannedMessage(product.name, doc.number), flowText.unplannedOk)) return true;
    this.ports.signal(false, flowText.unplannedSkipped);
    return false;
  }

  private activeDocument(): DocumentRow | null {
    return this._state.mode === 'receive' ? this._state.document : null;
  }

  /** Записати картку з вибраним місцем: на нього або з нього. */
  private async store(card: ShelfCard): Promise<boolean> {
    const { mode, shelf } = this._state;
    return mode === 'ship' ? !!shelf && this.take(card, shelf) : this.put(card);
  }

  /** Покласти товар картки на вибрану поличку. */
  private async put(card: ShelfCard): Promise<boolean> {
    const { shelf, mode } = this._state;
    if (!shelf || !card.qty) return false;
    const { product, qty, unit } = card;
    const doc = this.activeDocument();
    const okText = (mode === 'return' ? shelfText.returned : shelfText.received)(product.name, this.qtyText(product, qty), shelf.code);
    const base = { product_id: product.id, qty_base: qty };

    if (unit) {
      const fromTransit = unit.bin !== null;
      // Прихід ззовні рахує накладна, прихід із «В дорозі» — документ між складами.
      const docId = doc && (doc.type === 'inter_transfer') === fromTransit ? { document_id: doc.id } : {};
      const reason = mode === 'return' ? { reason: UNIT_RETURN_REASON } : {};
      return this.commit([{ ...base, from_bin_id: unit.bin?.id ?? null, to_bin_id: shelf.id, unit_code: unit.label, ...docId, ...reason }], okText);
    }

    if (doc?.type === 'inter_transfer') {
      const transit = this.serviceBin('transit');
      if (!transit) return this.fail(flowText.noTransitBin);
      const inTransit = this.bookQty(product.id, transit.id);
      if (qty > inTransit) {
        const yes = await this.ports.confirm(
          flowText.overTransitTitle,
          `${product.name}: у дорозі за обліком ${this.qtyText(product, Math.max(inTransit, 0))}, приймаєте ${this.qtyText(product, qty)}. Сервер зафіксує розбіжність для завідувача.`,
          flowText.overBookOk,
        );
        if (!yes) return false;
      }
      return this.commit([{ ...base, from_bin_id: transit.id, to_bin_id: shelf.id, document_id: doc.id }], okText);
    }

    const entry = { ...base, from_bin_id: null, ...(doc ? { document_id: doc.id } : {}), ...(mode === 'return' ? { reason: RETURN_REASON } : {}) };
    if (this.lookup.zoneTypeOfBin(shelf.id) === 'receiving') return this.commit([{ ...entry, to_bin_id: shelf.id }], okText);
    // Товар без наклейки база приймає ззовні лише в зону приймання: записуємо прихід туди й одразу розміщення.
    const receiving = this.serviceBin('receiving');
    if (!receiving) return this.fail(shelfText.noReceivingBin);
    return this.commit([{ ...entry, to_bin_id: receiving.id }, { ...base, from_bin_id: receiving.id, to_bin_id: shelf.id }], okText);
  }

  /** Вивантажити товар картки з полички. */
  private async take(card: ShelfCard, shelf: BinRow): Promise<boolean> {
    const { product, qty, unit } = card;
    if (!qty) return false;
    const zone = this.lookup.zoneTypeOfBin(shelf.id);
    if (zone === 'transit') return this.fail(shelfText.shipFromTransit);
    const okText = shelfText.shipped(product.name, this.qtyText(product, qty), shelf.code);
    const base = { product_id: product.id, qty_base: qty };

    if (unit) {
      const ship = { ...base, from_bin_id: shelf.id, to_bin_id: null, unit_code: unit.label, reason: 'unit_shipped' };
      if (!unit.bin || unit.bin.id === shelf.id) return this.commit([ship], okText);
      const yes = await this.ports.confirm(shelfText.otherShelfTitle, shelfText.otherShelfMessage(product.name, unit.bin.code, shelf.code), flowText.overBookOk);
      if (!yes) return false;
      // Хтось переклав коробку без скану: спершу виправляємо місце, потім вивантажуємо з нього.
      return this.commit([{ ...base, from_bin_id: unit.bin.id, to_bin_id: shelf.id, unit_code: unit.label }, ship], okText);
    }

    const book = this.bookQty(product.id, shelf.id);
    if (qty > book) {
      const yes = await this.ports.confirm(
        flowText.overBookTitle,
        `${product.name}: за обліком у ${shelf.code} — ${this.qtyText(product, Math.max(book, 0))}, вивантажуєте ${this.qtyText(product, qty)}. Сервер зафіксує розбіжність для завідувача.`,
        flowText.overBookOk,
      );
      if (!yes) return false;
    }
    if (zone === 'shipping') return this.commit([{ ...base, from_bin_id: shelf.id, to_bin_id: null }], okText);
    // Списання товару без наклейки база приймає лише із зони відвантаження.
    const shipping = this.serviceBin('shipping');
    if (!shipping) return this.fail(shelfText.noShippingBin);
    return this.commit([{ ...base, from_bin_id: shelf.id, to_bin_id: shipping.id }, { ...base, from_bin_id: shipping.id, to_bin_id: null }], okText);
  }

  private bookQty(productId: UUID, binId: UUID): number {
    return this.ports.balances().get(balanceKey(productId, binId)) ?? 0;
  }

  private serviceBin(zone: ZoneType): BinRow | undefined {
    return this.lookup.binsOf(this.warehouseId).find((b) => b.is_active && this.lookup.zoneTypeOfBin(b.id) === zone);
  }

  private fail(text: string): false {
    this.ports.signal(false, text);
    return false;
  }

  private async commit(drafts: MovementDraft[], okText: string): Promise<boolean> {
    try {
      await this.ports.record(drafts);
    } catch (e) {
      return this.fail(flowText.recordFailed(e instanceof Error ? e.message : String(e)));
    }
    this.ports.signal(true, okText);
    return true;
  }

  private linger(raw: string): void {
    this.lingering = { raw, at: this.now() };
  }

  private now(): number {
    return this.ports.now?.() ?? Date.now();
  }

  private set(patch: Partial<ShelfFlowState>): void {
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
}
