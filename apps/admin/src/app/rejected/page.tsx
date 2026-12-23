'use client';

import { useEffect, useMemo, useState } from 'react';
import { Notice, PageHeader, Spinner, fmt } from '@/components/ui';
import { loadBinRefs, loadProfiles, loadRejected, type BinRef, type RejectedRecord } from '@/lib/inventory';
import { loadProducts } from '@/lib/products';
import type { Product } from '@/lib/types';
import { humanError } from '@/lib/errors';

const date = new Intl.DateTimeFormat('uk-UA', { dateStyle: 'short', timeStyle: 'short' });
const KIND_NAMES: Record<string, string> = { movement: 'Рух', bin_count: 'Перерахунок комірки' };

/** Операції з телефонів, які сервер не прийняв: що, хто, чому. Облік вони не змінили. */
export default function RejectedPage() {
  const [rows, setRows] = useState<RejectedRecord[]>();
  const [products, setProducts] = useState<Map<string, Product>>(new Map());
  const [bins, setBins] = useState<Map<string, BinRef>>(new Map());
  const [people, setPeople] = useState<Map<string, string>>(new Map());
  const [error, setError] = useState<string>();

  useEffect(() => {
    const fail = (e: unknown) => setError(humanError(e));
    loadRejected().then(setRows, fail);
    loadProducts().then((ps) => setProducts(new Map(ps.map((p) => [p.id, p]))), fail);
    loadBinRefs().then(setBins, fail);
    loadProfiles().then(setPeople, fail);
  }, []);

  const describe = useMemo(
    () => (r: RejectedRecord) => {
      const p = r.payload as { product_id?: string; from_bin_id?: string | null; to_bin_id?: string | null; qty_base?: number; bin_id?: string; lines?: unknown[] };
      const bin = (id?: string | null) => (id ? (bins.get(id)?.code ?? '?') : '—');
      if (r.kind === 'bin_count') return `Комірка ${bin(p.bin_id)}, позицій ${Array.isArray(p.lines) ? p.lines.length : 0}`;
      const product = p.product_id ? products.get(p.product_id) : undefined;
      return `${product?.sku ?? '?'} · ${fmt.format(p.qty_base ?? 0)}: ${bin(p.from_bin_id)} → ${bin(p.to_bin_id)}`;
    },
    [bins, products],
  );

  return (
    <>
      <PageHeader title="Відхилені операції" />
      <p className="muted">
        Сервер не прийняв ці записи, тож облік вони не змінили. Комірник бачить їх у черзі телефона; якщо операція справжня, її треба повторити правильно або
        вирішити через розбіжності.
      </p>
      {error ? <Notice kind="error">{error}</Notice> : null}
      {!rows ? (
        <Spinner />
      ) : rows.length === 0 ? (
        <Notice>Відхилених операцій немає.</Notice>
      ) : (
        <div className="table-wrap">
          <table className="grid">
            <thead>
              <tr>
                <th>Отримано</th>
                <th>Хто</th>
                <th>Тип</th>
                <th>Що</th>
                <th>Причина</th>
                <th className="num">Спроб</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id}>
                  <td className="muted">{date.format(new Date(r.received_at_server))}</td>
                  <td>{people.get(r.pushed_by) || r.pushed_by.slice(0, 8)}</td>
                  <td>{KIND_NAMES[r.kind] ?? r.kind}</td>
                  <td className="mono">{describe(r)}</td>
                  <td>{r.error}</td>
                  <td className="num">{fmt.format(r.attempts)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
