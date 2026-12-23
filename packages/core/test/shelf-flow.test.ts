import { beforeEach, describe, expect, test } from 'vitest';
import {
  MemoryReplica, ShelfFlow, applyMovements, balanceKey, encodeQr, encodeUnitQr, flowText, shelfPrompt, shelfText, uk, unitText,
  type BalanceKey, type Change, type DocumentRow, type MovementDraft,
} from '@wms/core';

const WH = 'wh-1';
const L = {
  a1: 'A0100001', a2: 'A0100002', off: 'D1SAB1ED', rcv: 'RCV00001', shp: 'SHP00001', def: 'DEF00001', trn: 'TRN00001', other: 'K9000001', rack: 'RACK0001',
  lamp: 'P0000001', paint: 'X0000001', bolt: 'B0000001', nut: 'N0000001', boltBox: 'BX000001',
};
/** Нова коробка, коробка на a1, вивантажена, загублена, у дорозі до нас. */
const U = { lamp1: 'V0000001', lamp2: 'V0000002', fresh: 'V0000003', stock: 'V0000004', shipped: 'V0000005', lost: 'V0000006', coming: 'V0000007', bad: 'V0000008' };

function replica(only?: string[]): MemoryReplica {
  const r = new MemoryReplica();
  const row = (table: Change['table'], data: Record<string, unknown>): Change => ({ table, seq: 0, row: data });
  const bin = (id: string, code: string, zone: string, extra: object = {}) =>
    row('bins', { id, warehouse_id: WH, zone_id: zone, rack_id: null, code, label: L[id as keyof typeof L], is_active: !only || only.includes(id), ...extra });
  const product = (id: string, sku: string, name: string, extra: object = {}) =>
    row('products', { id, sku, name, base_unit: 'шт', label: L[id as keyof typeof L], is_active: true, ...extra });
  const unit = (label: string, status: string, qty: number, bin_id: string | null) =>
    row('unit_labels', { id: `u-${label}`, product_id: 'paint', label, kind: 'box', qty, status, warehouse_id: bin_id && WH, bin_id, received_at: null, shipped_at: null });
  const doc = (id: string, type: string, from: string, to: string | null) =>
    row('documents', { id, type, warehouse_id: from, counterpart_warehouse_id: to, status: 'open', number: id.toUpperCase(), note: '', external_ref: null, created_at: '' });
  const line = (id: string, document_id: string, product_id: string) => row('document_lines', { id, document_id, line_no: 1, product_id, bin_id: null, qty_expected: 10 });
  void r.applyChanges(
    [
      ...['storage', 'receiving', 'shipping', 'transit', 'defect'].map((type) => row('zones', { id: `z-${type}`, warehouse_id: WH, type })),
      bin('a1', 'A-01-1-1', 'z-storage'), bin('a2', 'A-01-2-1', 'z-storage'), bin('off', 'A-01-3-1', 'z-storage', { is_active: false }),
      bin('rcv', 'RCV', 'z-receiving'), bin('shp', 'SHP', 'z-shipping'), bin('trn', 'TRN', 'z-transit'), bin('def', 'DEF', 'z-defect'), bin('other', 'K9', 'z-x', { warehouse_id: 'wh-9' }),
      product('lamp', 'LAMP', 'Лампа', { storage_type: 'piece' }), product('paint', 'PAINT', 'Фарба', { storage_type: 'box' }),
      product('bolt', 'BLT', 'Болт'), product('nut', 'NUT', 'Гайка'),
      row('pack_units', { id: 'pk', product_id: 'bolt', name: 'Коробка', factor: 100, label: L.boltBox, is_active: true }),
      unit(U.stock, 'in_stock', 30, 'a1'), unit(U.shipped, 'shipped', 24, null), unit(U.lost, 'lost', 40, null), unit(U.coming, 'in_stock', 12, 'trn'), unit(U.bad, 'in_stock', 6, 'def'),
      doc('rec', 'receipt', WH, null), line('l1', 'rec', 'bolt'), line('l3', 'rec', 'paint'),
      doc('tr', 'inter_transfer', 'wh-9', WH), line('l2', 'tr', 'nut'), line('l4', 'tr', 'paint'),
    ],
    1,
    '2026-12-22T00:00:00Z',
  );
  return r;
}

const bin = (k: keyof typeof L) => encodeQr('bin', L[k]);
const goods = (k: keyof typeof L) => encodeQr('product', L[k]);
const unit = (product: 'lamp' | 'paint', u: keyof typeof U) => encodeUnitQr(L[product], U[u]);

let flow: ShelfFlow;
let recorded: MovementDraft[][];
let signals: Array<{ ok: boolean; text: string }>;
let confirms: string[];
let answers: boolean[];
let failNext: boolean;
let clock: number;
let balances: Map<BalanceKey, number>;
const rep = replica();
const docOf = (id: string) => rep.document(id) as DocumentRow;
const last = () => signals.at(-1)!;

beforeEach(() => {
  [recorded, signals, confirms, answers, failNext, clock] = [[], [], [], [], false, 0];
  balances = new Map([[balanceKey('bolt', 'a1'), 30], [balanceKey('nut', 'trn'), 5]]);
  flow = new ShelfFlow(rep, WH, {
    record: async (drafts) => {
      if (failNext) {
        failNext = false;
        throw new Error('disk full');
      }
      recorded.push(drafts);
      balances = applyMovements(balances, drafts);
    },
    confirm: async (title) => (confirms.push(title), answers.shift() ?? false),
    signal: (ok, text) => void signals.push({ ok, text }),
    balances: () => balances,
    unsynced: () => recorded.flat(),
    // Скани йдуть один за одним із розумною паузою; камеру, що «залипла», перевіряє окремий тест.
    now: () => (clock += 10_000),
  });
});

describe('прийняття: поличка, далі товар за товаром', () => {
  test('без полички товар не приймається; після неї кожна штука записується самим сканом', async () => {
    expect(shelfPrompt(flow.state)).toBe('Скануйте поличку');
    for (const code of [unit('lamp', 'lamp1'), goods('bolt')]) {
      await flow.scan(code);
      expect(last()).toEqual({ ok: false, text: shelfText.shelfFirst });
    }
    await flow.scan(bin('a1'));
    expect(shelfPrompt(flow.state)).toBe('Поличка A-01-1-1: скануйте товар');
    await flow.scan(unit('lamp', 'lamp1'));
    await flow.scan(unit('lamp', 'lamp2'));
    expect(recorded).toEqual([
      [{ product_id: 'lamp', from_bin_id: null, to_bin_id: 'a1', qty_base: 1, unit_code: U.lamp1 }],
      [{ product_id: 'lamp', from_bin_id: null, to_bin_id: 'a1', qty_base: 1, unit_code: U.lamp2 }],
    ]);
    expect(flow.state).toMatchObject({ shelf: { id: 'a1' }, card: null });
    await flow.scan(unit('lamp', 'lamp1'));
    expect(last()).toEqual({ ok: false, text: unitText.alreadyInStock('A-01-1-1') });
  });

  test('інша поличка — лише після «Змінити поличку»', async () => {
    await flow.scan(bin('a1'));
    await flow.scan(bin('a2'));
    expect(last()).toEqual({ ok: false, text: shelfText.shelfLocked('A-01-1-1') });
    expect(flow.state.shelf?.id).toBe('a1');
    await flow.changeShelf();
    expect(shelfPrompt(flow.state)).toBe(shelfText.scanShelf);
    await flow.scan(bin('a2'));
    await flow.scan(unit('lamp', 'lamp1'));
    expect(recorded[0]![0]).toMatchObject({ to_bin_id: 'a2' });
  });

  test('коробка чекає кількість; з нею записується кнопкою, наступним товаром або зміною полички', async () => {
    await flow.scan(bin('a1'));
    await flow.scan(unit('paint', 'fresh'));
    expect(shelfPrompt(flow.state)).toBe(shelfText.enterQty);
    await flow.accept();
    await flow.scan(unit('lamp', 'lamp1'));
    expect(last()).toEqual({ ok: false, text: shelfText.qtyFirst });
    await flow.changeShelf();
    expect(flow.state).toMatchObject({ shelf: { id: 'a1' }, card: { qty: null } });
    expect(recorded).toEqual([]);
    flow.setQty(24);
    await flow.scan(unit('lamp', 'lamp1'));
    expect(recorded.map((d) => [d[0]!.unit_code, d[0]!.qty_base])).toEqual([[U.fresh, 24], [U.lamp1, 1]]);
    await flow.scan(unit('paint', 'lost'));
    expect(last()).toEqual({ ok: true, text: unitText.foundBox });
    flow.setQty(39);
    await flow.accept();
    expect(recorded[2]![0]).toMatchObject({ unit_code: U.lost, qty_base: 39, to_bin_id: 'a1' });
  });

  test('товар без наклейки накопичується й лягає на поличку через зону приймання', async () => {
    await flow.scan(bin('a1'));
    await flow.scan(goods('bolt'));
    await flow.scan(encodeQr('pack', L.boltBox));
    expect(flow.state.card).toMatchObject({ qty: 101 });
    await flow.scan(goods('nut'));
    expect(recorded).toEqual([
      [
        { product_id: 'bolt', from_bin_id: null, to_bin_id: 'rcv', qty_base: 101 },
        { product_id: 'bolt', from_bin_id: 'rcv', to_bin_id: 'a1', qty_base: 101 },
      ],
    ]);
    flow.setQty(6);
    await flow.changeShelf();
    expect(balances.get(balanceKey('nut', 'a1'))).toBe(6);
    expect(balances.get(balanceKey('nut', 'rcv')) ?? 0).toBe(0);
    // У саму зону приймання — одним рухом.
    await flow.scan(bin('rcv'));
    await flow.scan(goods('nut'));
    await flow.accept();
    expect(recorded.at(-1)).toEqual([{ product_id: 'nut', from_bin_id: null, to_bin_id: 'rcv', qty_base: 1 }]);
  });

  test('не поличка: відвантаження, «В дорозі», вимкнена, чужий склад, торець стелажа, сміття', async () => {
    for (const [raw, text] of [
      [bin('shp'), shelfText.wrongZone], [bin('trn'), shelfText.wrongZone], [bin('off'), uk.scanErrors.inactive_bin],
      [bin('other'), uk.scanErrors.other_warehouse], [encodeQr('rack', L.rack), flowText.rack], ['hello', uk.scanErrors.unknown_code],
    ] as const) {
      await flow.scan(raw);
      expect(last()).toEqual({ ok: false, text });
    }
    expect(flow.state.shelf).toBeNull();
  });

  test('помилка запису лишає картку й поличку', async () => {
    await flow.scan(bin('a1'));
    failNext = true;
    await flow.scan(unit('lamp', 'lamp1'));
    expect(last()).toEqual({ ok: false, text: flowText.recordFailed('disk full') });
    expect(flow.state.card).toMatchObject({ unit: { label: U.lamp1 }, qty: 1 });
    await flow.accept();
    expect(recorded).toHaveLength(1);
    expect(flow.state.card).toBeNull();
  });

  test('камера, що далі бачить оброблений код, не повторює ні дії, ні помилки', async () => {
    let t = 0;
    flow = new ShelfFlow(rep, WH, {
      record: async (d) => void recorded.push(d), confirm: async () => false, signal: (ok, text) => void signals.push({ ok, text }),
      balances: () => balances, unsynced: () => recorded.flat(), now: () => t,
    });
    await flow.scan(bin('a1'));
    await flow.scan(unit('lamp', 'lamp1'));
    const count = signals.length;
    for (t = 1500; t <= 9000; t += 1500) await flow.scan(unit('lamp', 'lamp1'));
    expect(signals).toHaveLength(count);
    t += 5000;
    await flow.scan(unit('lamp', 'lamp1'));
    expect(last().ok).toBe(false);
  });
});

describe('прийняття за документом', () => {
  test('накладна: рух несе документ; товар поза нею — після підтвердження', async () => {
    await flow.setDocument(docOf('rec'));
    await flow.scan(bin('a1'));
    await flow.scan(goods('bolt'));
    await flow.scan(unit('paint', 'fresh'));
    flow.setQty(5);
    await flow.accept();
    expect(recorded.map((d) => d.map((m) => m.document_id ?? null))).toEqual([['rec', null], ['rec']]);
    await flow.scan(goods('nut'));
    expect(confirms).toEqual([flowText.unplannedTitle]);
    expect(last()).toEqual({ ok: false, text: flowText.unplannedSkipped });
    expect(flow.state.card).toBeNull();
    // Зміна документа спершу записує відкриту картку в попередній.
    await flow.scan(goods('bolt'));
    await flow.setDocument(null);
    expect(recorded.at(-1)![0]!.document_id).toBe('rec');
    expect(flow.state.document).toBeNull();
  });

  test('між складами: з «В дорозі»; наклейка — самим сканом; більше, ніж їде, — питає', async () => {
    await flow.setDocument(docOf('tr'));
    await flow.scan(bin('a1'));
    await flow.scan(unit('paint', 'coming'));
    expect(recorded).toEqual([[{ product_id: 'paint', from_bin_id: 'trn', to_bin_id: 'a1', qty_base: 12, unit_code: U.coming, document_id: 'tr' }]]);
    await flow.scan(goods('nut'));
    flow.setQty(4);
    await flow.accept();
    expect(recorded[1]).toEqual([{ product_id: 'nut', from_bin_id: 'trn', to_bin_id: 'a1', qty_base: 4, document_id: 'tr' }]);
    await flow.scan(goods('nut'));
    flow.setQty(2);
    await flow.accept();
    expect(confirms).toEqual([flowText.overTransitTitle]);
    expect(recorded).toHaveLength(2);
  });
});

describe('вивантаження: досить самого товару', () => {
  beforeEach(async () => void (await flow.setMode('ship')));

  test('наклейка списується самим сканом звідти, де лежить, — і з полички, і з зони приймання', async () => {
    await flow.setMode('receive');
    await flow.scan(bin('rcv'));
    await flow.scan(unit('lamp', 'lamp1'));
    await flow.setMode('ship');
    expect(shelfPrompt(flow.state)).toBe('Скануйте товар для відвантаження');
    await flow.scan(unit('lamp', 'lamp1'));
    await flow.scan(unit('paint', 'stock'));
    expect(recorded.slice(1)).toEqual([
      [{ product_id: 'lamp', from_bin_id: 'rcv', to_bin_id: null, qty_base: 1, unit_code: U.lamp1, reason: 'unit_shipped' }],
      [{ product_id: 'paint', from_bin_id: 'a1', to_bin_id: null, qty_base: 30, unit_code: U.stock, reason: 'unit_shipped' }],
    ]);
    expect(confirms).toEqual([]);
    expect(flow.state.card).toBeNull();
    await flow.scan(unit('paint', 'stock'));
    expect(last()).toEqual({ ok: false, text: unitText.alreadyShipped });
    await flow.scan(bin('a1'));
    expect(last()).toEqual({ ok: false, text: shelfText.itemFirst });
  });

  test('наклейка в зоні браку — лише після підтвердження', async () => {
    await flow.scan(unit('paint', 'bad'));
    expect(confirms).toEqual([shelfText.defectTitle]);
    expect(last()).toEqual({ ok: false, text: shelfText.notShipped });
    expect(recorded).toEqual([]);
    answers.push(true);
    await flow.scan(unit('paint', 'bad'));
    expect(recorded[0]![0]).toMatchObject({ from_bin_id: 'def', to_bin_id: null, unit_code: U.bad });
  });

  test('звичайний код в одному місці: поличку не питаємо, наступний товар записує попередній', async () => {
    await flow.scan(goods('bolt'));
    await flow.scan(goods('bolt'));
    flow.setQty(20);
    expect(flow.source()).toMatchObject({ bin: { id: 'a1' }, sure: true });
    await flow.scan(unit('paint', 'stock'));
    expect(recorded[0]).toEqual([
      { product_id: 'bolt', from_bin_id: 'a1', to_bin_id: 'shp', qty_base: 20 },
      { product_id: 'bolt', from_bin_id: 'shp', to_bin_id: null, qty_base: 20 },
    ]);
    expect(recorded).toHaveLength(2);
    await flow.scan(goods('bolt'));
    flow.setQty(11);
    await flow.accept();
    expect(confirms).toEqual([flowText.overBookTitle]);
    expect(recorded).toHaveLength(2);
  });

  test('нерозміщений товар зникає із зони приймання без скану місця', async () => {
    balances = new Map([[balanceKey('nut', 'rcv'), 8]]);
    await flow.scan(goods('nut'));
    flow.setQty(8);
    await flow.accept();
    expect(recorded[0]!.map((m) => [m.from_bin_id, m.to_bin_id, m.qty_base])).toEqual([['rcv', 'shp', 8], ['shp', null, 8]]);
    expect(balances.get(balanceKey('nut', 'rcv')) ?? 0).toBe(0);
  });

  test('кілька місць: зона приймання — кнопкою, поличка — сканом; мовчки не вгадуємо', async () => {
    balances = new Map([[balanceKey('bolt', 'a1'), 30], [balanceKey('bolt', 'rcv'), 5], [balanceKey('bolt', 'def'), 9], [balanceKey('bolt', 'shp'), 9]]);
    await flow.scan(goods('bolt'));
    expect(flow.places('bolt').map((p) => [p.bin.id, p.qty])).toEqual([['a1', 30], ['rcv', 5]]);
    expect(shelfPrompt(flow.state, false, flow.source())).toBe(shelfText.confirmSource('RCV'));
    await flow.scan(goods('nut'));
    expect(last()).toEqual({ ok: false, text: shelfText.finishFirst('Болт') });
    await flow.accept();
    expect(recorded.at(-1)![0]).toMatchObject({ from_bin_id: 'rcv', qty_base: 1 });
    await flow.scan(goods('bolt'));
    await flow.scan(bin('a1'));
    expect(recorded.at(-1)![0]).toMatchObject({ from_bin_id: 'a1', qty_base: 1 });
    // У зоні приймання стільки немає — кнопки теж немає, треба поличка.
    await flow.scan(goods('bolt'));
    flow.setQty(6);
    expect(flow.source()).toBeNull();
    expect(shelfPrompt(flow.state, false, null)).toBe(shelfText.scanSource);
    await flow.accept();
    expect(recorded).toHaveLength(2);
  });

  test('не на складі, загублена, ще в дорозі — відмова', async () => {
    for (const [u, text] of [['fresh', unitText.notInStock], ['lost', unitText.notInStock], ['shipped', unitText.alreadyShipped], ['coming', shelfText.shipFromTransit]] as const) {
      await flow.scan(unit('paint', u));
      expect(last()).toEqual({ ok: false, text });
    }
  });
});

describe('повернення: як прийняття', () => {
  beforeEach(async () => void (await flow.setMode('return')));

  test('поличка, далі вивантажені товари; коробку перераховують', async () => {
    await flow.scan(unit('paint', 'shipped'));
    expect(last()).toEqual({ ok: false, text: shelfText.shelfFirst });
    await flow.scan(bin('a2'));
    await flow.scan(unit('paint', 'stock'));
    expect(last()).toEqual({ ok: false, text: unitText.inStockNoReturn('A-01-1-1') });
    await flow.scan(unit('paint', 'fresh'));
    expect(last()).toEqual({ ok: false, text: unitText.notShipped });
    await flow.scan(unit('paint', 'shipped'));
    expect(flow.state.card).toMatchObject({ qty: 24, confirmed: false });
    // Підставлена кількість — ще не перерахована: наступний скан її мовчки не запише.
    await flow.scan(goods('bolt'));
    expect(last()).toEqual({ ok: false, text: shelfText.qtyFirst });
    flow.setQty(20);
    await flow.accept();
    expect(recorded).toEqual([[{ product_id: 'paint', from_bin_id: null, to_bin_id: 'a2', qty_base: 20, unit_code: U.shipped, reason: 'unit_returned' }]]);
    await flow.scan(goods('bolt'));
    await flow.accept();
    expect(recorded[1]!.map((m) => m.reason ?? null)).toEqual(['returned', null]);
    expect(flow.state.shelf?.id).toBe('a2');
  });
});

describe('відкритий склад: одне місце на весь склад', () => {
  // Діють лише a1 (єдине місце зберігання) і службові комірки.
  const open = replica(['a1', 'rcv', 'shp', 'trn']);
  beforeEach(() => {
    flow = new ShelfFlow(open, WH, {
      record: async (d) => {
        recorded.push(d);
        balances = applyMovements(balances, d);
      },
      confirm: async (title) => (confirms.push(title), answers.shift() ?? false),
      signal: (ok, text) => void signals.push({ ok, text }),
      balances: () => balances,
      unsynced: () => recorded.flat(),
      now: () => (clock += 10_000),
    });
  });

  test('код складу → вибір → товари один за одним, без жодної полички', async () => {
    expect(shelfPrompt(flow.state, true)).toBe('Скануйте код складу');
    await flow.scan(unit('lamp', 'lamp1'));
    expect(last()).toEqual({ ok: false, text: shelfText.floorFirst });
    await flow.scan(bin('a1'));
    expect(shelfPrompt(flow.state, true)).toBe('Прийняти чи відвантажити?');
    await flow.scan(unit('lamp', 'lamp1'));
    expect(last()).toEqual({ ok: false, text: shelfText.chooseFirst });
    expect(flow.choose('receive')).toBe(true);
    expect(shelfPrompt(flow.state, true)).toBe('Прийняття: скануйте товар');
    await flow.scan(unit('lamp', 'lamp1'));
    await flow.scan(unit('lamp', 'lamp2'));
    expect(recorded.map((d) => [d[0]!.from_bin_id, d[0]!.to_bin_id])).toEqual([[null, 'a1'], [null, 'a1']]);

    await flow.scan(bin('a1'));
    flow.choose('ship');
    expect(shelfPrompt(flow.state, true)).toBe('Відвантаження: скануйте товар');
    await flow.scan(unit('lamp', 'lamp1'));
    await flow.scan(unit('paint', 'stock'));
    expect(recorded.slice(2)).toEqual([
      [{ product_id: 'lamp', from_bin_id: 'a1', to_bin_id: null, qty_base: 1, unit_code: U.lamp1, reason: 'unit_shipped' }],
      [{ product_id: 'paint', from_bin_id: 'a1', to_bin_id: null, qty_base: 30, unit_code: U.stock, reason: 'unit_shipped' }],
    ]);
    expect(confirms).toEqual([]);
  });

  test('товар без наклейки: наступний товар, кнопка чи «Змінити дію» записують; понад облік питає', async () => {
    await flow.scan(bin('a1'));
    flow.choose('ship');
    await flow.scan(goods('bolt'));
    flow.setQty(20);
    await flow.scan(goods('nut'));
    expect(recorded).toHaveLength(1);
    expect(recorded[0]!.map((m) => [m.from_bin_id, m.to_bin_id, m.qty_base])).toEqual([['a1', 'shp', 20], ['shp', null, 20]]);
    // Гайок на складі за обліком немає: без згоди не пишемо й не губимо картку.
    await flow.changeShelf();
    expect(confirms).toEqual([flowText.overBookTitle]);
    expect(flow.state).toMatchObject({ shelf: { id: 'a1' }, card: { product: { id: 'nut' } } });
    answers.push(true);
    await flow.accept();
    expect(recorded).toHaveLength(2);
    await flow.scan(goods('bolt'));
    await flow.changeShelf();
    expect(recorded).toHaveLength(3);
    expect(flow.state).toMatchObject({ choice: { id: 'a1' }, shelf: null, card: null });
  });

  test('нерозміщене: наклейка й звичайний товар списуються із зони приймання, хоч вибрано склад', async () => {
    balances = new Map([[balanceKey('nut', 'rcv'), 8]]);
    await flow.scan(bin('a1'));
    flow.choose('ship');
    await flow.scan(goods('nut'));
    await flow.accept();
    expect(recorded[0]![0]).toMatchObject({ from_bin_id: 'rcv', to_bin_id: 'shp' });
    // І без вибору: вкладка «Вивантаження» не вимагає коду складу.
    await flow.changeShelf();
    await flow.setMode('receive');
    await flow.setMode('ship');
    await flow.scan(unit('paint', 'stock'));
    expect(recorded[1]![0]).toMatchObject({ from_bin_id: 'a1', to_bin_id: null });
  });

  test('код складу, що лишився в кадрі, не питає вдруге; відмова не лишає картки', async () => {
    let t = 0;
    flow = new ShelfFlow(open, WH, {
      record: async (d) => void recorded.push(d), confirm: async () => false, signal: (ok, text) => void signals.push({ ok, text }),
      balances: () => balances, unsynced: () => recorded.flat(), now: () => t,
    });
    await flow.scan(bin('a1'));
    t = 8000;
    flow.choose('ship');
    t = 9000;
    await flow.scan(bin('a1'));
    expect(flow.state).toMatchObject({ mode: 'ship', shelf: { id: 'a1' }, choice: null });
    await flow.scan(unit('paint', 'fresh'));
    expect(last()).toEqual({ ok: false, text: unitText.notInStock });
    expect(flow.state.card).toBeNull();
  });

  test('повернення не питає; службові комірки не потрібні; ручне введення коду', async () => {
    await flow.scan(bin('rcv'));
    expect(last()).toEqual({ ok: false, text: shelfText.floorFirst });
    await flow.setMode('return');
    await flow.manual('A-01-1-1');
    expect(flow.state).toMatchObject({ choice: null, shelf: { id: 'a1' } });
    expect(shelfPrompt(flow.state, true)).toBe('Повернення: скануйте товар');
    await flow.setMode('ship');
    await flow.manual('A-01-1-1');
    expect(flow.state.choice?.id).toBe('a1');
    expect(await flow.setMode('receive')).toBe(true);
    expect(flow.state.choice).toBeNull();
  });
});

describe('режими й ручне введення', () => {
  test('незаписана картка: зміна режиму питає; «ні» лишає все на місці', async () => {
    await flow.scan(bin('a1'));
    await flow.scan(goods('bolt'));
    expect(await flow.setMode('ship')).toBe(false);
    expect(flow.state).toMatchObject({ mode: 'receive', shelf: { id: 'a1' }, card: { qty: 1 } });
    answers.push(true);
    expect(await flow.setMode('ship')).toBe(true);
    expect(flow.state).toMatchObject({ mode: 'ship', shelf: null, card: null });
  });

  test('код полички, потім артикул; невідоме — помилка', async () => {
    await flow.manual('a-01-1-1');
    expect(flow.state.shelf?.id).toBe('a1');
    await flow.manual('blt');
    await flow.manual('BLT');
    expect(flow.state.card?.qty).toBe(2);
    await flow.manual('nope');
    expect(last()).toEqual({ ok: false, text: uk.scanErrors.not_found });
  });
});
