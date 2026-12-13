'use client';

import { productMatchesQuery } from '@wms/core';
import { useEffect, useMemo, useState } from 'react';
import { Field, Notice, PageHeader, Spinner, fmt } from '@/components/ui';
import { WarehouseSelect, useWarehouseChoice } from '@/components/WarehouseSelect';
import { loadAllWarehouses } from '@/lib/documents';
import { loadBinRefs, loadProfiles, type BinRef } from '@/lib/inventory';
import { loadProducts } from '@/lib/products';
import { HISTORY_DAYS, JOURNAL_LIMIT, loadFlows, type FlowRow } from '@/lib/reports';
import type { Product } from '@/lib/types';
import { LiveStamp } from '@/components/LiveStamp';
import { useLive, useOnLiveChange } from '@/lib/live';
import { humanError } from '@/lib/errors';
import { useSession } from '@/lib/session';

const dateTime = new Intl.DateTimeFormat('uk-UA', { dateStyle: 'short', timeStyle: 'short' });

/** Окреме вікно: що надійшло на склад і що його залишило за останні два місяці. */
export default function HistoryPage() {
  const { warehouses } = useSession();
  const [warehouseId, setWarehouseId] = useWarehouseChoice();
  const [filter, setFilter] = useState('');
  const [products, setProducts] = useState<Map<string, Product>>(new Map());
  const [bins, setBins] = useState<Map<string, BinRef>>(new Map());
  const [people, setPeople] = useState<Map<string, string>>(new Map());
  const [allWh, setAllWh] = useState<Map<string, string>>(new Map());
  const [flows, setFlows] = useState<{ arrivals: FlowRow[]; departures: FlowRow[]; truncated: boolean }>();
  const [error, setError] = useState<string>();
  const live = useLive([warehouseId]);
  useOnLiveChange(live, () => {
    if (warehouseId) loadFlows(warehouseId).then(setFlows, (e) => setError(humanError(e)));
  });

  useEffect(() => {
    const fail = (e: unknown) => setError(humanError(e));
    loadProducts().then((ps) => setProducts(new Map(ps.map((p) => [p.id, p]))), fail);
    loadBinRefs().then(setBins, fail);
    loadAllWarehouses().then((ws) => setAllWh(new Map(ws.map((w) => [w.id, w.code]))), fail);
    loadProfiles().then(setPeople, () => undefined);
  }, []);

  useEffect(() => {
    if (!warehouseId) return;
    setFlows(undefined);
    setError(undefined);
    loadFlows(warehouseId).then(setFlows, (e) => setError(humanError(e)));
  }, [warehouseId]);

  const match = (r: FlowRow) => {
    const q = filter.trim().toLowerCase();
    if (!q) return true;
    const p = products.get(r.product_id);
    return (!!p && productMatchesQuery(p, q)) || (r.unit_labels?.label.toLowerCase().includes(q) ?? false);
  };
  const arrivals = useMemo(() => (flows?.arrivals ?? []).filter(match), [flows, filter, products]);
  const departures = useMemo(() => (flows?.departures ?? []).filter(match), [flows, filter, products]);

  if (!warehouses.length) return <Notice kind="warning">Немає доступних складів.</Notice>;
  const bin = (id: string | null) => (id ? (bins.get(id)?.code ?? '?') : '');
  const other = (whId: string | null, none: string) => (whId ? `склад ${allWh.get(whId) ?? '?'}` : none);

  return (
    <>
      <PageHeader title="Надходження і вивантаження">
        <LiveStamp live={live} />
        <WarehouseSelect value={warehouseId} onChange={setWarehouseId} />
      </PageHeader>
      <div className="row" style={{ marginBottom: 12 }}>
        <Field label="Артикул, назва або код наклейки">
          <input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="усе" />
        </Field>
      </div>
      <p className="muted">
        Останні {HISTORY_DAYS} днів за часом на пристрої. Вивантажений товар зникає із залишків, а тут лишається видно, коли, звідки й ким він виданий; повернення з телефона показані серед надходжень. Повний журнал без обмеження строку — у «Звітах».
      </p>
      {error ? <Notice kind="error">{error}</Notice> : null}
      {flows?.truncated ? <Notice kind="warning">Показано перші {fmt.format(JOURNAL_LIMIT)} рухів.</Notice> : null}
      {!flows ? (
        <Spinner />
      ) : (
        <>
          <h2>Надходження ({arrivals.length})</h2>
          <FlowTable rows={arrivals} products={products} people={people} place={(r) => bin(r.to_bin_id)} placeTitle="Куди" origin={(r) => other(r.from_warehouse_id, r.reason === 'unit_returned' ? 'повернення' : 'ззовні')} originTitle="Звідки" />
          <h2>Вивантаження ({departures.length})</h2>
          <FlowTable rows={departures} products={products} people={people} place={(r) => bin(r.from_bin_id)} placeTitle="Звідки" origin={(r) => (r.to_warehouse_id ? other(r.to_warehouse_id, '') : r.unit_labels ? 'вивантажено' : r.reason ? `списано: ${r.reason}` : 'видано')} originTitle="Куди" />
        </>
      )}
    </>
  );
}

function FlowTable(props: {
  rows: FlowRow[];
  products: Map<string, Product>;
  people: Map<string, string>;
  place: (r: FlowRow) => string;
  placeTitle: string;
  origin: (r: FlowRow) => string;
  originTitle: string;
}) {
  const { rows, products, people } = props;
  if (rows.length === 0) return <Notice>Немає записів.</Notice>;
  return (
    <div className="table-wrap">
      <table className="grid">
        <thead>
          <tr>
            <th>Коли</th>
            <th>Артикул</th>
            <th>Назва</th>
            <th className="num">Кількість</th>
            <th>Наклейка</th>
            <th>{props.placeTitle}</th>
            <th>{props.originTitle}</th>
            <th>Хто</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => {
            const p = products.get(r.product_id);
            return (
              <tr key={r.id}>
                <td>{dateTime.format(new Date(r.created_at_device))}</td>
                <td className="mono">{p?.sku ?? '?'}</td>
                <td>{p?.name ?? ''}</td>
                <td className="num">
                  {fmt.format(r.qty_base)} {p?.base_unit || 'шт'}
                </td>
                <td className="mono">{r.unit_labels ? `${r.unit_labels.label} (${r.unit_labels.kind === 'box' ? 'коробка' : 'штука'})` : ''}</td>
                <td className="mono">{props.place(r)}</td>
                <td>{props.origin(r)}</td>
                <td>{people.get(r.user_id) || r.user_id.slice(0, 8)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
