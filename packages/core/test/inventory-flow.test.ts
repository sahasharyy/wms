import { beforeEach, describe, expect, test } from 'vitest';
import { InventoryFlow, MemoryReplica, balanceKey, encodeQr, encodeUnitQr, inventoryText, type BalanceKey, type BinCountDraft, type Change } from '@wms/core';

const WH = 'wh-1';
const L = { a1: 'A0100001', a2: 'A0100002', b1: 'B0100001', rcv: 'RCV00001', bolt: 'B0000001', nut: 'N0000001', box: 'BX000001' };
const qr = {
  bin: (k: keyof typeof L) => encodeQr('bin', L[k]),
  product: (k: keyof typeof L) => encodeQr('product', L[k]),
  pack: (k: keyof typeof L) => encodeQr('pack', L[k]),
};

function replica(): MemoryReplica {
  const r = new MemoryReplica();
  const bin = (id: string, code: string, label: string, zone: string, rack: string | null, level: number | null, position: number | null) => ({
    table: 'bins' as const,
    seq: 0,
    row: { id, warehouse_id: WH, zone_id: zone, rack_id: rack, level, position, code, label, is_active: true },
  });
  const doc = (id: string, extra: object) => ({
    table: 'documents' as const,
    seq: 0,
    row: { id, type: 'inventory', warehouse_id: WH, counterpart_warehouse_id: null, status: 'open', number: id, note: '', external_ref: null, created_at: '2026-12-12T00:00:00Z', scope_zone_id: null, scope_rack_id: null, ...extra },
  });
  const changes: Change[] = [
    { table: 'zones', seq: 0, row: { id: 'z-a', warehouse_id: WH, type: 'storage' } },
    { table: 'zones', seq: 0, row: { id: 'z-b', warehouse_id: WH, type: 'storage' } },
    { table: 'zones', seq: 0, row: { id: 'z-rcv', warehouse_id: WH, type: 'receiving' } },
    { table: 'zones', seq: 0, row: { id: 'z-trn', warehouse_id: WH, type: 'transit' } },
    { table: 'racks', seq: 0, row: { id: 'r-a', warehouse_id: WH, code: 'A-01', label: 'RACK0001' } },
    bin('a2', 'A-01-1-2', L.a2, 'z-a', 'r-a', 1, 2),
    bin('a1', 'A-01-1-1', L.a1, 'z-a', 'r-a', 1, 1),
    bin('b1', 'B-01-1-1', L.b1, 'z-b', null, null, null),
    bin('rcv', 'RCV', L.rcv, 'z-rcv', null, null, null),
    bin('trn', 'TRN', 'TRN00001', 'z-trn', null, null, null),
    { table: 'products', seq: 0, row: { id: 'bolt', sku: 'BLT', name: 'Болт', base_unit: 'шт', label: L.bolt, is_active: true } },
    { table: 'products', seq: 0, row: { id: 'nut', sku: 'NUT', name: 'Гайка', base_unit: 'шт', label: L.nut, is_active: true } },
    { table: 'pack_units', seq: 0, row: { id: 'box', product_id: 'bolt', name: 'Коробка', factor: 50, label: L.box, is_active: true } },
    { table: 'unit_labels', seq: 0, row: { id: 'u1', product_id: 'bolt', label: 'V0000001', kind: 'box', qty: 20, status: 'in_stock', warehouse_id: WH, bin_id: 'a1', received_at: null, shipped_at: null } },
    doc('all', {}),
    doc('zone-a', { scope_zone_id: 'z-a' }),
    doc('nuts', {}),
    { table: 'document_lines', seq: 0, row: { id: 'l1', document_id: 'nuts', line_no: 1, product_id: 'nut', bin_id: null, qty_expected: null } },
    { table: 'inventory_bin_counts', seq: 0, row: { id: 'c1', document_id: 'all', bin_id: 'b1', counted_at_device: '2026-12-12T08:00:00Z' } },
    { table: 'discrepancies', seq: 0, row: { id: 'd1', warehouse_id: WH, product_id: 'bolt', bin_id: 'b1', expected: 5, actual: 3, cause: 'inventory', status: 'recount', document_id: 'all', resolved_at: '2026-12-12T09:00:00Z' } },
  ];
  void r.applyChanges(changes, 1, '2026-12-12T10:00:00Z');
  return r;
}

let flow: InventoryFlow;
let counts: BinCountDraft[];
let signals: Array<{ ok: boolean; text: string }>;
let answers: boolean[];
let balances: Map<BalanceKey, number>;
let rep: MemoryReplica;
const last = () => signals.at(-1)!;

beforeEach(() => {
  rep = replica();
  counts = [];
  signals = [];
  answers = [];
  balances = new Map([[balanceKey('bolt', 'a1'), 70], [balanceKey('nut', 'a2'), 4]]);
  flow = new InventoryFlow(rep, WH, {
    async recordCount(d) {
      counts.push(d);
    },
    async confirm() {
      return answers.shift() ?? false;
    },
    signal(ok, text) {
      signals.push({ ok, text });
    },
    balances: () => balances,
    unsyncedCounts: () => counts.map((c) => ({ document_id: c.document_id, bin_id: c.bin_id, counted_at_device: '2026-12-12T10:30:00Z' })),
  });
});

describe('InventoryFlow', () => {
  test('nothing without a task', async () => {
    await flow.scan(qr.bin('a1'));
    expect(last()).toEqual({ ok: false, text: inventoryText.noDocument });
  });

  test('наклейки: скан додає кількість коробки, вдруге не рахується, коди йдуть у перерахунок', async () => {
    flow.setDocument(rep.document('all')!);
    await flow.scan(qr.bin('a1'));
    await flow.scan(encodeUnitQr(L.bolt, 'V0000001'));
    await flow.scan(qr.product('bolt'));
    expect(flow.state.lines.map((l) => [l.product.id, l.qty])).toEqual([['bolt', 21]]);
    await flow.scan(encodeUnitQr(L.bolt, 'V0000001'));
    expect(last()).toEqual({ ok: false, text: inventoryText.unitTwice });
    expect(flow.state.lines[0]!.qty).toBe(21);
    await flow.finishBin();
    expect(counts).toEqual([{ document_id: 'all', bin_id: 'a1', lines: [{ product_id: 'bolt', qty: 21 }], unit_codes: ['V0000001'] }]);
    // Видалений рядок забирає і свої наклейки.
    await flow.scan(qr.bin('a1'));
    await flow.scan(encodeUnitQr(L.bolt, 'V0000001'));
    flow.removeLine('bolt');
    expect(flow.state.units).toEqual([]);
  });

  test('blind count: scans add up, packs count by factor, finish records the bin', async () => {
    flow.setDocument(rep.document('all')!);
    await flow.scan(qr.bin('a1'));
    await flow.scan(qr.pack('box'));
    await flow.scan(qr.product('bolt'));
    await flow.scan(qr.product('nut'));
    expect(flow.state.lines.map((l) => [l.product.id, l.qty])).toEqual([['bolt', 51], ['nut', 1]]);
    expect(flow.state.showBook).toBe(false);
    // Інша комірка до завершення — ні.
    await flow.scan(qr.bin('a2'));
    expect(last()).toEqual({ ok: false, text: inventoryText.finishFirst });
    flow.setQty('nut', 0);
    await flow.finishBin();
    expect(counts).toEqual([{ document_id: 'all', bin_id: 'a1', lines: [{ product_id: 'bolt', qty: 51 }] }]);
    expect(flow.state).toMatchObject({ bin: null, lines: [] });
  });

  test('an empty bin is confirmed explicitly', async () => {
    flow.setDocument(rep.document('all')!);
    await flow.scan(qr.bin('a2'));
    await flow.finishBin();
    expect(counts).toEqual([]);
    answers.push(true);
    await flow.finishBin();
    expect(counts).toEqual([{ document_id: 'all', bin_id: 'a2', lines: [] }]);
  });

  test('scope: zone, product list, whole warehouse without transit; route order', () => {
    flow.setDocument(rep.document('zone-a')!);
    expect(flow.scopeBins().map((b) => b.id)).toEqual(['a1', 'a2']);
    flow.setDocument(rep.document('nuts')!);
    expect(flow.scopeBins().map((b) => b.id)).toEqual(['a2']);
    flow.setDocument(rep.document('all')!);
    expect(flow.scopeBins().map((b) => b.id)).toEqual(['a1', 'a2', 'b1', 'rcv']);
  });

  test('out-of-scope bin is refused', async () => {
    flow.setDocument(rep.document('zone-a')!);
    await flow.scan(qr.bin('b1'));
    expect(last()).toEqual({ ok: false, text: inventoryText.outOfScope('B-01-1-1') });
    expect(flow.state.bin).toBeNull();
  });

  test('progress: counted on server and in own queue; recount until counted again', async () => {
    flow.setDocument(rep.document('all')!);
    let p = flow.progress();
    expect([p.total, p.counted, p.recount.map((b) => b.id), p.remaining.map((b) => b.id)]).toEqual([4, 1, ['b1'], ['a1', 'a2', 'rcv']]);
    await flow.scan(qr.bin('b1'));
    answers.push(true);
    await flow.finishBin();
    p = flow.progress();
    expect([p.counted, p.recount]).toEqual([1, []]);
  });
});
