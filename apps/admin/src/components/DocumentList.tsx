'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { Notice, PageHeader, Spinner, fmt } from './ui';
import { DOCUMENT_STATUS_NAMES, loadDocuments, type DocumentStatus, type DocumentSummary } from '@/lib/documents';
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
};

/** Документи складу одного типу: відкриті й закриті, поступ за журналом рухів. */
export function DocumentList({ type }: { type: 'receipt' | 'shipment' }) {
  const t = TEXT[type];
  const docBase = type === 'shipment' ? '/shipments/doc/' : '/documents/doc/';
  const { warehouses, access } = useSession();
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

  const warehouse = warehouses.find((w) => w.id === warehouseId);
  if (!warehouses.length) return <Notice kind="warning">Немає доступних складів.</Notice>;
  const canCreate = warehouse ? (type === 'shipment' ? access.canCreateShipment(warehouse.id) : access.canManageWarehouse(warehouse.id)) : false;
  const shown = (docs ?? []).filter((d) => (status === 'all' ? true : status === 'active' ? d.status === 'open' || d.status === 'draft' : d.status === status));

  return (
    <>
      <PageHeader title={t.title}>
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
                <th>Створено</th>
                <th>Стан</th>
                <th className="num">Позицій</th>
                <th className="num">{t.done}</th>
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
                  <td className="muted">{date.format(new Date(d.created_at))}</td>
                  <td>
                    <span className={`badge badge-doc-${d.status}`}>{DOCUMENT_STATUS_NAMES[d.status]}</span>
                  </td>
                  <td className="num">{fmt.format(d.lines)}</td>
                  <td className="num">
                    {fmt.format(d.done)} / {d.expected ? fmt.format(d.expected) : '—'}
                  </td>
                  <td>{d.external_ref ?? ''}</td>
                  <td className="muted">{d.note}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
