'use client';

import { Fragment, useMemo, useState } from 'react';
import { Button, Notice, fmt } from './ui';
import {
  DISCREPANCY_CAUSE_NAMES,
  DISCREPANCY_STATUS_NAMES,
  discrepancyDelta,
  loadMovementsAfter,
  resolveDiscrepancies,
  type BinMovement,
  type BinRef,
  type Discrepancy,
} from '@/lib/inventory';
import type { Product } from '@/lib/types';
import { humanError } from '@/lib/errors';

const date = new Intl.DateTimeFormat('uk-UA', { dateStyle: 'short', timeStyle: 'short' });

/**
 * Розбіжності з вибором і рішенням завідувача: затвердити (документ коригування),
 * відправити на повторний перерахунок або відхилити без змін обліку.
 */
export function DiscrepancyTable({
  rows,
  products,
  bins,
  canResolve,
  onChanged,
}: {
  rows: Discrepancy[];
  products: Map<string, Product>;
  bins: Map<string, BinRef>;
  canResolve: boolean;
  onChanged(): void;
}) {
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [done, setDone] = useState<string>();
  const [context, setContext] = useState<{ id: string; moves?: BinMovement[] } | null>(null);

  const active = useMemo(() => rows.filter((r) => r.status === 'open' || r.status === 'recount'), [rows]);
  const chosen = active.filter((r) => selected.has(r.id));
  const binCode = (id: string | null) => (id ? (bins.get(id)?.code ?? '?') : '—');

  const toggle = (id: string) =>
    setSelected((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  const decide = async (decision: 'approve' | 'recount' | 'reject') => {
    if (!chosen.length) return;
    setBusy(true);
    setError(undefined);
    setDone(undefined);
    try {
      const res = await resolveDiscrepancies(
        chosen.map((r) => r.id),
        decision,
        note,
      );
      setDone(
        decision === 'approve'
          ? `Затверджено: документ коригування ${res.number ?? ''}, рухів ${res.movements ?? 0}${res.lost_units ? `, наклейок не знайдено: ${res.lost_units}` : ''}`
          : decision === 'recount'
            ? `Відправлено на повторний перерахунок: ${chosen.length}`
            : `Відхилено: ${chosen.length}`,
      );
      setSelected(new Set());
      setNote('');
      onChanged();
    } catch (e) {
      setError(humanError(e));
    } finally {
      setBusy(false);
    }
  };

  const showContext = async (r: Discrepancy) => {
    if (context?.id === r.id) return setContext(null);
    setContext({ id: r.id });
    try {
      const moves = await loadMovementsAfter(r.product_id, r.bin_id, r.created_at);
      setContext({ id: r.id, moves });
    } catch (e) {
      setError(humanError(e));
      setContext(null);
    }
  };

  if (!rows.length) return <p className="muted">Розбіжностей немає.</p>;

  return (
    <div className="stack">
      {error ? <Notice kind="error">{error}</Notice> : null}
      {done ? <Notice kind="success">{done}</Notice> : null}
      <div className="table-wrap">
        <table className="grid">
          <thead>
            <tr>
              {canResolve ? <th aria-label="Вибір" /> : null}
              <th>Комірка</th>
              <th>Артикул</th>
              <th>Товар</th>
              <th className="num">Облік</th>
              <th className="num">Факт</th>
              <th className="num">Різниця</th>
              <th>Причина</th>
              <th>Стан</th>
              <th>Виявлено</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const p = products.get(r.product_id);
              const delta = discrepancyDelta(r);
              const isActive = r.status === 'open' || r.status === 'recount';
              return (
                <Fragment key={r.id}>
                  <tr className={isActive ? undefined : 'inactive'}>
                    {canResolve ? (
                      <td>
                        {isActive ? (
                          <input type="checkbox" checked={selected.has(r.id)} onChange={() => toggle(r.id)} aria-label={`Обрати ${binCode(r.bin_id)} ${p?.sku ?? ''}`} />
                        ) : null}
                      </td>
                    ) : null}
                    <td className="mono">{binCode(r.bin_id)}</td>
                    <td className="mono">{p?.sku ?? '?'}</td>
                    <td>{p?.name ?? ''}</td>
                    <td className="num">{fmt.format(r.expected)}</td>
                    <td className="num">{r.cause === 'negative_balance' ? '—' : fmt.format(r.actual ?? 0)}</td>
                    <td className="num">{delta > 0 ? `+${fmt.format(delta)}` : fmt.format(delta)}</td>
                    <td>{DISCREPANCY_CAUSE_NAMES[r.cause]}</td>
                    <td>
                      <span className={`badge badge-disc-${r.status}`}>{DISCREPANCY_STATUS_NAMES[r.status]}</span>
                    </td>
                    <td className="muted">{date.format(new Date(r.created_at))}</td>
                    <td>
                      <Button variant="ghost" onClick={() => void showContext(r)}>
                        {context?.id === r.id ? 'Сховати рухи' : 'Рухи після'}
                      </Button>
                    </td>
                  </tr>
                  {context?.id === r.id ? (
                    <tr>
                      <td colSpan={canResolve ? 11 : 10}>
                        {!context.moves ? (
                          <span className="muted">Завантаження…</span>
                        ) : context.moves.length === 0 ? (
                          <span className="muted">Після виявлення рухів цього товару через комірку не було.</span>
                        ) : (
                          <ul className="moves">
                            {context.moves.map((m) => (
                              <li key={m.id}>
                                {date.format(new Date(m.created_at_device))}: {m.to_bin_id === r.bin_id ? '+' : '−'}
                                {fmt.format(m.qty_base)} ({binCode(m.from_bin_id)} → {binCode(m.to_bin_id)}){m.reason ? ` · ${m.reason}` : ''}
                              </li>
                            ))}
                          </ul>
                        )}
                      </td>
                    </tr>
                  ) : null}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
      {canResolve && active.length > 0 ? (
        <div className="row">
          <Button variant="ghost" onClick={() => setSelected(new Set(chosen.length === active.length ? [] : active.map((r) => r.id)))}>
            {chosen.length === active.length ? 'Зняти вибір' : 'Обрати всі активні'}
          </Button>
          <label className="field">
            <span className="field-label">Примітка до коригування</span>
            <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="необов’язково" />
          </label>
          <Button variant="primary" disabled={busy || !chosen.length} onClick={() => void decide('approve')}>
            Затвердити ({chosen.length})
          </Button>
          <Button disabled={busy || !chosen.length} onClick={() => void decide('recount')}>
            На перерахунок
          </Button>
          <Button variant="danger" disabled={busy || !chosen.length} onClick={() => void decide('reject')}>
            Відхилити
          </Button>
        </div>
      ) : null}
    </div>
  );
}
