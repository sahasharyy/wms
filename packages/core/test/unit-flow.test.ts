import { beforeEach, describe, expect, test } from 'vitest';
import { MemoryReplica, UnitFlow, encodeQr, encodeUnitQr, parseQr, unitState, unitText, type Change, type MovementDraft, type MovementRecord } from '@wms/core';

const WH = 'wh-1';
const L = { a1: 'A0100001', a2: 'A0100002', rcv: 'RCV00001', shp: 'SHP00001', other: 'K9000001', piece: 'P0000001', box: 'X0000001' };
const U = { p1: 'V0000001', b1: 'V0000002', b2: 'V0000003', b3: 'V0000004' };

function replica(): MemoryReplica {
  const r = new MemoryReplica();
  const bin = (id: string, code: string, label: string, zone: string, wh = WH) => ({
    table: 'bins' as const,
    seq: 0,
    row: { id, warehouse_id: wh, zone_id: zone, rack_id: null, level: null, position: null, code, label, is_active: true },
  });
  const changes: Change[] = [
    { table: 'zones', seq: 0, row: { id: 'z-a', warehouse_id: WH, type: 'storage' } },
    { table: 'zones', seq: 0, row: { id: 'z-rcv', warehouse_id: WH, type: 'receiving' } },
    { table: 'zones', seq: 0, row: { id: 'z-shp', warehouse_id: WH, type: 'shipping' } },
    bin('a1', 'A-01-1-1', L.a1, 'z-a'),
    bin('a2', 'A-01-1-2', L.a2, 'z-a'),
    bin('rcv', 'RCV', L.rcv, 'z-rcv'),
    bin('shp', 'SHP', L.shp, 'z-shp'),
    bin('k9', 'K9-A', L.other, 'z-x', 'wh-9'),
    { table: 'products', seq: 0, row: { id: 'piece', sku: 'PC', name: 'Лампа', base_unit: 'шт', label: L.piece, is_active: true, storage_type: 'piece' } },
    { table: 'products', seq: 0, row: { id: 'box', sku: 'BX', name: 'Цвяхи', base_unit: 'шт', label: L.box, is_active: true, storage_type: 'box' } },
    // Коробка b2 уже лежить на A-01-1-1 (знімок сервера).
    { table: 'unit_labels', seq: 0, row: { id: 'u-b2', product_id: 'box', label: U.b2, kind: 'box', qty: 30, status: 'in_stock', warehouse_id: WH, bin_id: 'a1', received_at: null, shipped_at: null } },
    // Коробку b3 не знайшли на інвентаризації.
    { table: 'unit_labels', seq: 0, row: { id: 'u-b3', product_id: 'box', label: U.b3, kind: 'box', qty: 40, status: 'lost', warehouse_id: null, bin_id: null, received_at: null, shipped_at: null } },
  ];
  void r.applyChanges(changes, 1, '2026-12-12T10:00:00Z');
  return r;
}

let flow: UnitFlow;
let records: MovementRecord[];
let signals: Array<{ ok: boolean; text: string }>;
const last = () => signals.at(-1)!;
const unit = (product: keyof typeof L, u: keyof typeof U) => encodeUnitQr(L[product], U[u]);
const bin = (k: keyof typeof L) => encodeQr('bin', L[k]);

beforeEach(() => {
  const rep = replica();
  records = [];
  signals = [];
  let seq = 0;
  flow = new UnitFlow(rep, WH, {
    record: async (drafts: MovementDraft[]) => {
      for (const d of drafts) records.push({ id: `m${++seq}`, user_id: 'u', device_seq: seq, created_at_device: '', document_id: null, reason: null, reverses_movement_id: null, ...d } as MovementRecord);
    },
    signal: (ok, text) => signals.push({ ok, text }),
    unsynced: () => records,
  });
});

describe('QR наклейки', () => {
  test('кодується з міткою товару і розбирається назад, з поблажками ручного введення', () => {
    expect(unit('box', 'b1')).toBe('U:X0000001/V0000002');
    expect(parseQr(' u:x0000001/v00000o2 ')).toEqual({ kind: 'unit', product: 'X0000001', label: 'V0000002' });
    expect(parseQr('U:X0000001').kind).toBe('unknown');
  });
});

describe('UnitFlow', () => {
  test('ручне введення: код комірки йде в картку лише коли вона чекає комірку', async () => {
    expect(flow.manualCode('A-01-1-2')).toBeNull();
    await flow.scan(unit('box', 'b2'));
    expect(flow.manualCode('a-01-1-2')).toBe(bin('a2'));
    expect(flow.manualCode('нема такого')).toBeNull();
    await flow.scan(flow.manualCode('A-01-1-2')!);
    expect(records).toMatchObject([{ from_bin_id: 'a1', to_bin_id: 'a2', unit_code: U.b2 }]);
  });

  test('втрачена на інвентаризації не переміщується; довідка показує стан', async () => {
    await flow.scan(unit('box', 'b3'));
    expect(last()).toEqual({ ok: false, text: unitText.notInStock });
    flow.setMode('info');
    await flow.scan(unit('box', 'b3'));
    expect(flow.state.card).toMatchObject({ status: 'lost', bin: null });
  });

  test('переміщення: наклейка зі своєї комірки цілою кількістю; та сама комірка — помилка', async () => {
    flow.setMode('move');
    await flow.scan(unit('box', 'b2'));
    expect(last().text).toBe(unitText.scanTarget);
    await flow.scan(bin('a1'));
    expect(last()).toEqual({ ok: false, text: unitText.sameBin });
    await flow.scan(bin('a2'));
    expect(records).toMatchObject([{ from_bin_id: 'a1', to_bin_id: 'a2', qty_base: 30, unit_code: U.b2 }]);
    // Ще не прийнята наклейка не переміщується.
    await flow.scan(unit('box', 'b1'));
    expect(last()).toEqual({ ok: false, text: unitText.notInStock });
  });

  test('невідомий товар і стан наклейки з черги', async () => {
    await flow.scan('U:ZZZZZZZZ/V0000001');
    expect(last()).toEqual({ ok: false, text: unitText.productUnknown });
    const rec = (from: string | null, to: string | null, qty: number) => ({ unit_code: 'X', from_bin_id: from, to_bin_id: to, qty_base: qty }) as MovementRecord;
    expect(unitState(undefined, [rec(null, 'a1', 5), rec('a1', 'a2', 5)], 'X')).toMatchObject({ status: 'in_stock', bin_id: 'a2', qty: 5 });
    expect(unitState(undefined, [rec(null, 'a1', 5), rec('a1', null, 5)], 'X')).toMatchObject({ status: 'shipped', bin_id: null });
  });
});
