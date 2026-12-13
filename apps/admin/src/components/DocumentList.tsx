'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { Notice, PageHeader, Spinner, fmt } from './ui';
import { DOCUMENT_STATUS_NAMES, loadAllWarehouses, loadDocuments, loadInTransit, type DocumentStatus, type DocumentSummary } from '@/lib/documents';
import { loadProducts } from '@/lib/products';
import type { Product } from '@/lib/types';
import { LiveStamp } from '@/components/LiveStamp';
import { useLive, useOnLiveChange } from '@/lib/live';
import { humanError } from '@/lib/errors';
import { useSession } from '@/lib/session';

export const WAREHOUSE_KEY = 'wms.documents.warehouse';
const date = new Intl.DateTimeFormat('uk-UA', { dateStyle: 'short', timeStyle: 'short' });

const TEXT = {
  receipt: {
    title: 'Приймання',
    create: 'Нове приймання',
    done: 'Прийнято / очікується',
    ref: 'Накладна',
    empty: 'Документів приймання ще немає. Створіть перший: позиції, очікувані кількості й етикетки на товар.',
    emptyRead: 'Документів приймання ще немає.',
  },
  shipment: {
    title: 'Відвантаження',
    create: 'Нове замовлення',
    done: 'Відібрано / замовлено',
    ref: 'Замовлення клієнта',
    empty: 'Замовлень на відвантаження ще немає. Створіть перше: товари й кількості, далі — лист відбору з резервом.',
    emptyRead: 'Замовлень на відвантаження ще немає.',
  },
  inter_transfer: {
    title: 'Між складами',
    create: 'Нове переміщення',
    done: 'Відправлено / план',
    ref: 'Підстава',
    empty: 'Переміщень між складами ще немає. Створіть перше: склад-отримувач, товари й кількості.',
    emptyRead: 'Переміщень між складами ще немає.',
  },
};

export type ListedType = keyof typeof TEXT;
export const DOC_BASE: Record<ListedType, string> = { receipt: '/documents/doc/', shipment: '/shipments/doc/', inter_transfer: '/transfers/doc/' };

/** Документи складу одного типу: відкриті й закриті, поступ за журналом рухів. */
export function DocumentList({ type }: { type: ListedType }) {
  const t = TEXT[type];
  const docBase = DOC_BASE[type];
  const { warehouses, access } = useSession();
  const [inTransit, setInTransit] = useState<Awaited<ReturnType<typeof loadInTransit>>>();
  const [products, setProducts] = useState<Map<string, Product>>();
  const [allWarehouses, setAllWarehouses] = useState<Map<string, { code: string }>>(new Map());
  useEffect(() => {
    if (type !== 'inter_transfer') return;
    loadAllWarehouses().then((ws) => setAllWarehouses(new Map(ws.map((w) => [w.id, w]))), (e) => setError(humanError(e)));
    loadInTransit().then(setInTransit, (e) => setError(humanError(e)));
    loadProducts().then((ps) => setProducts(new Map(ps.map((p) => [p.id, p]))), (e) => setError(humanError(e)));
  }, [type]);
  const whCode = (id: string | null) => (id ? (allWarehouses.get(id)?.code ?? warehouses.find((w) => w.id === id)?.code ?? '?') : '');
  const [warehouseId, setWarehouseId] = useState('');
  const [status, setStatus] = useState<'active' | DocumentStatus | 'all'>('active');
  const [docs, setDocs] = useState<DocumentSummary[]>();
  const [error, setError] = useState<string>();

  useEffect(() => {
    const saved = localStorage.getItem(WAREHOUSE_KEY);
    setWarehouseId(warehouses.find((w) => w.id === saved)?.id ?? warehouses[0]?.id ?? '');
  }, [warehouses]);
  useEffect(() => {
    if (!warehouseId) return;
    localStorage.setItem(WAREHOUSE_KEY, warehouseId);
    setDocs(undefined);
    setError(undefined);
    loadDocuments(warehouseId, type).then(setDocs, (e) => setError(humanError(e)));
  }, [warehouseId, type]);

  const live = useLive([warehouseId]);
  useOnLiveChange(live, () => {
    if (!warehouseId) return;
    loadDocuments(warehouseId, type).then(setDocs, (e) => setError(humanError(e)));
    if (type === 'inter_transfer') loadInTransit().then(setInTransit, (e) => setError(humanError(e)));
  });

  const warehouse = warehouses.find((w) => w.id === warehouseId);
  if (!warehouses.length) return <Notice kind="warning">Немає доступних складів.</Notice>;
  const canCreate = warehouse ? (type === 'shipment' ? access.canCreateShipment(warehouse.id) : access.canManageWarehouse(warehouse.id)) : false;
  const transfer = type === 'inter_transfer';
  const shown = (docs ?? []).filter((d) => (status === 'all' ? true : status === 'active' ? d.status === 'open' || d.status === 'draft' : d.status === status));

  return (
    <>
      <PageHeader title={t.title}>
        <LiveStamp live={live} />
        <select value={warehouseId} onChange={(e) => setWarehouseId(e.target.value)} aria-label="Склад">
          {warehouses.map((w) => (
            <option key={w.id} value={w.id}>
              {w.code} · {w.name}
            </option>
          ))}
        </select>
        <select value={status} onChange={(e) => setStatus(e.target.value as typeof status)} aria-label="Стан документів">
          <option value="active">Відкриті</option>
          <option value="done">Завершені</option>
          <option value="cancelled">Скасовані</option>
          <option value="all">Усі</option>
        </select>
        {canCreate ? (
          <Link className="btn btn-primary" href={`${docBase}?new=${warehouseId}&type=${type}`}>
            {t.create}
          </Link>
        ) : null}
      </PageHeader>
      {error ? <Notice kind="error">{error}</Notice> : null}
      {!docs ? (
        <Spinner />
      ) : shown.length === 0 ? (
        <Notice>
          {docs.length === 0
            ? canCreate
              ? t.empty
              : t.emptyRead
            : 'Немає документів у цьому стані.'}
        </Notice>
      ) : (
        <div className="table-wrap">
          <table className="grid">
            <thead>
              <tr>
                <th>Номер</th>
                {transfer ? <th>Звідки → куди</th> : null}
                <th>Створено</th>
                <th>Стан</th>
                <th className="num">Позицій</th>
                <th className="num">{t.done}</th>
                {transfer ? <th className="num">Прийнято</th> : null}
                <th>{t.ref}</th>
                <th>Примітка</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((d) => (
                <tr key={d.id} className={d.status === 'cancelled' ? 'inactive' : undefined}>
                  <td>
                    <Link href={`${docBase}?id=${d.id}`}>{d.number}</Link>
                  </td>
                  {transfer ? (
                    <td>
                      {whCode(d.warehouse_id)} → {whCode(d.counterpart_warehouse_id)}
                    </td>
                  ) : null}
                  <td className="muted">{date.format(new Date(d.created_at))}</td>
                  <td>
                    <span className={`badge badge-doc-${d.status}`}>{DOCUMENT_STATUS_NAMES[d.status]}</span>
                  </td>
                  <td className="num">{fmt.format(d.lines)}</td>
                  <td className="num">
                    {fmt.format(d.done)} / {d.expected ? fmt.format(d.expected) : '—'}
                  </td>
                  {transfer ? <td className="num">{fmt.format(d.received)}</td> : null}
                  <td>{d.external_ref ?? ''}</td>
                  <td className="muted">{d.note}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {transfer ? (
        <section className="panel stack" style={{ marginTop: 16 }}>
          <h2>В дорозі</h2>
          {!inTransit ? (
            <Spinner />
          ) : inTransit.length === 0 ? (
            <p className="muted">Усе відправлене прийнято: у дорозі нічого немає.</p>
          ) : (
            <div className="table-wrap">
              <table className="grid">
                <thead>
                  <tr>
                    <th>Документ</th>
                    <th>Звідки → куди</th>
                    <th>Створено</th>
                    <th>Артикул</th>
                    <th className="num">Відправлено</th>
                    <th className="num">Прийнято</th>
                    <th className="num">У дорозі</th>
                  </tr>
                </thead>
                <tbody>
                  {inTransit.map((r) => (
                    <tr key={`${r.document_id}|${r.product_id}`}>
                      <td>
                        <Link href={`${docBase}?id=${r.document_id}`}>{r.number}</Link>
                      </td>
                      <td>
                        {whCode(r.warehouse_id)} → {whCode(r.counterpart_warehouse_id)}
                      </td>
                      <td className="muted">{date.format(new Date(r.created_at))}</td>
                      <td className="mono">{products?.get(r.product_id)?.sku ?? '?'}</td>
                      <td className="num">{fmt.format(r.dispatched)}</td>
                      <td className="num">{fmt.format(r.received)}</td>
                      <td className="num">{fmt.format(r.dispatched - r.received)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      ) : null}
    </>
  );
}
