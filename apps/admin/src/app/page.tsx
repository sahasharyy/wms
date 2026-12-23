'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { Notice, PageHeader, Spinner, fmt } from '@/components/ui';
import { LiveStamp } from '@/components/LiveStamp';
import { useLive, useOnLiveChange } from '@/lib/live';
import { humanError } from '@/lib/errors';
import { useSession } from '@/lib/session';
import { supabase } from '@/lib/supabase';

interface WarehouseStats {
  bins: number;
  racks: number;
  stockLines: number;
  openDiscrepancies: number;
}

async function count(query: PromiseLike<{ count: number | null; error: unknown }>): Promise<number> {
  const { count, error } = await query;
  if (error) throw error;
  return count ?? 0;
}

export default function OverviewPage() {
  const { warehouses } = useSession();
  const [stats, setStats] = useState<Record<string, WarehouseStats>>();
  const [products, setProducts] = useState<number>();
  const [rejected, setRejected] = useState<number>();
  const [error, setError] = useState<string>();
  const live = useLive(warehouses.map((w) => w.id));

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const head = { count: 'exact' as const, head: true };
      const entries = await Promise.all(
        warehouses.map(async (w) => {
          const [bins, racks, stockLines, openDiscrepancies] = await Promise.all([
            count(supabase.from('bins').select('id', head).eq('warehouse_id', w.id).eq('is_active', true)),
            count(supabase.from('racks').select('id', head).eq('warehouse_id', w.id).is('deleted_at', null)),
            count(supabase.from('stock_balances').select('product_id', head).eq('warehouse_id', w.id).neq('qty', 0)),
            count(supabase.from('discrepancies').select('id', head).eq('warehouse_id', w.id).in('status', ['open', 'recount'])),
          ]);
          return [w.id, { bins, racks, stockLines, openDiscrepancies }] as const;
        }),
      );
      const [p, r] = await Promise.all([
        count(supabase.from('products').select('id', head).eq('is_active', true)),
        count(supabase.from('rejected_records').select('id', head)),
      ]);
      if (cancelled) return;
      setStats(Object.fromEntries(entries));
      setProducts(p);
      setRejected(r);
    })().catch((e) => !cancelled && setError(humanError(e)));
    return () => {
      cancelled = true;
    };
  }, [warehouses, live.version]);

  return (
    <>
      <PageHeader title="Огляд">
        <LiveStamp live={live} />
      </PageHeader>
      {error ? <Notice kind="error">{error}</Notice> : null}
      {rejected ? (
        <Notice kind="warning">
          Відхилених сервером операцій з телефонів: {fmt.format(rejected)}. Їх видно в черзі на телефонах; розбір у адмінці — наступний етап.
        </Notice>
      ) : null}
      <div className="cards">
        <section className="panel">
          <div className="muted">Активних товарів</div>
          <div className="stat">{products === undefined ? '…' : fmt.format(products)}</div>
          <Link href="/products/">До довідника</Link>
        </section>
        {warehouses.map((w) => {
          const st = stats?.[w.id];
          return (
            <section className="panel" key={w.id}>
              <h2>
                {w.code} · {w.name}
              </h2>
              {!st ? (
                <Spinner />
              ) : (
                <dl className="stack" style={{ margin: 0 }}>
                  <div>Стелажів: {fmt.format(st.racks)}, комірок: {fmt.format(st.bins)}</div>
                  <div>
                    <Link href={`/stock/?w=${encodeURIComponent(w.code)}`}>Позицій із залишком: {fmt.format(st.stockLines)}</Link>
                  </div>
                  <div className={st.openDiscrepancies ? '' : 'muted'}>Відкритих розбіжностей: {fmt.format(st.openDiscrepancies)}</div>
                </dl>
              )}
            </section>
          );
        })}
      </div>
    </>
  );
}
