'use client';

import { useEffect, useMemo, useRef, useState, type ClipboardEvent, type KeyboardEvent } from 'react';
import { MAX_BATCH_QTY, addToBatch, findBySku, parseBatchQty, parseBatchText, type BatchRow } from '@wms/core';
import type { LabelItem } from '@wms/labels';
import { Button, Notice, Spinner, fmt } from '@/components/ui';
import { humanError } from '@/lib/errors';
import { downloadLabelsPdf, type PrintSettings } from '@/lib/labels-pdf';
import { createUnitLabels, loadProducts } from '@/lib/products';
import type { Product } from '@/lib/types';

const UNIT_KIND = { piece: 'наклейки на штуки', box: 'наклейки на коробки' } as const;

/**
 * Друк за списком артикулів: артикул → Enter → кількість → Enter, і так підряд для будь-якої кількості товарів;
 * потім один PDF. Список можна й вставити з Excel (артикул і кількість у сусідніх колонках).
 */
export function SkuBatchPrint({ settings, skip, outline }: { settings: PrintSettings; skip: number; outline: boolean }) {
  const [products, setProducts] = useState<Product[]>();
  const [rows, setRows] = useState<BatchRow[]>([]);
  const [code, setCode] = useState('');
  const [found, setFound] = useState<Product>();
  const [qty, setQty] = useState('1');
  const [units, setUnits] = useState(true);
  const [error, setError] = useState<string>();
  const [info, setInfo] = useState<string>();
  const [busy, setBusy] = useState(false);
  const codeRef = useRef<HTMLInputElement>(null);
  const qtyRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    loadProducts().then(
      (all) => setProducts(all.filter((p) => p.is_active)),
      (e) => setError(humanError(e)),
    );
  }, []);
  const byId = useMemo(() => new Map((products ?? []).map((p) => [p.id, p])), [products]);

  const unique = (p: Product) => units && p.storage_type !== null;
  const total = rows.reduce((s, r) => s + r.qty, 0);

  function lookup() {
    setError(undefined);
    setInfo(undefined);
    const text = code.trim();
    if (!text || !products) return;
    const p = findBySku(products, text);
    if (!p) {
      setFound(undefined);
      setError(`Артикул «${text}» не знайдено серед активних товарів`);
      codeRef.current?.select();
      return;
    }
    setFound(p);
    setQty('1');
    // Фокус переходить у кількість після рендеру поля.
    setTimeout(() => qtyRef.current?.select(), 0);
  }

  function add() {
    if (!found) return;
    const n = parseBatchQty(qty);
    if (n === null) {
      setError(`Кількість — ціле число від 1 до ${MAX_BATCH_QTY}`);
      qtyRef.current?.select();
      return;
    }
    setError(undefined);
    setRows((r) => addToBatch(r, found.id, n));
    setFound(undefined);
    setCode('');
    codeRef.current?.focus();
  }

  function onCodeKey(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'Enter') {
      e.preventDefault();
      lookup();
    }
  }
  function onQtyKey(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'Enter') {
      e.preventDefault();
      add();
    } else if (e.key === 'Escape') {
      setFound(undefined);
      codeRef.current?.select();
    }
  }

  /** Вставка кількох рядків (з Excel) — одразу в список; одиночний артикул вставляється як звичайний текст. */
  function onPaste(e: ClipboardEvent<HTMLInputElement>) {
    const text = e.clipboardData.getData('text');
    if (!products || !/\n/.test(text.trim())) return;
    e.preventDefault();
    let next = rows;
    const missing: string[] = [];
    const badQty: string[] = [];
    let noQty = 0;
    for (const line of parseBatchText(text)) {
      // «SKU 2» без кількості теж може бути артикулом: спершу шукаємо весь рядок.
      const whole = line.qty !== null ? findBySku(products, `${line.code} ${line.qty}`) : undefined;
      const p = whole ?? findBySku(products, line.code);
      if (!p) {
        missing.push(line.code);
        continue;
      }
      if (line.badQty) {
        badQty.push(`${line.code}: ${line.badQty}`);
        continue;
      }
      const n = whole ? 1 : (line.qty ?? 1);
      if (whole || line.qty === null) noQty++;
      next = addToBatch(next, p.id, n);
    }
    setRows(next);
    setFound(undefined);
    setCode('');
    const notes = [
      missing.length ? `не знайдено: ${missing.join(', ')}` : '',
      badQty.length ? `некоректна кількість: ${badQty.join(', ')}` : '',
      noQty ? `без кількості (додано по 1): ${noQty}` : '',
    ].filter(Boolean);
    if (missing.length || badQty.length) setError(`Вставлено не все — ${notes.join('; ')}`);
    else setInfo(notes.length ? `Список вставлено; ${notes.join('; ')}` : 'Список вставлено');
  }

  const setRowQty = (productId: string, text: string) => {
    const n = parseBatchQty(text);
    if (n !== null) setRows((r) => r.map((x) => (x.productId === productId ? { ...x, qty: n } : x)));
  };
  const remove = (productId: string) => setRows((r) => r.filter((x) => x.productId !== productId));

  async function print() {
    setBusy(true);
    setError(undefined);
    setInfo(undefined);
    try {
      const items: LabelItem[] = [];
      let created = 0;
      for (const r of rows) {
        const p = byId.get(r.productId);
        if (!p) continue;
        if (unique(p)) {
          items.push(...(await createUnitLabels(p, r.qty)));
          created += r.qty;
        } else {
          for (let i = 0; i < r.qty; i++) items.push({ kind: 'product', label: p.label, sku: p.sku, name: p.name });
        }
      }
      await downloadLabelsPdf(
        items,
        { sheet: settings.sheet, skip, outline, offsetX: settings.offsetX, offsetY: settings.offsetY, title: 'Етикетки за артикулами' },
        `етикетки-артикули-${rows.length}-${settings.sheet}.pdf`,
      );
      setInfo(
        `PDF готовий: ${fmt.format(items.length)} етикеток.` +
          (created ? ` Створено ${fmt.format(created)} унікальних наклейок — повторний друк створить нові, тож для передруку зніміть позначку або очистьте список.` : ''),
      );
    } catch (e) {
      setError(humanError(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="panel stack" aria-label="Друк за артикулами">
      <h2>Друк за артикулами</h2>
      <p className="muted" style={{ margin: 0 }}>
        Введіть артикул і натисніть Enter, потім кількість і Enter — і так для кожного товару. Список з Excel (артикул і кількість) можна вставити в поле
        артикулу.
      </p>
      {error ? <Notice kind="error">{error}</Notice> : null}
      {info ? <Notice kind="success">{info}</Notice> : null}
      {!products ? (
        <Spinner label="Завантажую товари…" />
      ) : (
        <div className="row" style={{ alignItems: 'flex-end', flexWrap: 'wrap' }}>
          <label className="field">
            <span className="field-label">Артикул</span>
            <input
              ref={codeRef}
              aria-label="Артикул"
              value={code}
              autoComplete="off"
              onChange={(e) => {
                setCode(e.target.value);
                setFound(undefined);
              }}
              onKeyDown={onCodeKey}
              onPaste={onPaste}
              style={{ width: 220 }}
            />
          </label>
          {found ? (
            <>
              <label className="field">
                <span className="field-label">Кількість</span>
                <input ref={qtyRef} aria-label="Кількість" inputMode="numeric" value={qty} onChange={(e) => setQty(e.target.value)} onKeyDown={onQtyKey} style={{ width: 100 }} />
              </label>
              <Button onClick={add}>Додати</Button>
              <span className="muted" style={{ alignSelf: 'center' }}>
                <span className="mono">{found.sku}</span> · {found.name}
              </span>
            </>
          ) : (
            <Button onClick={lookup} disabled={!code.trim()}>
              Знайти
            </Button>
          )}
        </div>
      )}
      <label>
        <input type="checkbox" checked={units} onChange={(e) => setUnits(e.target.checked)} /> Унікальні наклейки для товарів із вибраним типом зберігання{' '}
        <span className="muted">(інакше — етикетка товару)</span>
      </label>
      {rows.length ? (
        <div className="table-wrap" style={{ maxHeight: 420 }}>
          <table className="grid" aria-label="Список до друку">
            <thead>
              <tr>
                <th>Артикул</th>
                <th>Назва</th>
                <th>Що друкується</th>
                <th className="num">Кількість</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const p = byId.get(r.productId);
                if (!p) return null;
                return (
                  <tr key={r.productId}>
                    <td className="mono">{p.sku}</td>
                    <td>{p.name}</td>
                    <td>{unique(p) ? UNIT_KIND[p.storage_type!] : 'етикетка товару'}</td>
                    <td className="num">
                      <input
                        aria-label={`Кількість ${p.sku}`}
                        type="number"
                        min={1}
                        max={MAX_BATCH_QTY}
                        defaultValue={r.qty}
                        key={r.qty}
                        onBlur={(e) => setRowQty(r.productId, e.target.value)}
                        style={{ width: 80 }}
                      />
                    </td>
                    <td>
                      <Button variant="ghost" aria-label={`Прибрати ${p.sku}`} onClick={() => remove(r.productId)}>
                        Прибрати
                      </Button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : null}
      <div className="row" style={{ alignItems: 'center' }}>
        <Button variant="primary" disabled={busy || rows.length === 0} onClick={print}>
          {busy ? 'Готую PDF…' : 'PDF за списком'}
        </Button>
        <Button variant="ghost" disabled={busy || rows.length === 0} onClick={() => setRows([])}>
          Очистити список
        </Button>
        <span className="muted">
          товарів: {fmt.format(rows.length)}, етикеток: {fmt.format(total)}
        </span>
      </div>
    </section>
  );
}
