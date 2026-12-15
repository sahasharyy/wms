import { encodeQr, parseQr } from './labels';
import type { MovementDraft } from './outbox';
import type { BinRow, MovementRecord, ProductRow, StorageType, UnitLabelRow, UnitStatus, UUID, ZoneType } from './types';

/**
 * Робота з унікальними наклейками (штука чи коробка) на телефоні:
 * - прийняття: скан наклейки → (для коробки — кількість) → скан полиці; товар з'являється на складі лише так;
 * - переміщення: скан наклейки → скан нової комірки, наклейка переїжджає цілою;
 * - вивантаження: скан наклейки → «Вивантажити», товар зникає із залишків;
 * - повернення: скан вивантаженої наклейки → (для коробки — перерахована кількість) → скан полиці;
 * - довідка: що це за наклейка, де лежить, скільки.
 * Сервер перевіряє все ще раз (міграція 20261212000013): повторне перше сканування відхиляється.
 */

export type UnitMode = 'receive' | 'move' | 'ship' | 'return' | 'info';

/** Причина руху, яким вивантажена наклейка повертається на склад (сервер вимагає її явно). */
export const UNIT_RETURN_REASON = 'unit_returned';

export interface UnitLookup {
  productByLabel(label: string): ProductRow | undefined;
  binByLabel(label: string): BinRow | undefined;
  bin(id: UUID): BinRow | undefined;
  unitByLabel(label: string): UnitLabelRow | undefined;
  zoneTypeOfBin(binId: UUID): ZoneType | undefined;
  findByText(text: string, warehouseId: UUID): { bin?: BinRow; product?: ProductRow };
}

export interface UnitPorts {
  record(drafts: MovementDraft[]): Promise<void>;
  signal(ok: boolean, text: string): void;
  /** Власні рухи, яких ще немає в репліці (не відправлені або відправлені після курсора), у порядку device_seq. */
  unsynced(): MovementRecord[];
}

/** Стан наклейки на телефоні: знімок сервера плюс власна черга. */
export interface UnitState {
  status: UnitStatus;
  qty: number | null;
  bin_id: UUID | null;
  warehouse_id: UUID | null;
}

export interface UnitCard {
  product: ProductRow;
  label: string;
  kind: StorageType;
  /** Для нової коробки — null, доки не введено кількість. */
  qty: number | null;
  /** Де лежить зараз (переміщення, вивантаження, довідка). Для нової наклейки — null. */
  bin: BinRow | null;
  isNew: boolean;
  status: UnitStatus | null;
}

export interface UnitFlowState {
  mode: UnitMode;
  card: UnitCard | null;
  busy: boolean;
}

export const unitText = {
  kind: (k: StorageType) => (k === 'box' ? 'Коробка' : 'Штука'),
  productUnknown: 'Товару з цієї наклейки немає в довіднику телефона. Синхронізуйте і спробуйте ще раз',
  alreadyInStock: (bin: string) => `Ця наклейка вже на складі, комірка ${bin}. Для переміщення оберіть «Переміщення»`,
  alreadyShipped: 'Цю наклейку вже вивантажено',
  notInStock: 'Цієї наклейки немає на складі: спершу прийміть її',
  otherWarehouse: 'Ця наклейка на іншому складі',
  enterQty: 'Введіть кількість у коробці, потім скануйте полицю',
  scanShelf: 'Тепер скануйте полицю',
  scanTarget: 'Тепер скануйте комірку, куди перекладаєте',
  qtyFirst: 'Спершу введіть кількість у коробці',
  wrongZone: 'Приймати можна в зону приймання або на полицю зберігання',
  sameBin: 'Наклейка вже в цій комірці',
  binUnknown: 'Комірку не знайдено або вона не з цього складу',
  received: (name: string, qty: number, bin: string) => `Прийнято: ${name}, ${qty} → ${bin}`,
  moved: (name: string, bin: string) => `Переміщено: ${name} → ${bin}`,
  shipped: (name: string, qty: number) => `Вивантажено: ${name}, ${qty}`,
  scanUnit: 'Скануйте наклейку товару',
  foundBox: 'Цю коробку не знайшли на інвентаризації. Перерахуйте вміст, потім скануйте полицю',
  foundPiece: 'Цю штуку не знайшли на інвентаризації. Скануйте полицю, щоб повернути її на облік',
  notShipped: 'Ця наклейка не вивантажувалась із цього складу — повертати нічого. Якщо її ще не приймали, оберіть «Прийняття»',
  inStockNoReturn: (bin: string) => `Ця наклейка на складі, комірка ${bin} — повертати нічого`,
  returnQty: 'Перерахуйте, скільки повернулось у коробці, потім скануйте полицю',
  returned: (name: string, qty: number, bin: string) => `Повернено: ${name}, ${qty} → ${bin}`,
  failed: (reason: string) => `Не вдалося записати: ${reason}`,
};

/** Поточний стан наклейки: знімок із репліки, поверх — власні незасинхронізовані рухи з цією наклейкою. */
export function unitState(snapshot: UnitLabelRow | undefined, unsynced: readonly MovementRecord[], label: string): UnitState | null {
  let s: UnitState | null = snapshot
    ? { status: snapshot.status, qty: snapshot.qty, bin_id: snapshot.bin_id, warehouse_id: snapshot.warehouse_id }
    : null;
  for (const m of unsynced) {
    if (m.unit_code !== label) continue;
    if (m.from_bin_id === null) s = { status: 'in_stock', qty: m.qty_base, bin_id: m.to_bin_id, warehouse_id: null };
    else if (m.to_bin_id === null) s = { status: 'shipped', qty: s?.qty ?? m.qty_base, bin_id: null, warehouse_id: null };
    else s = { status: 'in_stock', qty: s?.qty ?? m.qty_base, bin_id: m.to_bin_id, warehouse_id: null };
  }
  return s;
}

export class UnitFlow {
  private _state: UnitFlowState = { mode: 'receive', card: null, busy: false };
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly lookup: UnitLookup,
    private readonly warehouseId: UUID,
    private readonly ports: UnitPorts,
  ) {}

  get state(): UnitFlowState {
    return this._state;
  }
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  getState = (): UnitFlowState => this._state;

  setMode(mode: UnitMode): void {
    if (this._state.busy || this._state.mode === mode) return;
    this.set({ mode, card: null });
  }

  cancel(): void {
    if (!this._state.busy) this.set({ card: null });
  }

  setQty(qty: number): void {
    const card = this._state.card;
    if (!card || !card.isNew || card.kind !== 'box' || !Number.isFinite(qty)) return;
    const n = Math.floor(qty);
    this.set({ card: { ...card, qty: n > 0 ? n : null } });
  }

  /** Чи цей скан для наклейок: сама наклейка або комірка, яку чекає відкрита картка. */
  accepts(raw: string): boolean {
    const p = parseQr(raw);
    if (p.kind === 'unit') return true;
    const { card, mode } = this._state;
    return p.kind === 'bin' && !!card && (mode === 'receive' || mode === 'move' || mode === 'return');
  }

  /** Ручне введення: QR наклейки або, поки картка чекає комірку, код комірки. Повертає QR для {@link scan} або null. */
  manualCode(text: string): string | null {
    if (this.accepts(text)) return text;
    const { card, mode } = this._state;
    if (!card || (mode !== 'receive' && mode !== 'move' && mode !== 'return')) return null;
    const bin = this.lookup.findByText(text, this.warehouseId).bin;
    return bin ? encodeQr('bin', bin.label) : null;
  }

  async scan(raw: string): Promise<void> {
    if (this._state.busy) return;
    const p = parseQr(raw);
    if (p.kind === 'unit') return this.scanUnit(p.product, p.label);
    if (p.kind === 'bin') return this.scanBin(p.label);
    this.ports.signal(false, unitText.scanUnit);
  }

  /** Вивантаження відкритої картки. */
  async ship(): Promise<void> {
    const card = this._state.card;
    if (this._state.busy || this._state.mode !== 'ship' || !card?.bin || !card.qty) return;
    await this.commit(
      { product_id: card.product.id, from_bin_id: card.bin.id, to_bin_id: null, qty_base: card.qty, unit_code: card.label, reason: 'unit_shipped' },
      unitText.shipped(card.product.name, card.qty),
    );
  }

  private current(label: string): UnitState | null {
    return unitState(this.lookup.unitByLabel(label), this.ports.unsynced(), label);
  }

  private scanUnit(productLabel: string, label: string): void {
    const product = this.lookup.productByLabel(productLabel);
    if (!product) return this.ports.signal(false, unitText.productUnknown);
    const mode = this._state.mode;
    const st = this.current(label);
    const kind: StorageType = this.lookup.unitByLabel(label)?.kind ?? product.storage_type ?? 'piece';
    const bin = st?.bin_id ? (this.lookup.bin(st.bin_id) ?? null) : null;
    const base = { product, label, kind, bin, status: st?.status ?? null };

    if (mode === 'info') {
      this.set({ card: { ...base, qty: st?.qty ?? null, isNew: false } });
      return this.ports.signal(true, `${unitText.kind(kind)}: ${product.name}`);
    }
    if (mode === 'receive') {
      if (st?.status === 'in_stock') return this.ports.signal(false, unitText.alreadyInStock(bin?.code ?? '?'));
      if (st?.status === 'shipped') return this.ports.signal(false, unitText.alreadyShipped);
      const qty = kind === 'piece' ? 1 : null;
      this.set({ card: { ...base, bin: null, qty, isNew: true } });
      // Втрачена на інвентаризації й знайдена — приймається знову, з перерахованою кількістю.
      if (st?.status === 'lost') return this.ports.signal(true, kind === 'box' ? unitText.foundBox : unitText.foundPiece);
      return this.ports.signal(true, qty === null ? unitText.enterQty : unitText.scanShelf);
    }
    if (mode === 'return') {
      if (st?.status === 'in_stock') return this.ports.signal(false, unitText.inStockNoReturn(bin?.code ?? '?'));
      // Телефон знає вивантажені з цього складу; невідома — ще не прийнята (надруковані на телефон не йдуть).
      if (st?.status !== 'shipped') return this.ports.signal(false, unitText.notShipped);
      const qty = kind === 'piece' ? 1 : st.qty;
      this.set({ card: { ...base, bin: null, qty, isNew: true } });
      return this.ports.signal(true, kind === 'box' ? unitText.returnQty : unitText.scanShelf);
    }
    // Переміщення і вивантаження — лише того, що лежить на цьому складі.
    if (!st || st.status === 'printed' || st.status === 'lost') return this.ports.signal(false, unitText.notInStock);
    if (st.status === 'shipped') return this.ports.signal(false, unitText.alreadyShipped);
    if (!bin || bin.warehouse_id !== this.warehouseId) return this.ports.signal(false, unitText.otherWarehouse);
    this.set({ card: { ...base, qty: st.qty, isNew: false } });
    this.ports.signal(true, mode === 'move' ? unitText.scanTarget : `${unitText.kind(kind)} ${product.name}, ${st.qty ?? '?'} — комірка ${bin.code}`);
  }

  private async scanBin(label: string): Promise<void> {
    const { card, mode } = this._state;
    if (!card) return this.ports.signal(false, unitText.scanUnit);
    const bin = this.lookup.binByLabel(label);
    if (!bin || bin.warehouse_id !== this.warehouseId || !bin.is_active) return this.ports.signal(false, unitText.binUnknown);
    if (mode === 'receive' || mode === 'return') {
      if (!card.qty) return this.ports.signal(false, unitText.qtyFirst);
      const zone = this.lookup.zoneTypeOfBin(bin.id);
      if (zone !== 'receiving' && zone !== 'storage') return this.ports.signal(false, unitText.wrongZone);
      const draft: MovementDraft = { product_id: card.product.id, from_bin_id: null, to_bin_id: bin.id, qty_base: card.qty, unit_code: card.label };
      if (mode === 'return') {
        return this.commit({ ...draft, reason: UNIT_RETURN_REASON }, unitText.returned(card.product.name, card.qty, bin.code));
      }
      return this.commit(draft, unitText.received(card.product.name, card.qty, bin.code));
    }
    if (mode === 'move') {
      if (!card.bin || !card.qty) return this.ports.signal(false, unitText.notInStock);
      if (card.bin.id === bin.id) return this.ports.signal(false, unitText.sameBin);
      return this.commit(
        { product_id: card.product.id, from_bin_id: card.bin.id, to_bin_id: bin.id, qty_base: card.qty, unit_code: card.label },
        unitText.moved(card.product.name, bin.code),
      );
    }
    this.ports.signal(false, unitText.scanUnit);
  }

  private async commit(draft: MovementDraft, okText: string): Promise<void> {
    this.set({ busy: true });
    try {
      await this.ports.record([draft]);
    } catch (e) {
      this.ports.signal(false, unitText.failed(e instanceof Error ? e.message : String(e)));
      return;
    } finally {
      this.set({ busy: false });
    }
    this.set({ card: null });
    this.ports.signal(true, okText);
  }

  private set(patch: Partial<UnitFlowState>): void {
    this._state = { ...this._state, ...patch };
    for (const l of this.listeners) l();
  }
}
