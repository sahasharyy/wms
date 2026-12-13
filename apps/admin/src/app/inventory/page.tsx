'use client';

import { useCallback, useEffect, useState } from 'react';
import { Button, Dialog, Field, Notice, PageHeader, Spinner, fmt } from '@/components/ui';
import { DiscrepancyTable } from '@/components/DiscrepancyTable';
import { WarehouseSelect, useWarehouseChoice } from '@/components/WarehouseSelect';
import { DOCUMENT_STATUS_NAMES, setDocumentStatus } from '@/lib/documents';
import { createInventory, loadBinRefs, loadDiscrepancies, loadInventories, type BinRef, type Discrepancy, type InventoryDoc } from '@/lib/inventory';
import { loadProducts } from '@/lib/products';
import { supabase } from '@/lib/supabase';
import type { Product } from '@/lib/types';
import { LiveStamp } from '@/components/LiveStamp';
import { useLive, useOnLiveChange } from '@/lib/live';
import { humanError } from '@/lib/errors';
import { useSession } from '@/lib/session';

const date = new Intl.DateTimeFormat('uk-UA', { dateStyle: 'short', timeStyle: 'short' });

type Ref = { id: string; code: string; name?: string };
type ScopeKind = 'all' | 'zone' | 'rack' | 'products';

/** Інвентаризація: завдання за обсягом, поступ перерахунку і розбіжності завдання. */
export default function InventoryPage() {
  const { warehouses, access } = useSession();
  const [warehouseId, setWarehouseId] = useWarehouseChoice();
  const [docs, setDocs] = useState<InventoryDoc[]>();
  const [zones, setZones] = useState<Ref[]>([]);
  const [racks, setRacks] = useState<Ref[]>([]);
  const [bins, setBins] = useState<Map<string, BinRef>>(new Map());
  const [products, setProducts] = useState<Map<string, Product>>(new Map());
  const [current, setCurrent] = useState<string | null>(null);
  const [disc, setDisc] = useState<Discrepancy[]>();
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string>();
  const canManage = warehouseId ? access.canManageWarehouse(warehouseId) : false;

  useEffect(() => {
    loadProducts().then((ps) => setProducts(new Map(ps.map((p) => [p.id, p]))), (e) => setError(humanError(e)));
  }, []);
  const reloadDocs = useCallback(() => {
    if (!warehouseId) return;
    loadInventories(warehouseId).then(setDocs, (e) => setError(humanError(e)));
  }, [warehouseId]);
  useEffect(() => {
    if (!warehouseId) return;
    setDocs(undefined);
    setCurrent(null);
    setError(undefined);
    reloadDocs();
    loadBinRefs(warehouseId).then(setBins, (e) => setError(humanError(e)));
    Promise.all([
      supabase.from('zones').select('id, code, name').eq('warehouse_id', warehouseId).is('deleted_at', null).order('code'),
      supabase.from('racks').select('id, code').eq('warehouse_id', warehouseId).is('deleted_at', null).order('code'),
    ]).then(([z, r]) => {
      if (z.error || r.error) return setError(humanError(z.error ?? r.error));
      setZones((z.data ?? []) as Ref[]);
      setRacks((r.data ?? []) as Ref[]);
    });
  }, [warehouseId, reloadDocs]);
  const reloadDisc = useCallback(() => {
    if (!current || !warehouseId) return setDisc(undefined);
    loadDiscrepancies(warehouseId, { documentId: current }).then(setDisc, (e) => setError(humanError(e)));
    reloadDocs();
  }, [current, warehouseId, reloadDocs]);
  useEffect(() => {
    setDisc(undefined);
    reloadDisc();
  }, [reloadDisc]);

  const live = useLive([warehouseId]);
  useOnLiveChange(live, () => (current ? reloadDisc() : reloadDocs()));

  const scopeText = (d: InventoryDoc) => {
    if (d.scope_rack_id) return `Стелаж ${racks.find((r) => r.id === d.scope_rack_id)?.code ?? '?'}`;
    if (d.scope_zone_id) {
      const z = zones.find((x) => x.id === d.scope_zone_id);
      return `Зона ${z ? `${z.code} · ${z.name ?? ''}` : '?'}`;
    }
    if (d.products.length) return `Артикули: ${d.products.map((p) => products.get(p)?.sku ?? '?').join(', ')}`;
    return 'Увесь склад';
  };
  const doc = docs?.find((d) => d.id === current) ?? null;

  const finish = async (d: InventoryDoc) => {
    try {
      await setDocumentStatus(d.id, 'done');
      reloadDocs();
    } catch (e) {
      setError(humanError(e));
    }
  };

  if (!warehouses.length) return <Notice kind="warning">Немає доступних складів.</Notice>;
  return (
    <>
      <PageHeader title="Інвентаризація">
        <LiveStamp live={live} />
        <WarehouseSelect value={warehouseId} onChange={setWarehouseId} />
        {canManage ? (
          <Button variant="primary" onClick={() => setCreating(true)}>
            Нова інвентаризація
          </Button>
        ) : null}
      </PageHeader>
      {error ? <Notice kind="error">{error}</Notice> : null}
      {!docs ? (
        <Spinner />
      ) : docs.length === 0 ? (
        <Notice>
          Завдань інвентаризації ще немає.{canManage ? ' Створіть перше: увесь склад, зона, стелаж або список артикулів. Комірники побачать його на телефоні.' : ''}
        </Notice>
      ) : (
        <div className="table-wrap">
          <table className="grid">
            <thead>
              <tr>
                <th>Номер</th>
                <th>Створено</th>
                <th>Стан</th>
                <th>Обсяг</th>
                <th className="num">Перераховано комірок</th>
                <th>Примітка</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {docs.map((d) => (
                <tr key={d.id} className={d.status === 'cancelled' ? 'inactive' : undefined}>
                  <td>
                    <button type="button" className="link" onClick={() => setCurrent(d.id === current ? null : d.id)} aria-expanded={d.id === current}>
                      {d.number}
                    </button>
                  </td>
                  <td className="muted">{date.format(new Date(d.created_at))}</td>
                  <td>
                    <span className={`badge badge-doc-${d.status}`}>{DOCUMENT_STATUS_NAMES[d.status]}</span>
                  </td>
                  <td>{scopeText(d)}</td>
                  <td className="num">{fmt.format(d.countedBins)}</td>
                  <td className="muted">{d.note}</td>
                  <td>
                    {canManage && d.status === 'open' ? (
                      <Button variant="ghost" onClick={() => void finish(d)}>
                        Завершити
                      </Button>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {doc ? (
        <section className="panel stack" style={{ marginTop: 16 }}>
          <h2>Розбіжності · {doc.number}</h2>
          <p className="muted">
            Рахується лише останній перерахунок комірки. Облік порівнюється зі станом на момент перерахунку, тож рухи після нього розбіжностей не створюють.
          </p>
          {!disc ? (
            <Spinner />
          ) : (
            <DiscrepancyTable rows={disc} products={products} bins={bins} canResolve={canManage} onChanged={reloadDisc} />
          )}
        </section>
      ) : null}
      <CreateDialog
        open={creating}
        warehouseId={warehouseId}
        zones={zones}
        racks={racks}
        products={products}
        onClose={() => setCreating(false)}
        onCreated={(id) => {
          setCreating(false);
          reloadDocs();
          setCurrent(id);
        }}
      />
    </>
  );
}

function CreateDialog({
  open,
  warehouseId,
  zones,
  racks,
  products,
  onClose,
  onCreated,
}: {
  open: boolean;
  warehouseId: string;
  zones: Ref[];
  racks: Ref[];
  products: Map<string, Product>;
  onClose(): void;
  onCreated(id: string): void;
}) {
  const [kind, setKind] = useState<ScopeKind>('all');
  const [zone, setZone] = useState('');
  const [rack, setRack] = useState('');
  const [skus, setSkus] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  useEffect(() => {
    if (!open) return;
    setKind('all');
    setZone(zones[0]?.id ?? '');
    setRack(racks[0]?.id ?? '');
    setSkus('');
    setNote('');
    setError(undefined);
  }, [open, zones, racks]);

  const submit = async () => {
    setError(undefined);
    let productIds: string[] = [];
    if (kind === 'products') {
      const bySku = new Map([...products.values()].map((p) => [p.sku.toLowerCase(), p.id]));
      const wanted = skus
        .split(/[\s,;]+/)
        .map((x) => x.trim())
        .filter(Boolean);
      const unknown = wanted.filter((s) => !bySku.has(s.toLowerCase()));
      if (!wanted.length) return setError('Вкажіть хоча б один артикул');
      if (unknown.length) return setError(`Невідомі артикули: ${unknown.join(', ')}`);
      productIds = wanted.map((s) => bySku.get(s.toLowerCase())!);
    }
    setBusy(true);
    try {
      const res = await createInventory({
        warehouse_id: warehouseId,
        scope_zone_id: kind === 'zone' ? zone : null,
        scope_rack_id: kind === 'rack' ? rack : null,
        product_ids: productIds,
        note,
      });
      onCreated(res.id);
    } catch (e) {
      setError(humanError(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} title="Нова інвентаризація" onClose={onClose}>
      <div className="stack">
        <Field label="Що перераховувати">
          <select value={kind} onChange={(e) => setKind(e.target.value as ScopeKind)}>
            <option value="all">Увесь склад</option>
            <option value="zone">Зону</option>
            <option value="rack">Стелаж</option>
            <option value="products">Список артикулів</option>
          </select>
        </Field>
        {kind === 'zone' ? (
          <Field label="Зона">
            <select value={zone} onChange={(e) => setZone(e.target.value)}>
              {zones.map((z) => (
                <option key={z.id} value={z.id}>
                  {z.code} · {z.name}
                </option>
              ))}
            </select>
          </Field>
        ) : null}
        {kind === 'rack' ? (
          <Field label="Стелаж">
            <select value={rack} onChange={(e) => setRack(e.target.value)}>
              {racks.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.code}
                </option>
              ))}
            </select>
          </Field>
        ) : null}
        {kind === 'products' ? (
          <Field label="Артикули" hint="Через кому або з нового рядка. Комірник перерахує комірки, де ці товари лежать за обліком.">
            <textarea value={skus} onChange={(e) => setSkus(e.target.value)} rows={4} />
          </Field>
        ) : null}
        <Field label="Примітка">
          <input value={note} onChange={(e) => setNote(e.target.value)} />
        </Field>
        {error ? <Notice kind="error">{error}</Notice> : null}
        <div className="row">
          <Button variant="primary" disabled={busy || (kind === 'zone' && !zone) || (kind === 'rack' && !rack)} onClick={() => void submit()}>
            Створити
          </Button>
          <Button onClick={onClose}>Скасувати</Button>
        </div>
      </div>
    </Dialog>
  );
}
