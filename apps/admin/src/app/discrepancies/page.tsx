'use client';

import { useCallback, useEffect, useState } from 'react';
import { Notice, PageHeader, Spinner } from '@/components/ui';
import { DiscrepancyTable } from '@/components/DiscrepancyTable';
import { WarehouseSelect, useWarehouseChoice } from '@/components/WarehouseSelect';
import { loadBinRefs, loadDiscrepancies, type BinRef, type Discrepancy } from '@/lib/inventory';
import { loadProducts } from '@/lib/products';
import type { Product } from '@/lib/types';
import { LiveStamp } from '@/components/LiveStamp';
import { useLive, useOnLiveChange } from '@/lib/live';
import { humanError } from '@/lib/errors';
import { useSession } from '@/lib/session';

/** Черга розбіжностей складу: від’ємні залишки й результати інвентаризацій. */
export default function DiscrepanciesPage() {
  const { warehouses, access } = useSession();
  const [warehouseId, setWarehouseId] = useWarehouseChoice();
  const [onlyActive, setOnlyActive] = useState(true);
  const [rows, setRows] = useState<Discrepancy[]>();
  const [products, setProducts] = useState<Map<string, Product>>(new Map());
  const [bins, setBins] = useState<Map<string, BinRef>>(new Map());
  const [error, setError] = useState<string>();

  useEffect(() => {
    loadProducts().then((ps) => setProducts(new Map(ps.map((p) => [p.id, p]))), (e) => setError(humanError(e)));
  }, []);
  const reload = useCallback(() => {
    if (!warehouseId) return;
    setError(undefined);
    loadDiscrepancies(warehouseId, { active: onlyActive }).then(setRows, (e) => setError(humanError(e)));
  }, [warehouseId, onlyActive]);
  useEffect(() => {
    if (!warehouseId) return;
    setRows(undefined);
    loadBinRefs(warehouseId).then(setBins, (e) => setError(humanError(e)));
    reload();
  }, [warehouseId, reload]);

  const live = useLive([warehouseId]);
  useOnLiveChange(live, reload);

  if (!warehouses.length) return <Notice kind="warning">Немає доступних складів.</Notice>;
  return (
    <>
      <PageHeader title="Розбіжності">
        <LiveStamp live={live} />
        <WarehouseSelect value={warehouseId} onChange={setWarehouseId} />
        <select value={onlyActive ? 'active' : 'all'} onChange={(e) => setOnlyActive(e.target.value === 'active')} aria-label="Стан розбіжностей">
          <option value="active">Невирішені</option>
          <option value="all">Усі</option>
        </select>
      </PageHeader>
      <p className="muted">
        Затвердження створює документ коригування: облік комірки стає таким, як перераховано (від’ємний залишок — нулем). «На перерахунок» повертає комірку в
        завдання комірника.
      </p>
      {error ? <Notice kind="error">{error}</Notice> : null}
      {!rows ? (
        <Spinner />
      ) : (
        <DiscrepancyTable rows={rows} products={products} bins={bins} canResolve={access.canManageWarehouse(warehouseId)} onChanged={reload} />
      )}
    </>
  );
}
