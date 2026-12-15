import { binContents, type BalanceKey } from './balances';
import { encodeQr, parseQr } from './labels';
import type { BinCountDraft, OutboxEntry } from './outbox';
import { pickRouteKey } from './picking';
import { ScanSession, type ScanLookup } from './scan';
import type { BinRow, CountedBinRow, DiscrepancyRow, DocumentLineRow, DocumentRow, PackUnitRow, ProductRow, UUID, ZoneType } from './types';
import { formatQty } from './units';
import { scanErrors } from './i18n/uk';

/**
 * Інвентаризація на телефоні (ТЗ, «Інвентаризація»): комірник сканує комірку і все, що в ній
 * лежить, і натискає «Комірку перераховано». Очікувані кількості приховані, доки комірник сам
 * не попросить їх показати (сліпий перерахунок). Порожня комірка підтверджується окремо.
 */

type PlacedBin = BinRow & { level?: number | null; position?: number | null };

export interface InventoryLookup extends ScanLookup {
  bin(id: UUID): BinRow | undefined;
  packsOf(productId: UUID): PackUnitRow[];
  zoneType(zoneId: UUID): ZoneType | undefined;
  binsOf(warehouseId: UUID): PlacedBin[];
  racksOf(warehouseId: UUID): ReadonlyMap<UUID, { code?: string }>;
  documentLines(documentId: UUID): DocumentLineRow[];
  countedBins(documentId: UUID): CountedBinRow[];
  discrepancies(): DiscrepancyRow[];
  findByText(text: string, warehouseId: UUID): { bin?: BinRow; product?: ProductRow };
}

export interface InventoryPorts {
  recordCount(draft: BinCountDraft): Promise<void>;
  confirm(title: string, message: string, ok: string): Promise<boolean>;
  signal(ok: boolean, text: string): void;
  balances(): ReadonlyMap<BalanceKey, number>;
  /** Власні перерахунки, яких ще немає в репліці (не відправлені або відправлені після курсора). */
  unsyncedCounts(): ReadonlyArray<{ document_id: UUID; bin_id: UUID; counted_at_device: string }>;
}

export interface CountLine {
  product: ProductRow;
  qty: number;
}

export interface InventoryState {
  document: DocumentRow | null;
  bin: BinRow | null;
  lines: CountLine[];
  /** Наклейки, уже пораховані в цій комірці (кожна — один раз), з товаром рядка. */
  units: Array<{ label: string; product_id: UUID }>;
  /** Показати облікові кількості (за замовчуванням приховано). */
  showBook: boolean;
  busy: boolean;
}

export interface InventoryProgress {
  total: number;
  counted: number;
  /** Комірки, які завідувач відправив на повторний перерахунок і які ще не перераховано. */
  recount: BinRow[];
  /** Ще не пораховані комірки завдання в порядку обходу. */
  remaining: BinRow[];
}

export const inventoryText = {
  noDocument: 'Спершу оберіть завдання інвентаризації',
  outOfScope: (bin: string) => `Комірка ${bin} не входить у завдання`,
  finishFirst: 'Спершу натисніть «Комірку перераховано» або скасуйте перерахунок',
  rack: 'Це етикетка стелажа. Скануйте комірку',
  emptyTitle: 'Комірка порожня?',
  emptyMessage: (bin: string) => `Підтвердити, що в ${bin} нічого немає?`,
  emptyOk: 'Так, порожня',
  unitTwice: 'Цю наклейку вже пораховано в комірці',
  recorded: (bin: string, n: number) => (n === 0 ? `${bin}: порожня, записано` : `${bin}: перераховано, позицій ${n}`),
  recordFailed: (reason: string) => `Не вдалося записати: ${reason}`,
};

export class InventoryFlow {
  private readonly session: ScanSession;
  private _state: InventoryState = { document: null, bin: null, lines: [], units: [], showBook: false, busy: false };
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly lookup: InventoryLookup,
    private readonly warehouseId: UUID,
    private readonly ports: InventoryPorts,
  ) {
    this.session = new ScanSession(lookup, warehouseId);
  }

  get state(): InventoryState {
    return this._state;
  }
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  getState = (): InventoryState => this._state;

  qtyText(product: ProductRow, qty: number): string {
    return formatQty(qty, this.lookup.packsOf(product.id), product.base_unit || 'шт');
  }

  setDocument(doc: DocumentRow | null): void {
    if (this._state.busy || this._state.document?.id === doc?.id) return;
    if (this._state.lines.length) return this.ports.signal(false, inventoryText.finishFirst);
    this.session.reset();
    this.set({ document: doc, bin: null, lines: [], units: [] });
  }

  toggleBook(): void {
    this.set({ showBook: !this._state.showBook });
  }

  /** Облікова кількість товару в поточній комірці (показується лише на вимогу). */
  bookLines(): Array<{ product_id: UUID; product: ProductRow | undefined; qty: number }> {
    const bin = this._state.bin;
    if (!bin) return [];
    return binContents(this.ports.balances(), bin.id).map((l) => ({ ...l, product: this.lookup.product(l.product_id) }));
  }

  setQty(productId: UUID, qty: number): void {
    if (!Number.isFinite(qty)) return;
    const n = Math.max(0, Math.floor(qty));
    this.set({ lines: this._state.lines.map((l) => (l.product.id === productId ? { ...l, qty: n } : l)) });
  }

  removeLine(productId: UUID): void {
    this.set({
      lines: this._state.lines.filter((l) => l.product.id !== productId),
      units: this._state.units.filter((u) => u.product_id !== productId),
    });
  }

  cancelBin(): void {
    if (this._state.busy) return;
    this.session.reset();
    this.set({ bin: null, lines: [], units: [] });
  }

  async scan(raw: string): Promise<void> {
    if (this._state.busy) return;
    this.process(raw);
  }

  async manual(text: string): Promise<void> {
    if (parseQr(text).kind !== 'unknown') return this.scan(text);
    const found = this.lookup.findByText(text, this.warehouseId);
    const preferProduct = !!found.product && (!found.bin || !!this._state.bin);
    if (preferProduct && found.product) return this.scan(encodeQr('product', found.product.label));
    if (found.bin) return this.scan(encodeQr('bin', found.bin.label));
    this.ports.signal(false, scanErrors.not_found);
  }

  /** «Комірку перераховано»: записує перерахунок (порожній — після підтвердження). */
  async finishBin(): Promise<void> {
    const { document, bin, lines, busy } = this._state;
    if (busy || !document || !bin) return;
    this.set({ busy: true });
    try {
      const counted = lines.filter((l) => l.qty > 0);
      if (counted.length === 0) {
        const yes = await this.ports.confirm(inventoryText.emptyTitle, inventoryText.emptyMessage(bin.code), inventoryText.emptyOk);
        if (!yes) return;
      }
      try {
        await this.ports.recordCount({
          document_id: document.id,
          bin_id: bin.id,
          lines: counted.map((l) => ({ product_id: l.product.id, qty: l.qty })),
          ...(this._state.units.length ? { unit_codes: this._state.units.map((u) => u.label) } : {}),
        });
      } catch (e) {
        this.ports.signal(false, inventoryText.recordFailed(e instanceof Error ? e.message : String(e)));
        return;
      }
      this.ports.signal(true, inventoryText.recorded(bin.code, counted.length));
      this.session.reset();
      this.set({ bin: null, lines: [], units: [] });
    } finally {
      this.set({ busy: false });
    }
  }

  /** Комірки завдання: обсяг (зона, стелаж або весь склад без «В дорозі»); для списку артикулів — де вони лежать. */
  scopeBins(): BinRow[] {
    const doc = this._state.document;
    if (!doc) return [];
    const products = new Set(this.lookup.documentLines(doc.id).map((l) => l.product_id));
    const withProducts = new Set<UUID>();
    if (products.size) {
      for (const [key, qty] of this.ports.balances()) {
        const [p, b] = key.split('|') as [UUID, UUID];
        if (qty !== 0 && products.has(p)) withProducts.add(b);
      }
    }
    return this.lookup
      .binsOf(this.warehouseId)
      .filter((b) => {
        if (!b.is_active || this.lookup.zoneType(b.zone_id) === 'transit') return false;
        if (doc.scope_zone_id && b.zone_id !== doc.scope_zone_id) return false;
        if (doc.scope_rack_id && b.rack_id !== doc.scope_rack_id) return false;
        if (products.size && !withProducts.has(b.id)) return false;
        return true;
      })
      .sort((a, b) => (this.routeOf(a) < this.routeOf(b) ? -1 : 1));
  }

  progress(): InventoryProgress {
    const doc = this._state.document;
    if (!doc) return { total: 0, counted: 0, recount: [], remaining: [] };
    const bins = this.scopeBins();
    // Останній час перерахунку кожної комірки: сервер + власна черга.
    const lastCount = new Map<UUID, string>();
    const note = (binId: UUID, at: string) => {
      const prev = lastCount.get(binId);
      if (!prev || prev < at) lastCount.set(binId, at);
    };
    for (const c of this.lookup.countedBins(doc.id)) note(c.bin_id, c.counted_at_device);
    for (const c of this.ports.unsyncedCounts()) if (c.document_id === doc.id) note(c.bin_id, c.counted_at_device);
    const recountIds = new Set<UUID>();
    for (const d of this.lookup.discrepancies()) {
      if (d.document_id !== doc.id || d.status !== 'recount') continue;
      const last = lastCount.get(d.bin_id);
      if (!last || (d.resolved_at && last < d.resolved_at)) recountIds.add(d.bin_id);
    }
    const counted = bins.filter((b) => lastCount.has(b.id)).length;
    return {
      total: bins.length,
      counted,
      recount: bins.filter((b) => recountIds.has(b.id)),
      remaining: bins.filter((b) => !lastCount.has(b.id)),
    };
  }

  private readonly routeOf = (b: PlacedBin): string => {
    const rack = b.rack_id ? (this.lookup.racksOf(this.warehouseId).get(b.rack_id)?.code ?? null) : null;
    return pickRouteKey(rack, b.level, b.position, b.code);
  };

  private set(patch: Partial<InventoryState>): void {
    this._state = { ...this._state, ...patch };
    for (const l of this.listeners) l();
  }

  private process(raw: string): void {
    const s = this._state;
    const signal = this.ports.signal;
    if (!s.document) return signal(false, inventoryText.noDocument);
    const prevBin = this.session.activeBin;
    const out = this.session.scan(raw);
    if (out.type === 'error') return signal(false, scanErrors[out.code]);
    if (out.type === 'rack') return signal(false, inventoryText.rack);
    if (out.type === 'bin') {
      if (s.bin && out.bin.id === s.bin.id) return signal(true, `Комірка ${out.bin.code}`);
      if (s.lines.length) {
        this.session.activeBin = prevBin;
        return signal(false, inventoryText.finishFirst);
      }
      if (!this.scopeBins().some((b) => b.id === out.bin.id)) {
        this.session.activeBin = prevBin;
        return signal(false, inventoryText.outOfScope(out.bin.code));
      }
      this.set({ bin: out.bin, lines: [], units: [] });
      return signal(true, `Комірка ${out.bin.code}`);
    }
    if (out.unit && s.units.some((u) => u.label === out.unit)) return signal(false, inventoryText.unitTwice);
    const existing = s.lines.find((l) => l.product.id === out.product.id);
    this.set({
      bin: out.bin,
      units: out.unit ? [...s.units, { label: out.unit, product_id: out.product.id }] : s.units,
      lines: existing
        ? s.lines.map((l) => (l.product.id === out.product.id ? { ...l, qty: l.qty + out.qty_base } : l))
        : [...s.lines, { product: out.product, qty: out.qty_base }],
    });
    signal(true, `${out.product.name}: ${this.qtyText(out.product, (existing?.qty ?? 0) + out.qty_base)}`);
  }
}

/** Власні перерахунки телефона, яких у репліці ще немає: не відправлені або відправлені після курсора. */
export function unsyncedCounts(outbox: Iterable<OutboxEntry>, snapshotCursor: number): Array<{ document_id: UUID; bin_id: UUID; counted_at_device: string }> {
  const out: Array<{ document_id: UUID; bin_id: UUID; counted_at_device: string }> = [];
  for (const e of outbox) {
    if (e.kind !== 'bin_count') continue;
    if (e.state === 'pending' || (e.state === 'sent' && (e.server_seq ?? Infinity) > snapshotCursor)) {
      out.push({ document_id: e.record.document_id, bin_id: e.record.bin_id, counted_at_device: e.record.counted_at_device });
    }
  }
  return out;
}
