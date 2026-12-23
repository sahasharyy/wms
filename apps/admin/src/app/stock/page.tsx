'use client';

import { useEffect, useMemo, useState } from 'react';
import { productMatchesQuery, stockByProduct, type StockRow } from '@wms/core';
import { LiveStamp } from '@/components/LiveStamp';
import { Button, Field, Notice, PageHeader, Spinner, fmt } from '@/components/ui';
import { humanError } from '@/lib/errors';
import { ZONE_TYPE_NAMES, type ZoneType } from '@/lib/layout-data';
import { useLive, useOnLiveChange } from '@/lib/live';
import { XLSX_TYPE, downloadBytes, loadProducts } from '@/lib/products';
import { loadStock, loadStockPlaces, type StockPlace } from '@/lib/reports';
import { useSession } from '@/lib/session';
import type { Product } from '@/lib/types';
import { buildXlsx, type XlsxCell } from '@/lib/xlsx';

type View = 'products' | 'places';
const ALL = '';
const byText = (a: string, b: string) => a.localeCompare(b, 'uk', { numeric: true });

/** Що і де лежить: усі склади разом або один, за товарами чи за місцями. */
export default function StockPage() {
  const { warehouses } = useSession();
  const [warehouseId, setWarehouseId] = useState(ALL);
  const [zone, setZone] = useState<ZoneType | ''>('');
  const [view, setView] = useState<View>('products');
  const [filter, setFilter] = useState('');
  const [products, setProducts] = useState<Map<string, Product>>();
  const [places, setPlaces] = useState<Map<string, StockPlace>>();
  const [rows, setRows] = useState<StockRow[]>();
  const [error, setError] = useState<string>();

  // «Огляд» веде сюди з кодом складу в адресі.
  useEffect(() => {
    const code = new URLSearchParams(window.location.search).get('w');
    const asked = warehouses.find((w) => w.code === code);
    if (asked) setWarehouseId(asked.id);
  }, [warehouses]);

  const load = () => {
    // Місця перечитуємо разом із залишками: товар міг лягти на щойно додану поличку.
    Promise.all([Promise.all(warehouses.map((w) => loadStock(w.id))), loadStockPlaces(), loadProducts()]).then(
      ([stock, binsById, catalog]) => {
        setRows(stock.flat());
        setPlaces(binsById);
        setProducts(new Map(catalog.map((p) => [p.id, p])));
        setError(undefined);
      },
      (e) => setError(humanError(e)),
    );
  };
  useEffect(load, [warehouses]);
  const live = useLive(warehouses.map((w) => w.id));
  useOnLiveChange(live, load);

  const codeOf = useMemo(() => new Map(warehouses.map((w) => [w.id, w.code])), [warehouses]);
  const sku = (id: string) => products?.get(id)?.sku ?? '?';
  const name = (id: string) => products?.get(id)?.name ?? '';
  const unit = (id: string) => products?.get(id)?.base_unit || 'шт';
  const warehouseOf = (binId: string) => codeOf.get(places?.get(binId)?.warehouse_id ?? '') ?? '?';
  const placeText = (binId: string) => `${warehouseId === ALL && warehouses.length > 1 ? `${warehouseOf(binId)} · ` : ''}${places?.get(binId)?.code ?? '?'}`;
  const zoneText = (binId: string) => {
    const type = places?.get(binId)?.zone_type;
    return type ? ZONE_TYPE_NAMES[type] : '';
  };

  const inWarehouse = useMemo(() => (rows ?? []).filter((r) => warehouseId === ALL || places?.get(r.bin_id)?.warehouse_id === warehouseId), [rows, places, warehouseId]);
  const shown = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return inWarehouse
      .filter((r) => !zone || places?.get(r.bin_id)?.zone_type === zone)
      .filter((r) => {
        if (!q) return true;
        const p = products?.get(r.product_id);
        return (!!p && productMatchesQuery(p, q)) || !!places?.get(r.bin_id)?.code.toLowerCase().includes(q);
      });
  }, [inWarehouse, places, products, zone, filter]);
  const byProduct = useMemo(() => stockByProduct(shown).sort((a, b) => byText(sku(a.product_id), sku(b.product_id))), [shown, products]);
  const byPlace = useMemo(
    () => [...shown].sort((a, b) => byText(warehouseOf(a.bin_id), warehouseOf(b.bin_id)) || byText(places?.get(a.bin_id)?.code ?? '', places?.get(b.bin_id)?.code ?? '') || byText(sku(a.product_id), sku(b.product_id))),
    [shown, places, products],
  );

  const exportXlsx = () => {
    const table: XlsxCell[][] = [['Склад', 'Місце', 'Зона', 'Артикул', 'Назва', 'Од.', 'Залишок', 'Резерв', 'Доступно']];
    for (const r of byPlace) {
      table.push([warehouseOf(r.bin_id), places?.get(r.bin_id)?.code ?? '?', zoneText(r.bin_id), sku(r.product_id), name(r.product_id), unit(r.product_id), r.qty, r.reserved, r.qty - r.reserved]);
    }
    const day = new Date().toISOString().slice(0, 10);
    downloadBytes(buildXlsx(table, { sheetName: 'Залишки', widths: [8, 14, 16, 20, 60, 8, 10, 10, 10] }), `залишки-${codeOf.get(warehouseId) ?? 'усі-склади'}-${day}.xlsx`, XLSX_TYPE);
  };

  if (!warehouses.length) return <Notice kind="warning">Немає доступних складів.</Notice>;
  const loading = !error && (!rows || !places || !products);
  return (
    <>
      <PageHeader title="Залишки">
        <LiveStamp live={live} />
        <Button onClick={exportXlsx} disabled={!rows || !places || !products || !shown.length}>
          Вивантажити в Excel
        </Button>
      </PageHeader>
      <div className="row" style={{ marginBottom: 12 }}>
        <Field label="Склад">
          <select aria-label="Склад" value={warehouseId} onChange={(e) => setWarehouseId(e.target.value)}>
            <option value={ALL}>Усі склади</option>
            {warehouses.map((w) => (
              <option key={w.id} value={w.id}>
                {w.code} · {w.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Показати">
          <select aria-label="Показати" value={view} onChange={(e) => setView(e.target.value as View)}>
            <option value="products">За товарами</option>
            <option value="places">За місцями</option>
          </select>
        </Field>
        <Field label="Зона">
          <select aria-label="Зона" value={zone} onChange={(e) => setZone(e.target.value as ZoneType | '')}>
            <option value="">Усі зони</option>
            {(Object.keys(ZONE_TYPE_NAMES) as ZoneType[]).map((z) => (
              <option key={z} value={z}>
                {ZONE_TYPE_NAMES[z]}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Артикул, назва або місце">
          <input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="усе" />
        </Field>
      </div>
      {error ? <Notice kind="error">{error}</Notice> : null}
      {loading ? (
        <Spinner />
      ) : !rows || !places || !products ? null : !shown.length ? (
        <Notice>{inWarehouse.length ? 'За цими умовами нічого не знайдено.' : warehouseId === ALL ? 'На складах за обліком поки нічого немає.' : `На складі ${codeOf.get(warehouseId)} за обліком поки нічого немає.`}</Notice>
      ) : (
        <>
          <p className="muted">
            Товарів: {fmt.format(byProduct.length)}, одиниць: {fmt.format(shown.reduce((s, r) => s + r.qty, 0))}, місць: {fmt.format(new Set(shown.map((r) => r.bin_id)).size)}
          </p>
          <div className="table-wrap">
            {view === 'products' ? (
              <table className="grid">
                <thead>
                  <tr>
                    <th>Артикул</th>
                    <th>Назва</th>
                    <th className="num">Залишок</th>
                    <th className="num">Резерв</th>
                    <th className="num">Доступно</th>
                    <th>Де лежить</th>
                  </tr>
                </thead>
                <tbody>
                  {byProduct.map((p) => (
                    <tr key={p.product_id}>
                      <td className="mono">{sku(p.product_id)}</td>
                      <td>{name(p.product_id)}</td>
                      <td className="num">{fmt.format(p.qty)}</td>
                      <td className="num">{p.reserved ? fmt.format(p.reserved) : ''}</td>
                      <td className="num">{fmt.format(p.available)}</td>
                      <td>
                        {p.bins.map((b) => (
                          <div key={b.bin_id}>
                            <span className="mono">{placeText(b.bin_id)}</span>: {fmt.format(b.qty)}
                            {places.get(b.bin_id)?.zone_type !== 'storage' ? <span className="muted"> ({zoneText(b.bin_id).toLowerCase()})</span> : null}
                          </div>
                        ))}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <table className="grid">
                <thead>
                  <tr>
                    <th>Місце</th>
                    <th>Зона</th>
                    <th>Артикул</th>
                    <th>Назва</th>
                    <th className="num">Залишок</th>
                    <th className="num">Резерв</th>
                  </tr>
                </thead>
                <tbody>
                  {byPlace.map((r) => (
                    <tr key={`${r.bin_id}:${r.product_id}`}>
                      <td className="mono">{placeText(r.bin_id)}</td>
                      <td className="muted">{zoneText(r.bin_id)}</td>
                      <td className="mono">{sku(r.product_id)}</td>
                      <td>{name(r.product_id)}</td>
                      <td className="num">{fmt.format(r.qty)}</td>
                      <td className="num">{r.reserved ? fmt.format(r.reserved) : ''}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </>
      )}
    </>
  );
}
