'use client';

import { useEffect, useMemo, useState } from 'react';
import { stockByProduct, turnoverByProduct, type ProductStock, type Turnover } from '@wms/core';
import { Button, Field, Notice, PageHeader, Spinner, fmt } from '@/components/ui';
import { WarehouseSelect, useWarehouseChoice } from '@/components/WarehouseSelect';
import { loadAllWarehouses } from '@/lib/documents';
import { loadBinRefs, loadProfiles, type BinRef } from '@/lib/inventory';
import { XLSX_TYPE, downloadBytes, loadProducts } from '@/lib/products';
import { JOURNAL_LIMIT, loadDocumentNumbers, loadJournal, loadStock, type JournalRow } from '@/lib/reports';
import type { Product } from '@/lib/types';
import { buildXlsx, type XlsxCell } from '@/lib/xlsx';
import { LiveStamp } from '@/components/LiveStamp';
import { useLive, useOnLiveChange } from '@/lib/live';
import { humanError } from '@/lib/errors';
import { useSession } from '@/lib/session';

type Kind = 'stock' | 'turnover' | 'journal';
const KIND_NAMES: Record<Kind, string> = { stock: 'Залишки', turnover: 'Оборот за період', journal: 'Журнал рухів' };
const dateTime = new Intl.DateTimeFormat('uk-UA', { dateStyle: 'short', timeStyle: 'medium' });
const isoDay = (d: Date) => d.toISOString().slice(0, 10);

/** Зведені звіти складу: залишки, оборот і журнал рухів за період, з вивантаженням у Excel. */
export default function ReportsPage() {
  const { warehouses } = useSession();
  const [warehouseId, setWarehouseId] = useWarehouseChoice();
  const [kind, setKind] = useState<Kind>('stock');
  const [from, setFrom] = useState(() => isoDay(new Date(Date.now() - 6 * 86_400_000)));
  const [to, setTo] = useState(() => isoDay(new Date()));
  const [filter, setFilter] = useState('');
  const [products, setProducts] = useState<Map<string, Product>>(new Map());
  const [bins, setBins] = useState<Map<string, BinRef>>(new Map());
  const [people, setPeople] = useState<Map<string, string>>(new Map());
  const [allWh, setAllWh] = useState<Map<string, string>>(new Map());
  const [stock, setStock] = useState<ProductStock[]>();
  const [journal, setJournal] = useState<{ rows: JournalRow[]; truncated: boolean; docs: Map<string, string> }>();
  const [error, setError] = useState<string>();

  useEffect(() => {
    const fail = (e: unknown) => setError(humanError(e));
    loadProducts().then((ps) => setProducts(new Map(ps.map((p) => [p.id, p]))), fail);
    loadBinRefs().then(setBins, fail);
    loadAllWarehouses().then((ws) => setAllWh(new Map(ws.map((w) => [w.id, w.code]))), fail);
    // Імена бачать лише завідувачі й власник (RLS profiles); іншим — скорочений id.
    loadProfiles().then(setPeople, () => undefined);
  }, []);

  /** Перечитати звіт; quiet — без спінера (автооновлення). */
  const loadReport = (quiet: boolean) => {
    if (!warehouseId) return;
    if (!quiet) setError(undefined);
    if (kind === 'stock') {
      if (!quiet) setStock(undefined);
      loadStock(warehouseId).then((rows) => setStock(stockByProduct(rows)), (e) => setError(humanError(e)));
      return;
    }
    if (!from || !to || from > to) return;
    if (!quiet) setJournal(undefined);
    const end = new Date(`${to}T00:00:00`);
    end.setDate(end.getDate() + 1);
    loadJournal(warehouseId, new Date(`${from}T00:00:00`).toISOString(), end.toISOString())
      .then(async (j) => {
        const ids = [...new Set(j.rows.map((r) => r.document_id).filter((x): x is string => !!x))];
        setJournal({ ...j, docs: await loadDocumentNumbers(ids) });
      })
      .catch((e) => setError(humanError(e)));
  };
  useEffect(() => loadReport(false), [warehouseId, kind, from, to]);
  const live = useLive([warehouseId]);
  useOnLiveChange(live, () => loadReport(true));

  const match = (productId: string) => {
    const q = filter.trim().toLowerCase();
    if (!q) return true;
    const p = products.get(productId);
    return !!p && (p.sku.toLowerCase().includes(q) || p.name.toLowerCase().includes(q));
  };
  const sku = (id: string) => products.get(id)?.sku ?? '?';
  const name = (id: string) => products.get(id)?.name ?? '';
  const unit = (id: string) => products.get(id)?.base_unit || 'шт';
  const bin = (id: string | null) => (id ? (bins.get(id)?.code ?? '?') : '—');
  const whName = (id: string) => allWh.get(id) ?? warehouses.find((w) => w.id === id)?.code ?? '?';
  // Комірки чужого складу RLS не показує — тоді пишемо склад.
  const place = (binId: string | null, whId: string | null, none: string) =>
    binId && bins.has(binId) ? bin(binId) : whId ? (whId === warehouseId ? bin(binId) : `склад ${whName(whId)}`) : none;
  const source = (r: JournalRow) => place(r.from_bin_id, r.from_warehouse_id, 'ззовні');
  const target = (r: JournalRow) => place(r.to_bin_id, r.to_warehouse_id, 'списано');

  const stockRows = useMemo(() => (stock ?? []).filter((p) => match(p.product_id)).sort((a, b) => sku(a.product_id).localeCompare(sku(b.product_id))), [stock, filter, products]);
  const turnover = useMemo<Turnover[]>(
    () => (journal ? turnoverByProduct(journal.rows, warehouseId).filter((t) => match(t.product_id)).sort((a, b) => sku(a.product_id).localeCompare(sku(b.product_id))) : []),
    [journal, warehouseId, filter, products],
  );
  const journalRows = useMemo(() => (journal?.rows ?? []).filter((r) => match(r.product_id)), [journal, filter, products]);
  const wh = warehouses.find((w) => w.id === warehouseId);

  const exportXlsx = () => {
    let rows: XlsxCell[][];
    let widths: number[];
    if (kind === 'stock') {
      rows = [['Артикул', 'Назва', 'Од.', 'Комірка', 'Залишок', 'Резерв', 'Доступно']];
      for (const p of stockRows) for (const b of p.bins) rows.push([sku(p.product_id), name(p.product_id), unit(p.product_id), bin(b.bin_id), b.qty, b.reserved, b.qty - b.reserved]);
      widths = [16, 44, 8, 14, 10, 10, 10];
    } else if (kind === 'turnover') {
      rows = [['Артикул', 'Назва', 'Од.', 'Надійшло', 'Вибуло', 'Переміщено всередині']];
      for (const t of turnover) rows.push([sku(t.product_id), name(t.product_id), unit(t.product_id), t.incoming, t.outgoing, t.internal]);
      widths = [16, 44, 8, 12, 12, 20];
    } else {
      rows = [['Час на пристрої', 'Отримано сервером', 'Артикул', 'Назва', 'Кількість', 'Звідки', 'Куди', 'Документ', 'Причина', 'Хто']];
      for (const r of journalRows) {
        rows.push([
          dateTime.format(new Date(r.created_at_device)),
          dateTime.format(new Date(r.received_at_server)),
          sku(r.product_id),
          name(r.product_id),
          r.qty_base,
          source(r),
          target(r),
          r.document_id ? (journal?.docs.get(r.document_id) ?? '') : '',
          r.reason ?? '',
          people.get(r.user_id) || r.user_id.slice(0, 8),
        ]);
      }
      widths = [18, 18, 16, 40, 10, 14, 14, 18, 24, 20];
    }
    const period = kind === 'stock' ? isoDay(new Date()) : `${from}_${to}`;
    downloadBytes(buildXlsx(rows, { sheetName: KIND_NAMES[kind], widths }), `${KIND_NAMES[kind].toLowerCase()}-${wh?.code ?? ''}-${period}.xlsx`, XLSX_TYPE);
  };

  if (!warehouses.length) return <Notice kind="warning">Немає доступних складів.</Notice>;
  const loading = kind === 'stock' ? !stock : !journal;
  return (
    <>
      <PageHeader title="Звіти">
        <LiveStamp live={live} />
        <WarehouseSelect value={warehouseId} onChange={setWarehouseId} />
        <select value={kind} onChange={(e) => setKind(e.target.value as Kind)} aria-label="Звіт">
          {(Object.keys(KIND_NAMES) as Kind[]).map((k) => (
            <option key={k} value={k}>
              {KIND_NAMES[k]}
            </option>
          ))}
        </select>
        <Button onClick={exportXlsx} disabled={loading}>
          Вивантажити в Excel
        </Button>
      </PageHeader>
      <div className="row" style={{ marginBottom: 12 }}>
        <Field label="Артикул або назва">
          <input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="усі товари" />
        </Field>
        {kind !== 'stock' ? (
          <>
            <Field label="З">
              <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
            </Field>
            <Field label="По">
              <input type="date" value={to} onChange={(e) => setTo(e.target.value)} />
            </Field>
          </>
        ) : null}
      </div>
      {kind !== 'stock' ? (
        <p className="muted">Період — за часом на пристрої, включно з обома датами. Якщо годинник телефона був неправильний, рух може потрапити не в той день (див. «Пристрої»).</p>
      ) : null}
      {from > to && kind !== 'stock' ? <Notice kind="warning">Дата «з» пізніша за «по».</Notice> : null}
      {error ? <Notice kind="error">{error}</Notice> : null}
      {journal?.truncated && kind !== 'stock' ? <Notice kind="warning">Показано перші {fmt.format(JOURNAL_LIMIT)} рухів. Звузьте період.</Notice> : null}
      {loading ? (
        <Spinner />
      ) : kind === 'stock' ? (
        stockRows.length === 0 ? (
          <Notice>На складі за обліком нічого немає.</Notice>
        ) : (
          <div className="table-wrap">
            <table className="grid">
              <thead>
                <tr>
                  <th>Артикул</th>
                  <th>Назва</th>
                  <th className="num">Залишок</th>
                  <th className="num">Резерв</th>
                  <th className="num">Доступно</th>
                  <th>Комірки</th>
                </tr>
              </thead>
              <tbody>
                {stockRows.map((p) => (
                  <tr key={p.product_id}>
                    <td className="mono">{sku(p.product_id)}</td>
                    <td>{name(p.product_id)}</td>
                    <td className="num">{fmt.format(p.qty)}</td>
                    <td className="num">{p.reserved ? fmt.format(p.reserved) : ''}</td>
                    <td className="num">{fmt.format(p.available)}</td>
                    <td className="muted">
                      {p.bins
                        .slice(0, 6)
                        .map((b) => `${bin(b.bin_id)}: ${fmt.format(b.qty)}`)
                        .join(', ')}
                      {p.bins.length > 6 ? ` і ще ${p.bins.length - 6}` : ''}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )
      ) : kind === 'turnover' ? (
        turnover.length === 0 ? (
          <Notice>За період рухів немає.</Notice>
        ) : (
          <div className="table-wrap">
            <table className="grid">
              <thead>
                <tr>
                  <th>Артикул</th>
                  <th>Назва</th>
                  <th className="num">Надійшло</th>
                  <th className="num">Вибуло</th>
                  <th className="num">Переміщено всередині</th>
                </tr>
              </thead>
              <tbody>
                {turnover.map((t) => (
                  <tr key={t.product_id}>
                    <td className="mono">{sku(t.product_id)}</td>
                    <td>{name(t.product_id)}</td>
                    <td className="num">{fmt.format(t.incoming)}</td>
                    <td className="num">{fmt.format(t.outgoing)}</td>
                    <td className="num">{fmt.format(t.internal)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )
      ) : journalRows.length === 0 ? (
        <Notice>За період рухів немає.</Notice>
      ) : (
        <div className="table-wrap">
          <table className="grid">
            <thead>
              <tr>
                <th>Час на пристрої</th>
                <th>Артикул</th>
                <th className="num">Кількість</th>
                <th>Звідки → куди</th>
                <th>Документ</th>
                <th>Хто</th>
              </tr>
            </thead>
            <tbody>
              {journalRows.slice(0, 1000).map((r) => (
                <tr key={r.id}>
                  <td className="muted">{dateTime.format(new Date(r.created_at_device))}</td>
                  <td className="mono">{sku(r.product_id)}</td>
                  <td className="num">{fmt.format(r.qty_base)}</td>
                  <td className="mono">
                    {source(r)} → {target(r)}
                  </td>
                  <td>{r.document_id ? (journal?.docs.get(r.document_id) ?? '') : (r.reason ?? '')}</td>
                  <td>{people.get(r.user_id) || r.user_id.slice(0, 8)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {journalRows.length > 1000 ? <p className="muted">На екрані перші 1000 рухів із {fmt.format(journalRows.length)}; повний список — у файлі Excel.</p> : null}
        </div>
      )}
    </>
  );
}
