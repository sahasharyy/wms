import { beforeEach, describe, expect, test } from 'vitest';
import {
  MemoryReplica,
  ScanFlow,
  documentFitsMode,
  applyMovements,
  balanceKey,
  encodeQr,
  flowText,
  uk,
  type BalanceKey,
  type Change,
  type MovementDraft,
} from '@wms/core';

// Мітки — 8 символів Crockford Base32.
const WH = 'wh-1';
const L = {
  rcv: 'RCV00001',
  rcv2: 'RCV00002',
  a1: 'A0100001',
  a2: 'A0100002',
  other: 'X0000001',
  off: 'D1SAB1ED',
  rack: 'RACK0001',
  bolt: 'B0000001',
  nut: 'N0000001',
  dead: 'DEAD0001',
  boltBox: 'BX000001',
  stale: 'ST000001',
  shp: 'SHP00001',
  trn: 'TRN00001',
  trn2: 'TRN00002',
};

function replica(): MemoryReplica {
  const r = new MemoryReplica();
  const bin = (id: string, code: string, label: string, zone: string, extra: object = {}) => ({
    table: 'bins' as const,
    seq: 0,
    row: { id, warehouse_id: WH, zone_id: zone, rack_id: null, code, label, is_active: true, ...extra },
  });
  const changes: Change[] = [
    { table: 'zones', seq: 0, row: { id: 'z-rcv', warehouse_id: WH, type: 'receiving' } },
    { table: 'zones', seq: 0, row: { id: 'z-a', warehouse_id: WH, type: 'storage' } },
    { table: 'zones', seq: 0, row: { id: 'z-shp', warehouse_id: WH, type: 'shipping' } },
    bin('shp', 'SHP', L.shp, 'z-shp'),
    { table: 'zones', seq: 0, row: { id: 'z-trn', warehouse_id: WH, type: 'transit' } },
    { table: 'zones', seq: 0, row: { id: 'z-trn2', warehouse_id: 'wh-2', type: 'transit' } },
    bin('trn', 'TRN', L.trn, 'z-trn'),
    bin('trn2', 'TRN', L.trn2, 'z-trn2', { warehouse_id: 'wh-2' }),
    { table: 'documents', seq: 0, row: { id: 'tr1', type: 'inter_transfer', warehouse_id: WH, counterpart_warehouse_id: 'wh-2', status: 'open', number: 'МП-K1-26-00001', note: '', external_ref: null, created_at: '2026-12-11T00:00:00Z' } },
    { table: 'document_lines', seq: 0, row: { id: 'tl1', document_id: 'tr1', line_no: 1, product_id: 'bolt', bin_id: null, qty_expected: 10 } },
    { table: 'document_totals', seq: 0, row: { document_id: 'tr1', product_id: 'bolt', qty_done: 3 } },
    { table: 'documents', seq: 0, row: { id: 'tr2', type: 'inter_transfer', warehouse_id: 'wh-2', counterpart_warehouse_id: WH, status: 'open', number: 'МП-K2-26-00001', note: '', external_ref: null, created_at: '2026-12-11T00:00:00Z' } },
    { table: 'document_lines', seq: 0, row: { id: 'tl2', document_id: 'tr2', line_no: 1, product_id: 'nut', bin_id: null, qty_expected: 5 } },
    { table: 'documents', seq: 0, row: { id: 'ship1', type: 'shipment', warehouse_id: WH, counterpart_warehouse_id: null, status: 'open', number: 'ВД-K1-26-00001', note: '', external_ref: null, created_at: '2026-12-11T00:00:00Z' } },
    { table: 'document_lines', seq: 0, row: { id: 'sl1', document_id: 'ship1', line_no: 1, product_id: 'bolt', bin_id: null, qty_expected: 12 } },
    { table: 'reservations', seq: 0, row: { id: 'rs2', document_id: 'ship1', product_id: 'bolt', bin_id: 'a2', qty: 7 } },
    { table: 'reservations', seq: 0, row: { id: 'rs1', document_id: 'ship1', product_id: 'bolt', bin_id: 'a1', qty: 5 } },
    bin('rcv', 'RCV', L.rcv, 'z-rcv'),
    bin('rcv2', 'RCV-2', L.rcv2, 'z-rcv'),
    bin('a1', 'A-01-1-1', L.a1, 'z-a'),
    bin('a2', 'A-01-1-2', L.a2, 'z-a'),
    bin('off', 'A-01-1-3', L.off, 'z-a', { is_active: false }),
    bin('x1', 'B-01-1-1', L.other, 'z-a', { warehouse_id: 'wh-2' }),
    { table: 'racks', seq: 0, row: { id: 'r1', warehouse_id: WH, code: 'A-01', label: L.rack } },
    { table: 'products', seq: 0, row: { id: 'bolt', sku: 'BLT', name: 'Болт', base_unit: 'шт', label: L.bolt, is_active: true } },
    { table: 'products', seq: 0, row: { id: 'nut', sku: 'NUT', name: 'Гайка', base_unit: 'шт', label: L.nut, is_active: true } },
    { table: 'products', seq: 0, row: { id: 'dead', sku: 'OLD', name: 'Старий', base_unit: 'шт', label: L.dead, is_active: false } },
    { table: 'pack_units', seq: 0, row: { id: 'box', product_id: 'bolt', name: 'Коробка', factor: 100, label: L.boltBox, is_active: true } },
    { table: 'documents', seq: 0, row: { id: 'doc1', type: 'receipt', warehouse_id: WH, counterpart_warehouse_id: null, status: 'open', number: 'ПР-K1-26-00001', note: '', external_ref: null, created_at: '2026-12-11T00:00:00Z' } },
    { table: 'document_lines', seq: 0, row: { id: 'dl1', document_id: 'doc1', line_no: 1, product_id: 'bolt', bin_id: null, qty_expected: 10 } },
    { table: 'pack_units', seq: 0, row: { id: 'old-box', product_id: 'bolt', name: 'Коробка', factor: 50, label: L.stale, is_active: false } },
  ];
  void r.applyChanges(changes, 1, '2026-12-11T00:00:00Z');
  return r;
}

const qr = {
  bin: (k: keyof typeof L) => encodeQr('bin', L[k]),
  product: (k: keyof typeof L) => encodeQr('product', L[k]),
  pack: (k: keyof typeof L) => encodeQr('pack', L[k]),
  rack: () => encodeQr('rack', L.rack),
};

interface Harness {
  flow: ScanFlow;
  recorded: MovementDraft[][];
  signals: Array<{ ok: boolean; text: string }>;
  confirms: string[];
  /** Наступні відповіді діалогу підтвердження. */
  answers: boolean[];
  /** Якщо задано — діалог відповідає через нього (наприклад, відкладено). */
  confirmWith: (() => Promise<boolean>) | null;
  failNextRecord: boolean;
  balances: Map<BalanceKey, number>;
}

let h: Harness;

beforeEach(() => {
  const state = {
    recorded: [] as MovementDraft[][],
    signals: [] as Array<{ ok: boolean; text: string }>,
    confirms: [] as string[],
    answers: [] as boolean[],
    confirmWith: null as (() => Promise<boolean>) | null,
    failNextRecord: false,
    balances: new Map<BalanceKey, number>([
      [balanceKey('bolt', 'a1'), 30],
      [balanceKey('nut', 'a1'), 5],
      [balanceKey('bolt', 'a2'), 7],
      [balanceKey('nut', 'a2'), -3], // від'ємний залишок: сервер уже відкрив розбіжність
    ]),
  };
  const flow = new ScanFlow(replica(), WH, {
    async record(drafts) {
      if (state.failNextRecord) {
        state.failNextRecord = false;
        throw new Error('disk full');
      }
      state.recorded.push(drafts);
      // Як у застосунку: залишки = знімок + черга.
      state.balances = applyMovements(state.balances, drafts);
    },
    async confirm(title) {
      state.confirms.push(title);
      if (state.confirmWith) return state.confirmWith();
      return state.answers.shift() ?? false;
    },
    signal(ok, text) {
      state.signals.push({ ok, text });
    },
    balances: () => state.balances,
    unsynced: () => state.recorded.flat(),
  });
  h = Object.assign(state, { flow });
});

const last = () => h.signals.at(-1)!;

describe('receive', () => {
  test('product before bin is refused', async () => {
    await h.flow.scan(qr.product('bolt'));
    expect(last()).toEqual({ ok: false, text: uk.scanErrors.scan_bin_first });
    expect(h.flow.state.card).toBeNull();
  });

  test('only a receiving-zone bin is accepted, the previous active bin stays', async () => {
    await h.flow.scan(qr.bin('rcv'));
    await h.flow.scan(qr.bin('a1'));
    expect(last()).toEqual({ ok: false, text: flowText.notReceiving });
    expect(h.flow.state.bin?.code).toBe('RCV');
    await h.flow.scan(qr.product('bolt'));
    expect(h.flow.state.card).toMatchObject({ product: { id: 'bolt' }, qty: 1 });
  });

  test('repeat scans add up, a pack adds its factor, accept records into the receiving bin', async () => {
    await h.flow.scan(qr.bin('rcv'));
    await h.flow.scan(qr.product('bolt'));
    await h.flow.scan(qr.product('bolt'));
    await h.flow.scan(qr.pack('boltBox'));
    expect(h.flow.state.card?.qty).toBe(102);
    await h.flow.acceptReceive();
    expect(h.recorded).toEqual([[{ product_id: 'bolt', from_bin_id: null, to_bin_id: 'rcv', qty_base: 102 }]]);
    expect(h.flow.state).toMatchObject({ card: null, bin: { id: 'rcv' }, busy: false });
    expect(last().ok).toBe(true);
  });

  test('another product commits the open card first', async () => {
    await h.flow.scan(qr.bin('rcv'));
    await h.flow.scan(qr.product('bolt'));
    await h.flow.scan(qr.product('nut'));
    expect(h.recorded).toEqual([[{ product_id: 'bolt', from_bin_id: null, to_bin_id: 'rcv', qty_base: 1 }]]);
    expect(h.flow.state.card).toMatchObject({ product: { id: 'nut' }, qty: 1 });
  });

  test('another receiving bin commits the open card into the previous bin', async () => {
    await h.flow.scan(qr.bin('rcv'));
    await h.flow.scan(qr.product('bolt'));
    await h.flow.scan(qr.bin('rcv2'));
    expect(h.recorded).toEqual([[{ product_id: 'bolt', from_bin_id: null, to_bin_id: 'rcv', qty_base: 1 }]]);
    expect(h.flow.state).toMatchObject({ bin: { id: 'rcv2' }, card: null });
  });

  test('failed write keeps the card and the bin', async () => {
    await h.flow.scan(qr.bin('rcv'));
    await h.flow.scan(qr.product('bolt'));
    h.failNextRecord = true;
    await h.flow.scan(qr.bin('rcv2'));
    expect(last()).toEqual({ ok: false, text: flowText.recordFailed('disk full') });
    expect(h.flow.state).toMatchObject({ bin: { id: 'rcv' }, card: { product: { id: 'bolt' }, qty: 1 } });
    // Активна комірка сесії теж не змінилась: наступний товар іде в ту саму картку.
    await h.flow.scan(qr.product('bolt'));
    expect(h.flow.state.card?.qty).toBe(2);
  });

  test('quantity editor clamps to a positive integer', async () => {
    await h.flow.scan(qr.bin('rcv'));
    await h.flow.scan(qr.product('bolt'));
    h.flow.setQty(0);
    expect(h.flow.state.card?.qty).toBe(1);
    h.flow.setQty(12.7);
    expect(h.flow.state.card?.qty).toBe(12);
    h.flow.setQty(Number.NaN);
    expect(h.flow.state.card?.qty).toBe(12);
  });
});

describe('receive by document', () => {
  const doc = () => ({ id: 'doc1', number: 'ПР-K1-26-00001' }) as never;

  test('movements carry the document id; without a document they carry none', async () => {
    await h.flow.setDocument(doc());
    await h.flow.scan(qr.bin('rcv'));
    await h.flow.scan(qr.product('bolt'));
    await h.flow.acceptReceive();
    expect(h.recorded[0]).toEqual([{ product_id: 'bolt', from_bin_id: null, to_bin_id: 'rcv', qty_base: 1, document_id: 'doc1' }]);
    await h.flow.setDocument(null);
    await h.flow.scan(qr.product('bolt'));
    await h.flow.acceptReceive();
    expect(h.recorded[1]![0]).not.toHaveProperty('document_id');
  });

  test('a product outside the document asks first; refusal leaves no card', async () => {
    await h.flow.setDocument(doc());
    await h.flow.scan(qr.bin('rcv'));
    h.answers.push(false);
    await h.flow.scan(qr.product('nut'));
    expect(h.confirms).toEqual([flowText.unplannedTitle]);
    expect(h.flow.state.card).toBeNull();
    expect(last()).toEqual({ ok: false, text: flowText.unplannedSkipped });
    h.answers.push(true);
    await h.flow.scan(qr.product('nut'));
    expect(h.flow.state.card).toMatchObject({ product: { id: 'nut' } });
    // Повторний скан того самого товару вже не питає.
    await h.flow.scan(qr.product('nut'));
    expect(h.confirms).toHaveLength(2);
    expect(h.flow.state.card?.qty).toBe(2);
  });

  test('switching the document first records the open card into the previous one', async () => {
    await h.flow.setDocument(doc());
    await h.flow.scan(qr.bin('rcv'));
    await h.flow.scan(qr.product('bolt'));
    await h.flow.setDocument(null);
    expect(h.recorded).toEqual([[{ product_id: 'bolt', from_bin_id: null, to_bin_id: 'rcv', qty_base: 1, document_id: 'doc1' }]]);
    expect(h.flow.state).toMatchObject({ document: null, card: null, bin: { id: 'rcv' } });
  });
});

describe('scan errors shared by all modes', () => {
  test.each([
    ['rack label', qr.rack(), flowText.rack],
    ['garbage', 'hello', uk.scanErrors.unknown_code],
    ['unknown bin', encodeQr('bin', 'ZZZZZZZZ'), uk.scanErrors.not_found],
    ['other warehouse', qr.bin('other'), uk.scanErrors.other_warehouse],
    ['inactive bin', qr.bin('off'), uk.scanErrors.inactive_bin],
  ])('%s', async (_name, raw, text) => {
    await h.flow.scan(raw);
    expect(last()).toEqual({ ok: false, text });
  });

  test('inactive product and stale pack', async () => {
    await h.flow.scan(qr.bin('rcv'));
    await h.flow.scan(qr.product('dead'));
    expect(last().text).toBe(uk.scanErrors.inactive_product);
    await h.flow.scan(qr.pack('stale'));
    expect(last().text).toBe(uk.scanErrors.stale_pack);
    expect(h.flow.state.card).toBeNull();
  });
});

describe('move', () => {
  beforeEach(async () => {
    await h.flow.setMode('move');
  });

  test('bin = source, product = card, another bin = destination; source stays active', async () => {
    await h.flow.scan(qr.bin('a1'));
    await h.flow.scan(qr.product('bolt'));
    h.flow.setQty(10);
    await h.flow.scan(qr.bin('a2'));
    expect(h.recorded).toEqual([[{ product_id: 'bolt', from_bin_id: 'a1', to_bin_id: 'a2', qty_base: 10 }]]);
    expect(h.flow.state).toMatchObject({ bin: { id: 'a1' }, card: null });
    // Джерело активне: наступний товар — знову з a1.
    await h.flow.scan(qr.product('nut'));
    await h.flow.scan(qr.bin('a2'));
    expect(h.recorded[1]).toEqual([{ product_id: 'nut', from_bin_id: 'a1', to_bin_id: 'a2', qty_base: 1 }]);
    expect(h.confirms).toEqual([]);
  });

  test('bin without a card just changes the source', async () => {
    await h.flow.scan(qr.bin('a1'));
    await h.flow.scan(qr.bin('a2'));
    expect(h.flow.state.bin?.id).toBe('a2');
    expect(h.recorded).toEqual([]);
  });

  test('scanning the source again with a card is an error, nothing is written', async () => {
    await h.flow.scan(qr.bin('a1'));
    await h.flow.scan(qr.product('bolt'));
    await h.flow.scan(qr.bin('a1'));
    expect(last()).toEqual({ ok: false, text: flowText.sameBin });
    expect(h.flow.state.card).not.toBeNull();
    expect(h.recorded).toEqual([]);
  });

  test('more than booked asks; "no" keeps the card, "yes" writes', async () => {
    await h.flow.scan(qr.bin('a2'));
    await h.flow.scan(qr.product('bolt'));
    h.flow.setQty(8); // за обліком 7
    expect(h.flow.bookQty('bolt', 'a2')).toBe(7);
    h.answers.push(false);
    await h.flow.scan(qr.bin('a1'));
    expect(h.confirms).toEqual([flowText.overBookTitle]);
    expect(h.recorded).toEqual([]);
    expect(h.flow.state.card?.qty).toBe(8);
    h.answers.push(true);
    await h.flow.scan(qr.bin('a1'));
    expect(h.recorded).toEqual([[{ product_id: 'bolt', from_bin_id: 'a2', to_bin_id: 'a1', qty_base: 8 }]]);
  });

  test('another product before a destination replaces the card', async () => {
    await h.flow.scan(qr.bin('a1'));
    await h.flow.scan(qr.product('bolt'));
    await h.flow.scan(qr.product('nut'));
    expect(h.flow.state.card).toMatchObject({ product: { id: 'nut' }, qty: 1 });
    expect(h.recorded).toEqual([]);
  });

  test('whole bin moves every positive line', async () => {
    await h.flow.scan(qr.bin('a1'));
    h.flow.chooseWholeBin();
    expect(h.flow.wholeBinLines().map((l) => [l.product_id, l.qty])).toEqual([
      ['bolt', 30],
      ['nut', 5],
    ]);
    await h.flow.scan(qr.bin('a2'));
    expect(h.recorded).toEqual([
      [
        { product_id: 'bolt', from_bin_id: 'a1', to_bin_id: 'a2', qty_base: 30 },
        { product_id: 'nut', from_bin_id: 'a1', to_bin_id: 'a2', qty_base: 5 },
      ],
    ]);
    // Після переносу джерело порожнє.
    h.flow.chooseWholeBin();
    expect(last()).toEqual({ ok: false, text: flowText.emptyBin });
    expect(h.flow.state.wholeBin).toBe(false);
  });

  test('whole bin skips negative lines', async () => {
    await h.flow.scan(qr.bin('a2'));
    h.flow.chooseWholeBin();
    await h.flow.scan(qr.bin('a1'));
    expect(h.recorded).toEqual([[{ product_id: 'bolt', from_bin_id: 'a2', to_bin_id: 'a1', qty_base: 7 }]]);
  });

  test('a product scanned while "whole bin" is chosen switches to a single card', async () => {
    await h.flow.scan(qr.bin('a1'));
    h.flow.chooseWholeBin();
    await h.flow.scan(qr.product('bolt'));
    expect(h.flow.state).toMatchObject({ wholeBin: false, card: { product: { id: 'bolt' } } });
  });
});

describe('pick', () => {
  const ship = () => replica().document('ship1')!;

  test('without an order nothing is scanned', async () => {
    await h.flow.setMode('pick');
    await h.flow.scan(qr.bin('a1'));
    expect(last()).toEqual({ ok: false, text: flowText.pickNoDocument });
    expect(h.flow.state.bin).toBeNull();
  });

  test('pick list in route order; a pick goes to the shipping bin with the order id and shrinks the list', async () => {
    await h.flow.setMode('pick');
    await h.flow.setDocument(ship());
    expect(h.flow.pickList().map((l) => [l.bin?.code, l.qty])).toEqual([
      ['A-01-1-1', 5],
      ['A-01-1-2', 7],
    ]);
    await h.flow.scan(qr.bin('a1'));
    await h.flow.scan(qr.product('bolt'));
    expect(h.flow.state.card).toMatchObject({ product: { id: 'bolt' }, qty: 5 }); // кількість за листом
    await h.flow.acceptPick();
    expect(last()).toEqual({ ok: false, text: flowText.pickNoTarget });
    await h.flow.scan(qr.bin('shp'));
    expect(h.recorded).toEqual([[{ product_id: 'bolt', from_bin_id: 'a1', to_bin_id: 'shp', qty_base: 5, document_id: 'ship1' }]]);
    expect(h.flow.state).toMatchObject({ bin: { id: 'a1' }, card: null, target: { id: 'shp' } });
    expect(h.flow.pickList().map((l) => [l.bin?.code, l.qty])).toEqual([['A-01-1-2', 7]]);

    // Далі ціль уже відома — кнопка записує одразу.
    await h.flow.scan(qr.bin('a2'));
    await h.flow.scan(qr.product('bolt'));
    h.flow.setQty(6);
    await h.flow.acceptPick();
    expect(h.recorded[1]).toEqual([{ product_id: 'bolt', from_bin_id: 'a2', to_bin_id: 'shp', qty_base: 6, document_id: 'ship1' }]);
    expect(h.flow.pickList().map((l) => l.qty)).toEqual([1]);
  });

  test('wrong product, unlisted bin, wrong zone — warnings', async () => {
    await h.flow.setMode('pick');
    await h.flow.setDocument(ship());
    await h.flow.scan(qr.bin('rcv'));
    expect(last()).toEqual({ ok: false, text: flowText.pickBinWrongZone });
    await h.flow.scan(qr.bin('a1'));
    await h.flow.scan(qr.product('nut'));
    expect(last()).toEqual({ ok: false, text: flowText.pickProductNotInOrder });
    expect(h.flow.state.card).toBeNull();
    // Комірки, якої немає в листі, — попередження, але відібрати можна (інша комірка після нестачі).
    await h.flow.scan(qr.bin('a1'));
    await h.flow.scan(qr.product('bolt'));
    h.flow.setQty(30);
    await h.flow.scan(qr.bin('shp'));
    await h.flow.scan(qr.bin('a1'));
    expect(last()).toEqual({ ok: false, text: flowText.pickBinNotListed('A-01-1-1') });
    await h.flow.scan(qr.product('bolt'));
    expect(last()).toEqual({ ok: false, text: flowText.pickProductNotInBin('A-01-1-1') });
    expect(h.flow.state.card?.qty).toBe(1);
  });

  test('alternatives: other storage bins with stock minus reservations', async () => {
    await h.flow.setMode('pick');
    await h.flow.setDocument(ship());
    await h.flow.scan(qr.bin('a1'));
    await h.flow.scan(qr.product('bolt'));
    // a2: 7 залишку, 7 у резерві — доступного немає.
    expect(h.flow.pickAlternatives()).toEqual([]);
    h.balances.set(balanceKey('bolt', 'a2'), 10);
    expect(h.flow.pickAlternatives().map((x) => [x.bin.code, x.available])).toEqual([['A-01-1-2', 3]]);
  });

  test('the order is remembered per mode', async () => {
    await h.flow.setMode('pick');
    await h.flow.setDocument(ship());
    await h.flow.setMode('move');
    expect(h.flow.state.document).toBeNull();
    await h.flow.setMode('pick');
    expect(h.flow.state.document?.id).toBe('ship1');
  });
});

describe('inter-warehouse transfer', () => {
  test('documents fit modes by direction', () => {
    const r = replica();
    expect([documentFitsMode(r.document('tr1')!, 'pick', WH), documentFitsMode(r.document('tr1')!, 'receive', WH)]).toEqual([true, false]);
    expect([documentFitsMode(r.document('tr2')!, 'pick', WH), documentFitsMode(r.document('tr2')!, 'receive', WH)]).toEqual([false, true]);
  });

  test('dispatch goes to the receiver transit bin without scanning it; remaining = plan − sent − own queue', async () => {
    await h.flow.setMode('pick');
    await h.flow.setDocument(replica().document('tr1')!);
    expect(h.flow.state.target?.id).toBe('trn2');
    expect(h.flow.transferRemaining().map((r) => [r.product_id, r.qty])).toEqual([['bolt', 7]]);
    await h.flow.scan(qr.bin('rcv'));
    expect(last()).toEqual({ ok: false, text: flowText.transferWrongZone });
    await h.flow.scan(qr.bin('a1'));
    await h.flow.scan(qr.product('nut'));
    expect(last()).toEqual({ ok: false, text: flowText.pickProductNotInOrder });
    await h.flow.scan(qr.product('bolt'));
    expect(h.flow.state.card?.qty).toBe(7);
    await h.flow.acceptPick();
    expect(h.recorded).toEqual([[{ product_id: 'bolt', from_bin_id: 'a1', to_bin_id: 'trn2', qty_base: 7, document_id: 'tr1' }]]);
    expect(h.flow.transferRemaining()).toEqual([]);
  });

  test('receiving takes from the own transit bin; more than in transit asks first', async () => {
    h.balances.set(balanceKey('nut', 'trn'), 5);
    await h.flow.setDocument(replica().document('tr2')!);
    await h.flow.scan(qr.bin('rcv'));
    await h.flow.scan(qr.product('nut'));
    h.flow.setQty(4);
    await h.flow.acceptReceive();
    expect(h.recorded).toEqual([[{ product_id: 'nut', from_bin_id: 'trn', to_bin_id: 'rcv', qty_base: 4, document_id: 'tr2' }]]);
    await h.flow.scan(qr.product('nut'));
    h.flow.setQty(2);
    h.answers.push(false);
    await h.flow.acceptReceive();
    expect(h.confirms).toEqual([flowText.overTransitTitle]);
    expect(h.recorded).toHaveLength(1);
  });
});

describe('putaway hints', () => {
  test('only while moving a product out of the receiving zone', async () => {
    await h.flow.setMode('move');
    await h.flow.scan(qr.bin('a1'));
    await h.flow.scan(qr.product('bolt'));
    expect(h.flow.putawayHints()).toBeNull();
    h.flow.cancelCard();
    h.balances.set(balanceKey('bolt', 'rcv'), 50);
    await h.flow.scan(qr.bin('rcv'));
    expect(h.flow.putawayHints()).toBeNull(); // ще без товару
    await h.flow.scan(qr.product('bolt'));
    const hints = h.flow.putawayHints()!;
    expect(hints.withProduct.map((x) => [x.bin.id, x.qty])).toEqual([
      ['a1', 30],
      ['a2', 7],
    ]);
    // Неактивна, чужого складу й зони приймання — не пропонуються; інших порожніх у сховищі немає.
    expect(hints.emptyNearby).toEqual([]);
  });
});

describe('mode switching', () => {
  test('an unsaved card asks before switching; "no" keeps everything', async () => {
    await h.flow.scan(qr.bin('rcv'));
    await h.flow.scan(qr.product('bolt'));
    h.answers.push(false);
    await h.flow.setMode('move');
    expect(h.flow.state).toMatchObject({ mode: 'receive', card: { qty: 1 } });
    h.answers.push(true);
    await h.flow.setMode('move');
    expect(h.flow.state).toMatchObject({ mode: 'move', card: null, bin: null });
    // Сесія скинута: товар без комірки знову відхиляється.
    await h.flow.scan(qr.product('bolt'));
    expect(last().text).toBe(uk.scanErrors.scan_bin_first);
  });

  test('switching without a card does not ask', async () => {
    await h.flow.setMode('info');
    expect(h.confirms).toEqual([]);
    expect(h.flow.state.mode).toBe('info');
  });
});

describe('info', () => {
  beforeEach(async () => {
    await h.flow.setMode('info');
  });

  test('bin shows its contents', async () => {
    await h.flow.scan(qr.bin('a1'));
    const info = h.flow.state.info;
    expect(info?.kind).toBe('bin');
    expect(info?.kind === 'bin' && info.lines.map((l) => [l.product?.sku, l.qty])).toEqual([
      ['BLT', 30],
      ['NUT', 5],
    ]);
  });

  test('product needs no active bin and shows locations sorted by code; a pack resolves to its product', async () => {
    await h.flow.scan(qr.pack('boltBox'));
    const info = h.flow.state.info;
    expect(info?.kind === 'product' && info.lines.map((l) => [l.bin?.code, l.qty])).toEqual([
      ['A-01-1-1', 30],
      ['A-01-1-2', 7],
    ]);
  });

  test('inactive and unknown products are reported', async () => {
    await h.flow.scan(qr.product('dead'));
    expect(last().text).toBe(uk.scanErrors.inactive_product);
    await h.flow.scan(encodeQr('product', 'ZZZZZZZZ'));
    expect(last().text).toBe(uk.scanErrors.not_found);
  });
});

describe('manual entry', () => {
  test('bin code, then SKU; QR text works as is', async () => {
    await h.flow.manual('rcv');
    expect(h.flow.state.bin?.id).toBe('rcv');
    await h.flow.manual('blt');
    expect(h.flow.state.card?.product.id).toBe('bolt');
    await h.flow.manual(` p:${L.bolt.toLowerCase()} `);
    expect(h.flow.state.card?.qty).toBe(2);
  });

  test('unknown text is reported', async () => {
    await h.flow.manual('nope');
    expect(last()).toEqual({ ok: false, text: uk.scanErrors.not_found });
  });
});

describe('busy', () => {
  test('scans during a pending confirm are ignored', async () => {
    await h.flow.setMode('move');
    await h.flow.scan(qr.bin('a2'));
    await h.flow.scan(qr.product('bolt'));
    h.flow.setQty(50);
    let resolve!: (v: boolean) => void;
    h.confirmWith = () => new Promise<boolean>((r) => (resolve = r));
    const pending = h.flow.scan(qr.bin('a1'));
    expect(h.flow.state.busy).toBe(true);
    await h.flow.scan(qr.product('nut'));
    expect(h.flow.state.card?.product.id).toBe('bolt');
    resolve(true);
    await pending;
    expect(h.flow.state.busy).toBe(false);
    expect(h.recorded).toHaveLength(1);
  });
});
