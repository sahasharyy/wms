'use client';

import Link from 'next/link';
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { SheetId } from '@wms/labels';
import { productMatchesQuery } from '@wms/core';
import { ProductDialog } from '@/components/products/ProductDialog';
import { Button, Notice, PageHeader, Spinner, fmt } from '@/components/ui';
import { humanError } from '@/lib/errors';
import { downloadLabelsPdf } from '@/lib/labels-pdf';
import { useSession } from '@/lib/session';
import { XLSX_TYPE, downloadBytes, loadProducts, productLabelItems } from '@/lib/products';
import { buildXlsx, catalogRows } from '@/lib/xlsx';
import type { Product } from '@/lib/types';

export default function ProductsPage() {
  const { access } = useSession();
  const [products, setProducts] = useState<Product[]>();
  const [error, setError] = useState<string>();
  const [query, setQuery] = useState('');
  const [showInactive, setShowInactive] = useState(false);
  const [editing, setEditing] = useState<Product | 'new' | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [sheet, setSheet] = useState<SheetId>('a4-4x10');
  const [printing, setPrinting] = useState(false);

  const reload = useCallback(() => {
    loadProducts().then(setProducts, (e) => setError(humanError(e)));
  }, []);
  useEffect(reload, [reload]);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (products ?? []).filter(
      (p) => (showInactive || p.is_active) && (!q || productMatchesQuery(p, q) || p.label === q.toUpperCase()),
    );
  }, [products, query, showInactive]);

  const toggle = (id: string) =>
    setSelected((s) => {
      const next = new Set(s);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const allVisibleSelected = visible.length > 0 && visible.every((p) => selected.has(p.id));

  async function print() {
    const chosen = (products ?? []).filter((p) => selected.has(p.id) && p.is_active);
    setPrinting(true);
    setError(undefined);
    try {
      await downloadLabelsPdf(productLabelItems(chosen), { sheet, title: 'Етикетки товарів' }, `товари-${sheet}.pdf`);
    } catch (e) {
      setError(humanError(e));
    } finally {
      setPrinting(false);
    }
  }

  function exportXlsx() {
    const rows = catalogRows(
      (products ?? [])
        .filter((p) => p.is_active)
        .map((p) => ({ ...p, packs: p.pack_units.filter((u) => u.is_active) })),
    );
    downloadBytes(buildXlsx(rows, { sheetName: 'Товари', widths: [16, 48, 10, 16, 14, 12, 14, 12] }), `товари-${new Date().toISOString().slice(0, 10)}.xlsx`, XLSX_TYPE);
  }

  return (
    <>
      <PageHeader title="Товари">
        <Button onClick={exportXlsx} disabled={!products}>
          Експорт в Excel
        </Button>
        {access.canEditCatalog ? (
          <>
            <Link className="btn" href="/products/import/">
              Імпорт з Excel
            </Link>
            <Button variant="primary" onClick={() => setEditing('new')}>
              Новий товар
            </Button>
          </>
        ) : null}
      </PageHeader>
      {error ? <Notice kind="error">{error}</Notice> : null}

      <div className="panel row">
        <input
          type="search"
          placeholder="Пошук за артикулом, назвою або міткою"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          style={{ flex: '1 1 280px' }}
          aria-label="Пошук товарів"
        />
        <label className="row" style={{ alignItems: 'center', gap: '0.35rem' }}>
          <input type="checkbox" checked={showInactive} onChange={(e) => setShowInactive(e.target.checked)} /> деактивовані
        </label>
        <span className="muted">
          {selected.size ? `Вибрано ${fmt.format(selected.size)}` : `${fmt.format(visible.length)} з ${fmt.format(products?.length ?? 0)}`}
        </span>
        {selected.size ? (
          <>
            <select value={sheet} onChange={(e) => setSheet(e.target.value as SheetId)} aria-label="Формат аркуша">
              <option value="a4-3x8">A4 3×8 (70×37)</option>
              <option value="a4-4x10">A4 4×10 (52,5×29,7)</option>
              <option value="a4-5x13">A4 5×13 (38,1×21,2)</option>
            </select>
            <Button onClick={print} disabled={printing}>
              {printing ? 'Готую PDF…' : 'Етикетки PDF'}
            </Button>
            <Button variant="ghost" onClick={() => setSelected(new Set())}>
              Зняти вибір
            </Button>
          </>
        ) : null}
      </div>

      {!products ? (
        <Spinner />
      ) : (
        <div className="table-wrap">
          <table className="grid">
            <thead>
              <tr>
                <th style={{ width: 32 }}>
                  <input
                    type="checkbox"
                    aria-label="Вибрати всі показані"
                    checked={allVisibleSelected}
                    onChange={() =>
                      setSelected((s) => {
                        const next = new Set(s);
                        for (const p of visible) {
                          if (allVisibleSelected) next.delete(p.id);
                          else next.add(p.id);
                        }
                        return next;
                      })
                    }
                  />
                </th>
                <th>Артикул</th>
                <th>Назва</th>
                <th>Од.</th>
                <th>Зберігання</th>
                <th>Упаковки</th>
                <th>Мітка</th>
                <th>Зовнішній код</th>
              </tr>
            </thead>
            <tbody>
              {visible.slice(0, 500).map((p) => (
                <tr key={p.id} className={p.is_active ? undefined : 'inactive'}>
                  <td>
                    <input type="checkbox" aria-label={`Вибрати ${p.sku}`} checked={selected.has(p.id)} onChange={() => toggle(p.id)} />
                  </td>
                  <td>
                    {access.canEditCatalog ? (
                      <a href="#" onClick={(e) => (e.preventDefault(), setEditing(p))}>
                        {p.sku}
                      </a>
                    ) : (
                      p.sku
                    )}
                    {p.is_active ? null : <span className="badge"> деактивований</span>}
                    {p.old_skus.length ? <div className="muted">раніше: {p.old_skus.join(', ')}</div> : null}
                  </td>
                  <td>{p.name}</td>
                  <td>{p.base_unit}</td>
                  <td>{p.storage_type === 'box' ? 'у коробці' : p.storage_type === 'piece' ? 'поштучно' : <span className="muted">не вибрано</span>}</td>
                  <td>
                    {p.pack_units
                      .filter((u) => u.is_active)
                      .map((u) => `${u.name} ${u.factor}`)
                      .join(', ') || <span className="muted">—</span>}
                  </td>
                  <td className="mono">{p.label}</td>
                  <td>{p.external_id ?? <span className="muted">—</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {visible.length > 500 ? <p className="muted">Показано перші 500; уточніть пошук.</p> : null}
        </div>
      )}

      {editing ? (
        <ProductDialog
          product={editing === 'new' ? null : editing}
          onClose={() => {
            setEditing(null);
            reload();
          }}
          onSaved={() => {
            setEditing(null);
            reload();
          }}
        />
      ) : null}
    </>
  );
}
