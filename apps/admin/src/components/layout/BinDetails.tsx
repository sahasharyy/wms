'use client';

import { useEffect, useState } from 'react';
import { Notice, Spinner, fmt } from '@/components/ui';
import { humanError } from '@/lib/errors';
import type { Bin, StockLine } from '@/lib/layout-data';
import { supabase } from '@/lib/supabase';

interface MovementRow {
  id: string;
  from_bin_id: string | null;
  to_bin_id: string | null;
  qty_base: number;
  created_at_device: string;
  reason: string | null;
  products: { sku: string } | null;
}

const dt = new Intl.DateTimeFormat('uk-UA', { dateStyle: 'short', timeStyle: 'short' });

/** Вміст комірки й останні рухи через неї. */
export function BinDetails({ bin, stock, binCodes }: { bin: Bin; stock: StockLine[]; binCodes: Map<string, string> }) {
  const [moves, setMoves] = useState<MovementRow[]>();
  const [error, setError] = useState<string>();

  useEffect(() => {
    setMoves(undefined);
    supabase
      .from('movements')
      .select('id, from_bin_id, to_bin_id, qty_base, created_at_device, reason, products(sku)')
      .or(`from_bin_id.eq.${bin.id},to_bin_id.eq.${bin.id}`)
      .order('server_seq', { ascending: false })
      .limit(30)
      .then(({ data, error }) => (error ? setError(humanError(error)) : setMoves((data ?? []) as unknown as MovementRow[])));
  }, [bin.id]);

  const where = (id: string | null) => (id === null ? 'ззовні' : (binCodes.get(id) ?? 'інший склад'));

  return (
    <section className="panel stack">
      <h2 style={{ margin: 0 }}>
        Комірка {bin.code} {bin.is_active ? null : <span className="badge">вимкнена</span>}
      </h2>
      <span className="mono muted">B:{bin.label}</span>
      {stock.length === 0 ? (
        <span className="muted">Порожня</span>
      ) : (
        <table className="grid mini">
          <tbody>
            {stock.map((s) => (
              <tr key={s.product_id}>
                <td>{s.products.sku}</td>
                <td>{s.products.name}</td>
                <td className="num">
                  {fmt.format(s.qty)} {s.products.base_unit}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <div className="field-label">Останні рухи</div>
      {error ? <Notice kind="error">{error}</Notice> : null}
      {!moves ? (
        <Spinner />
      ) : moves.length === 0 ? (
        <span className="muted">Рухів не було</span>
      ) : (
        <table className="grid mini">
          <tbody>
            {moves.map((m) => {
              const incoming = m.to_bin_id === bin.id;
              return (
                <tr key={m.id}>
                  <td className="muted">{dt.format(new Date(m.created_at_device))}</td>
                  <td>{m.products?.sku}</td>
                  <td className="num" style={{ color: incoming ? 'var(--success)' : 'var(--danger)' }}>
                    {incoming ? '+' : '−'}
                    {fmt.format(m.qty_base)}
                  </td>
                  <td className="muted">{incoming ? `з ${where(m.from_bin_id)}` : `в ${m.to_bin_id === null ? 'списання' : where(m.to_bin_id)}`}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </section>
  );
}
