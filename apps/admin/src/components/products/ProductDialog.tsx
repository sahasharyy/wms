'use client';

import { useEffect, useState, type FormEvent } from 'react';
import { Button, Dialog, Field, Notice } from '@/components/ui';
import { humanError } from '@/lib/errors';
import { downloadLabelsPdf, loadPrintSettings } from '@/lib/labels-pdf';
import { createUnitLabels, unitLabelCounts, type UnitLabelCounts } from '@/lib/products';
import { supabase } from '@/lib/supabase';
import type { PackUnit, Product } from '@/lib/types';

/**
 * Картка товару: назва, одиниця, зовнішній код, упаковки. Мітка й коефіцієнт упаковки незмінні
 * (вони на надрукованих етикетках): інша кількість у коробці — нова упаковка, стара деактивується.
 */
export function ProductDialog({ product, onClose, onSaved }: { product: Product | null; onClose(): void; onSaved(): void }) {
  const [sku, setSku] = useState(product?.sku ?? '');
  const [name, setName] = useState(product?.name ?? '');
  const [unit, setUnit] = useState(product?.base_unit ?? 'шт');
  const [ext, setExt] = useState(product?.external_id ?? '');
  const [storage, setStorage] = useState<'piece' | 'box'>(product?.storage_type ?? 'piece');
  const [packs, setPacks] = useState<PackUnit[]>(product?.pack_units ?? []);
  const [newPack, setNewPack] = useState({ name: '', factor: '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  async function run<T>(fn: () => PromiseLike<{ data: T; error: unknown }>): Promise<T | undefined> {
    setBusy(true);
    setError(undefined);
    try {
      const { data, error } = await fn();
      if (error) throw error;
      return data;
    } catch (e) {
      setError(humanError(e));
      return undefined;
    } finally {
      setBusy(false);
    }
  }

  async function save(e: FormEvent) {
    e.preventDefault();
    const row = { sku: sku.trim(), name: name.trim(), base_unit: unit.trim() || 'шт', external_id: ext.trim() || null, storage_type: storage };
    const ok = product
      ? await run(() => supabase.from('products').update(row).eq('id', product.id).select('id'))
      : await run(() => supabase.from('products').insert(row).select('id'));
    if (ok) onSaved();
  }

  async function setActive(active: boolean) {
    if (!product) return;
    if (await run(() => supabase.from('products').update({ is_active: active }).eq('id', product.id).select('id'))) onSaved();
  }

  async function addPack() {
    if (!product) return;
    const factor = Number(newPack.factor);
    if (!newPack.name.trim() || !Number.isInteger(factor) || factor <= 0) {
      setError('Упаковка: потрібні назва і ціла кількість більше нуля');
      return;
    }
    const created = await run(() =>
      supabase
        .from('pack_units')
        .insert({ product_id: product.id, name: newPack.name.trim(), factor })
        .select('id, product_id, name, factor, label, is_active')
        .single<PackUnit>(),
    );
    if (created) {
      setPacks((p) => [...p, created]);
      setNewPack({ name: '', factor: '' });
    }
  }

  async function togglePack(u: PackUnit) {
    const updated = await run(() =>
      supabase.from('pack_units').update({ is_active: !u.is_active }).eq('id', u.id).select('id, product_id, name, factor, label, is_active').single<PackUnit>(),
    );
    if (updated) setPacks((p) => p.map((x) => (x.id === u.id ? updated : x)));
  }

  return (
    <Dialog open title={product ? `Товар ${product.sku}` : 'Новий товар'} onClose={onClose}>
      <form className="stack" onSubmit={save}>
        {error ? <Notice kind="error">{error}</Notice> : null}
        <Field label="Артикул (SKU)" hint={product ? 'Змінюється лише людиночитний текст; QR на етикетках лишається дійсним' : undefined}>
          <input required value={sku} onChange={(e) => setSku(e.target.value)} />
        </Field>
        <Field label="Назва">
          <input required value={name} onChange={(e) => setName(e.target.value)} />
        </Field>
        <div className="row">
          <Field label="Базова одиниця">
            <input value={unit} onChange={(e) => setUnit(e.target.value)} size={6} />
          </Field>
          <Field label="Зовнішній код (BAS)">
            <input value={ext} onChange={(e) => setExt(e.target.value)} />
          </Field>
        </div>
        <Field
          label="Тип зберігання"
          hint={storage === 'box' ? 'Наклейка на кожну коробку; кількість у коробці вводиться на телефоні при першому скануванні' : 'Наклейка на кожну штуку'}
        >
          <select value={storage} onChange={(e) => setStorage(e.target.value as 'piece' | 'box')}>
            <option value="piece">Поштучно</option>
            <option value="box">У коробці</option>
          </select>
        </Field>
        {product ? <UnitLabelsPrint product={{ ...product, storage_type: storage }} disabled={busy || storage !== product.storage_type} /> : null}
        {product ? (
          <div className="muted">
            Мітка QR: <span className="mono">P:{product.label}</span>
          </div>
        ) : null}

        {product ? (
          <fieldset className="stack" style={{ border: '1px solid var(--line)', borderRadius: 6 }}>
            <legend>Упаковки з однаковими етикетками</legend>
            {packs.length === 0 ? <span className="muted">Немає</span> : null}
            {packs.map((u) => (
              <div key={u.id} className="row" style={{ alignItems: 'center', justifyContent: 'space-between' }}>
                <span className={u.is_active ? undefined : 'muted'}>
                  {u.name} = {u.factor} {product.base_unit} <span className="mono muted">K:{u.label}</span>
                  {u.is_active ? null : ' (деактивована)'}
                </span>
                <Button type="button" variant="ghost" disabled={busy} onClick={() => togglePack(u)}>
                  {u.is_active ? 'Деактивувати' : 'Активувати'}
                </Button>
              </div>
            ))}
            <div className="row">
              <input placeholder="Назва, напр. Коробка" value={newPack.name} onChange={(e) => setNewPack((p) => ({ ...p, name: e.target.value }))} aria-label="Назва упаковки" />
              <input placeholder="Кількість" inputMode="numeric" size={8} value={newPack.factor} onChange={(e) => setNewPack((p) => ({ ...p, factor: e.target.value }))} aria-label="Кількість в упаковці" />
              <Button type="button" disabled={busy} onClick={addPack}>
                Додати
              </Button>
            </div>
            <span className="field-hint">Кількість в упаковці не редагується: інша кількість — нова упаковка з новою етикеткою.</span>
          </fieldset>
        ) : (
          <span className="field-hint">Упаковки додаються після збереження товару.</span>
        )}

        <div className="dialog-footer">
          {product ? (
            <Button type="button" variant={product.is_active ? 'danger' : 'default'} disabled={busy} onClick={() => setActive(!product.is_active)} style={{ marginRight: 'auto' }}>
              {product.is_active ? 'Деактивувати товар' : 'Активувати товар'}
            </Button>
          ) : null}
          <Button type="button" onClick={onClose}>
            Скасувати
          </Button>
          <Button variant="primary" type="submit" disabled={busy}>
            Зберегти
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

/**
 * Друк унікальних наклейок: кожна — своя мітка. На складі товар з'являється лише після того,
 * як наклейку відсканують на телефоні в режимі «Прийняття».
 */
function UnitLabelsPrint({ product, disabled }: { product: Product; disabled: boolean }) {
  const [count, setCount] = useState('10');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [stats, setStats] = useState<UnitLabelCounts>();
  useEffect(() => {
    unitLabelCounts(product.id).then(setStats, (e) => setError(humanError(e)));
  }, [product.id]);

  const print = async () => {
    const n = Number(count);
    if (!Number.isInteger(n) || n < 1 || n > 1000) return setError('Кількість наклейок — ціле число від 1 до 1000');
    setBusy(true);
    setError(undefined);
    try {
      const items = await createUnitLabels(product, n);
      const { sheet, offsetX, offsetY } = loadPrintSettings();
      await downloadLabelsPdf(items, { sheet, offsetX, offsetY, title: `Наклейки ${product.sku}` }, `наклейки-${product.sku}-${n}.pdf`);
      setStats(await unitLabelCounts(product.id));
    } catch (e) {
      setError(humanError(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <fieldset className="stack" style={{ border: '1px solid var(--line)', borderRadius: 6 }}>
      <legend>Наклейки {product.storage_type === 'box' ? 'на коробки' : 'на штуки'}</legend>
      {stats ? (
        <span className="muted">
          Надруковано й ще не прийнято: {stats.printed} · на складі: {stats.in_stock} · вивантажено: {stats.shipped}
          {stats.lost > 0 && <> · не знайдено на інвентаризації: {stats.lost}</>}
        </span>
      ) : null}
      <div className="row">
        <Field label="Скільки надрукувати">
          <input inputMode="numeric" size={6} value={count} onChange={(e) => setCount(e.target.value)} />
        </Field>
        <Button type="button" disabled={busy || disabled} onClick={() => void print()}>
          {busy ? 'Готую PDF…' : 'Надрукувати наклейки'}
        </Button>
      </div>
      {disabled && !busy ? <span className="field-hint">Спершу збережіть зміну типу зберігання.</span> : null}
      <span className="field-hint">Кожна наклейка унікальна. Товар з’явиться на складі, коли наклейку відсканують на телефоні («Прийняття»: наклейка, потім полиця).</span>
      {error ? <Notice kind="error">{error}</Notice> : null}
    </fieldset>
  );
}
