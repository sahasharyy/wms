'use client';

import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { defaultLabelCounts, expandLabelCounts, lineStatus, type LabelCount } from '@wms/core';
import { SHEETS, type LabelItem, type SheetId } from '@wms/labels';
import { Button, Field, Notice, PageHeader, Spinner, fmt } from '@/components/ui';
import {
  DOCUMENT_STATUS_NAMES,
  LINE_STATUS_NAMES,
  loadDocument,
  saveDocument,
  setDocumentStatus,
  type DocumentLine,
  type DocumentRow,
  type ProgressRow,
} from '@/lib/documents';
import { humanError } from '@/lib/errors';
import { downloadLabelsPdf, loadPrintSettings, savePrintSettings, type PrintSettings } from '@/lib/labels-pdf';
import { loadProducts } from '@/lib/products';
import { useSession } from '@/lib/session';
import type { Product } from '@/lib/types';

export default function DocumentPage() {
  // useSearchParams у статичному експорті потребує межі Suspense.
  return (
    <Suspense fallback={<Spinner />}>
      <DocumentEditor />
    </Suspense>
  );
}

/** Рядок позиції в редакторі: кількість як текст, щоб порожнє поле означало «всліпу». */
interface EditLine {
  product_id: string;
  qty: string;
}

const toEdit = (l: DocumentLine): EditLine => ({ product_id: l.product_id, qty: l.qty_expected === null ? '' : String(l.qty_expected) });
const parseQty = (s: string): number | null | 'bad' => {
  const t = s.trim();
  if (t === '') return null;
  return /^\d{1,8}$/.test(t) ? Number(t) : 'bad';
};

function DocumentEditor() {
  const params = useSearchParams();
  const router = useRouter();
  const id = params.get('id');
  const newWarehouse = params.get('new');
  const { warehouses, access } = useSession();

  const [products, setProducts] = useState<Product[]>();
  const [doc, setDoc] = useState<DocumentRow | null>(null);
  const [progress, setProgress] = useState<ProgressRow[]>([]);
  const [lines, setLines] = useState<EditLine[]>([]);
  const [form, setForm] = useState({ number: '', note: '', external_ref: '' });
  const [dirty, setDirty] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [saved, setSaved] = useState<string>();

  const load = useCallback(async () => {
    setError(undefined);
    try {
      const [prods, loaded] = await Promise.all([loadProducts(), id ? loadDocument(id) : Promise.resolve(null)]);
      setProducts(prods);
      if (loaded) {
        setDoc(loaded.doc);
        setProgress(loaded.progress);
        setLines(loaded.lines.map(toEdit));
        setForm({ number: loaded.doc.number, note: loaded.doc.note, external_ref: loaded.doc.external_ref ?? '' });
      } else {
        setDoc(null);
        setProgress([]);
        setLines([]);
        setForm({ number: '', note: '', external_ref: '' });
      }
      setDirty(false);
    } catch (e) {
      setError(humanError(e));
    } finally {
      setLoading(false);
    }
  }, [id]);
  useEffect(() => {
    setLoading(true);
    load();
  }, [load]);

  const warehouseId = doc?.warehouse_id ?? newWarehouse ?? '';
  const warehouse = warehouses.find((w) => w.id === warehouseId);
  const open = !doc || doc.status === 'open' || doc.status === 'draft';
  const canEdit = !!warehouse && access.canManageWarehouse(warehouse.id) && open;
  const productById = useMemo(() => new Map((products ?? []).map((p) => [p.id, p])), [products]);

  if (loading) return <Spinner />;
  if (!warehouse) return <Notice kind="error">{error ?? 'Склад документа недоступний.'}</Notice>;

  const edit = (fn: (l: EditLine[]) => EditLine[]) => {
    setLines(fn);
    setDirty(true);
    setSaved(undefined);
  };
  const badQty = lines.some((l) => parseQty(l.qty) === 'bad');

  async function save(e?: FormEvent) {
    e?.preventDefault();
    if (badQty) return setError('Кількість — ціле число без знаків; порожньо — приймання всліпу');
    setBusy(true);
    setError(undefined);
    try {
      const res = await saveDocument({
        ...(doc ? { id: doc.id } : { warehouse_id: warehouseId }),
        number: form.number,
        note: form.note,
        external_ref: form.external_ref,
        lines: lines.map((l) => ({ product_id: l.product_id, qty_expected: parseQty(l.qty) as number | null })),
      });
      setSaved(doc ? 'Збережено' : `Створено ${res.number}`);
      if (!doc) router.replace(`/documents/doc/?id=${res.id}`);
      else await load();
    } catch (err) {
      setError(humanError(err));
    } finally {
      setBusy(false);
    }
  }

  async function close(status: 'done' | 'cancelled') {
    const question =
      status === 'done'
        ? `Завершити ${doc!.number}? Після цього позиції не змінюються; рухи, відскановані офлайн до завершення, усе одно потраплять у журнал.`
        : `Скасувати ${doc!.number}? Документ лишиться в історії, але змінити його вже не можна.`;
    if (!window.confirm(question)) return;
    setBusy(true);
    setError(undefined);
    try {
      await setDocumentStatus(doc!.id, status);
      await load();
    } catch (err) {
      setError(humanError(err));
    } finally {
      setBusy(false);
    }
  }

  const doneBy = new Map(progress.map((p) => [p.product_id, p.qty_done]));
  const planned = new Set(lines.map((l) => l.product_id));
  const unplanned = progress.filter((p) => !planned.has(p.product_id) && p.qty_done !== 0);
  const title = doc ? `Приймання ${doc.number}` : 'Нове приймання';

  return (
    <>
      <PageHeader title={title}>
        {doc ? <span className={`badge badge-doc-${doc.status}`}>{DOCUMENT_STATUS_NAMES[doc.status]}</span> : null}
        <Link className="btn btn-ghost" href="/documents/">
          До списку
        </Link>
        {doc && canEdit ? (
          <>
            <Button disabled={busy || dirty} title={dirty ? 'Спершу збережіть зміни' : undefined} onClick={() => close('done')}>
              Завершити
            </Button>
            <Button variant="danger" disabled={busy || dirty} onClick={() => close('cancelled')}>
              Скасувати документ
            </Button>
          </>
        ) : null}
      </PageHeader>
      {error ? <Notice kind="error">{error}</Notice> : null}
      {saved ? <Notice kind="success">{saved}</Notice> : null}
      {!open ? <Notice>Документ закрито: позиції й реквізити не змінюються. Етикетки можна друкувати й далі.</Notice> : null}
      {open && !canEdit ? <Notice kind="warning">Змінювати документи цього складу може власник або завідувач складу.</Notice> : null}

      <form onSubmit={save}>
        <section className="panel">
          <div className="row">
            <Field label="Склад">
              <input value={`${warehouse.code} · ${warehouse.name}`} disabled />
            </Field>
            <Field label="Номер" hint={doc ? undefined : 'Порожньо — видасть база'}>
              <input value={form.number} placeholder="автоматично" disabled={!canEdit} onChange={(e) => (setForm({ ...form, number: e.target.value }), setDirty(true))} maxLength={60} />
            </Field>
            <Field label="Накладна постачальника">
              <input value={form.external_ref} disabled={!canEdit} onChange={(e) => (setForm({ ...form, external_ref: e.target.value }), setDirty(true))} maxLength={120} />
            </Field>
            <Field label="Примітка">
              <input value={form.note} disabled={!canEdit} onChange={(e) => (setForm({ ...form, note: e.target.value }), setDirty(true))} style={{ minWidth: 260 }} maxLength={500} />
            </Field>
          </div>
        </section>

        <section className="panel stack">
          <h2>Позиції</h2>
          {lines.length === 0 && unplanned.length === 0 ? (
            <p className="muted">Позицій ще немає. Додайте товари з довідника; кількість можна лишити порожньою — тоді комірник прийматиме всліпу.</p>
          ) : (
            <div className="table-wrap">
              <table className="grid">
                <thead>
                  <tr>
                    <th>Артикул</th>
                    <th>Назва</th>
                    <th className="num">Очікується</th>
                    <th className="num">Прийнято</th>
                    <th>Стан</th>
                    {canEdit ? <th /> : null}
                  </tr>
                </thead>
                <tbody>
                  {lines.map((l, i) => {
                    const p = productById.get(l.product_id);
                    const qty = parseQty(l.qty);
                    const done = doneBy.get(l.product_id) ?? 0;
                    const st = lineStatus(true, qty === 'bad' ? null : qty, done);
                    return (
                      <tr key={l.product_id}>
                        <td className="mono">{p?.sku ?? '?'}</td>
                        <td>{p?.name ?? 'товар недоступний'}</td>
                        <td className="num">
                          {canEdit ? (
                            <input
                              value={l.qty}
                              inputMode="numeric"
                              placeholder="всліпу"
                              aria-label={`Очікується: ${p?.sku ?? ''}`}
                              aria-invalid={qty === 'bad'}
                              onChange={(e) => edit((ls) => ls.map((x, j) => (j === i ? { ...x, qty: e.target.value } : x)))}
                              style={{ width: 110, textAlign: 'right' }}
                            />
                          ) : qty === null || qty === 'bad' ? (
                            <span className="muted">всліпу</span>
                          ) : (
                            fmt.format(qty)
                          )}
                          {p && qty !== 'bad' && qty !== null ? <span className="muted"> {p.base_unit}</span> : null}
                        </td>
                        <td className="num">{fmt.format(done)}</td>
                        <td>
                          <span className={`badge badge-line-${st}`}>{LINE_STATUS_NAMES[st]}</span>
                        </td>
                        {canEdit ? (
                          <td>
                            <Button type="button" variant="ghost" onClick={() => edit((ls) => ls.filter((_, j) => j !== i))} aria-label={`Прибрати ${p?.sku ?? ''}`}>
                              Прибрати
                            </Button>
                          </td>
                        ) : null}
                      </tr>
                    );
                  })}
                  {unplanned.map((u) => {
                    const p = productById.get(u.product_id);
                    return (
                      <tr key={`u-${u.product_id}`}>
                        <td className="mono">{p?.sku ?? '?'}</td>
                        <td>{p?.name ?? ''}</td>
                        <td className="num muted">—</td>
                        <td className="num">{fmt.format(u.qty_done)}</td>
                        <td>
                          <span className="badge badge-line-unplanned">{LINE_STATUS_NAMES.unplanned}</span>
                        </td>
                        {canEdit ? <td /> : null}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
          {canEdit && products ? <AddLine products={products} taken={planned} onAdd={(pid, qty) => edit((ls) => [...ls, { product_id: pid, qty }])} /> : null}
          {canEdit ? (
            <div className="row">
              <Button type="submit" variant="primary" disabled={busy || (!dirty && !!doc) || badQty}>
                {busy ? 'Зберігаю…' : doc ? 'Зберегти' : 'Створити документ'}
              </Button>
              {dirty ? <span className="muted">Є незбережені зміни</span> : null}
            </div>
          ) : null}
        </section>
      </form>

      {products && lines.length ? (
        <DocumentLabels
          key={doc?.id ?? 'new'}
          lines={lines}
          products={productById}
          title={doc ? `Приймання ${doc.number}` : 'Приймання'}
          fileName={`етикетки-${warehouse.code}-${doc?.number ?? 'нове'}`}
        />
      ) : null}
    </>
  );
}

function AddLine({ products, taken, onAdd }: { products: Product[]; taken: Set<string>; onAdd(productId: string, qty: string): void }) {
  const [text, setText] = useState('');
  const [qty, setQty] = useState('');
  const [hint, setHint] = useState<string>();
  const options = useMemo(() => products.filter((p) => p.is_active && !taken.has(p.id)), [products, taken]);

  function add() {
    const sku = text.split(' · ')[0]!.trim().toLowerCase();
    const p = options.find((o) => o.sku.toLowerCase() === sku);
    if (!p) {
      setHint(products.some((o) => o.sku.toLowerCase() === sku && taken.has(o.id)) ? 'Цей товар уже в документі' : 'Виберіть товар зі списку (артикул)');
      return;
    }
    onAdd(p.id, qty.trim());
    setText('');
    setQty('');
    setHint(undefined);
  }

  return (
    <div className="row">
      <Field label="Додати товар" hint={hint ?? 'Почніть вводити артикул або назву'}>
        <input
          list="document-products"
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              add();
            }
          }}
          style={{ minWidth: 320 }}
          aria-label="Товар для документа"
        />
        <datalist id="document-products">
          {options.map((p) => (
            <option key={p.id} value={`${p.sku} · ${p.name}`} />
          ))}
        </datalist>
      </Field>
      <Field label="Кількість">
        <input value={qty} onChange={(e) => setQty(e.target.value)} inputMode="numeric" placeholder="всліпу" style={{ width: 110 }} aria-label="Кількість нової позиції" />
      </Field>
      <Button type="button" onClick={add}>
        Додати
      </Button>
    </div>
  );
}

const countKey = (productId: string, packId: string | null) => `${productId}|${packId ?? ''}`;

/**
 * Етикетки на товар документа: пропозиція з defaultLabelCounts (коробки й залишок поштучно),
 * кожну кількість можна змінити. Мітки ті самі, що в довіднику: повторний друк дає ту саму етикетку.
 */
function DocumentLabels(props: { lines: EditLine[]; products: Map<string, Product>; title: string; fileName: string }) {
  // Ручні правки поверх пропозиції; скидаються, коли змінюються товари чи кількості документа.
  const [overrides, setOverrides] = useState<Map<string, number>>(new Map());
  const [settings, setSettings] = useState<PrintSettings>({ sheet: 'a4-3x8', offsetX: 0, offsetY: 0 });
  const [skip, setSkip] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  useEffect(() => setSettings(loadPrintSettings()), []);
  const signature = props.lines.map((l) => `${l.product_id}:${l.qty}`).join(',');
  useEffect(() => setOverrides(new Map()), [signature]);
  const defaults = useMemo(() => {
    const m = new Map<string, number>();
    for (const l of props.lines) {
      const p = props.products.get(l.product_id);
      if (!p) continue;
      const q = parseQty(l.qty);
      for (const c of defaultLabelCounts({ product_id: p.id, qty_expected: q === 'bad' ? null : q }, p)) m.set(countKey(c.product_id, c.pack_unit_id), c.count);
    }
    return m;
  }, [props.lines, props.products]);
  const countOf = (key: string) => overrides.get(key) ?? defaults.get(key) ?? 0;

  const rows = props.lines.flatMap((l) => {
    const p = props.products.get(l.product_id);
    if (!p) return [];
    return [
      { product: p, packId: null as string | null, what: 'Товар (одиниця)' },
      ...p.pack_units.filter((u) => u.is_active).map((u) => ({ product: p, packId: u.id as string | null, what: `${u.name} · ${fmt.format(u.factor)} ${p.base_unit}` })),
    ];
  });

  const entries: LabelCount[] = rows.map((r) => ({ product_id: r.product.id, pack_unit_id: r.packId, count: countOf(countKey(r.product.id, r.packId)) }));
  const items = expandLabelCounts<LabelItem>(entries, (c) => {
    const p = props.products.get(c.product_id);
    if (!p) return undefined;
    if (!c.pack_unit_id) return { kind: 'product', label: p.label, sku: p.sku, name: p.name };
    const u = p.pack_units.find((x) => x.id === c.pack_unit_id);
    return u ? { kind: 'pack', label: u.label, sku: p.sku, name: p.name, packName: u.name, factor: u.factor, baseUnit: p.base_unit } : undefined;
  });
  const perPage = SHEETS[settings.sheet].cols * SHEETS[settings.sheet].rows;
  const pages = Math.ceil((items.length + skip) / perPage);

  async function print() {
    setBusy(true);
    setError(undefined);
    try {
      savePrintSettings(settings);
      await downloadLabelsPdf(items, { sheet: settings.sheet, skip, offsetX: settings.offsetX, offsetY: settings.offsetY, title: props.title }, `${props.fileName}.pdf`);
    } catch (e) {
      setError(humanError(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="panel stack">
      <h2>Етикетки на товар</h2>
      <p className="muted">
        Пропозиція: етикетка упаковки на кожну цілу коробку і етикетка товару на кожну одиницю поза коробками; для приймання всліпу — одна. Мітки ті самі, що в
        довіднику, тож повторний друк дає ту саму етикетку.
      </p>
      {error ? <Notice kind="error">{error}</Notice> : null}
      <div className="table-wrap">
        <table className="grid">
          <thead>
            <tr>
              <th>Артикул</th>
              <th>Етикетка</th>
              <th className="num">Кількість</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const key = countKey(r.product.id, r.packId);
              return (
                <tr key={key}>
                  <td className="mono">{r.product.sku}</td>
                  <td>{r.what}</td>
                  <td className="num">
                    <input
                      type="number"
                      min={0}
                      max={1000}
                      value={countOf(key)}
                      onChange={(e) => setOverrides((m) => new Map(m).set(key, Math.max(0, Math.min(1000, Math.floor(Number(e.target.value) || 0)))))}
                      style={{ width: 90, textAlign: 'right' }}
                      aria-label={`Етикеток: ${r.product.sku} ${r.what}`}
                    />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <div className="row">
        <Field label="Формат самоклейок">
          <select value={settings.sheet} onChange={(e) => setSettings((s) => ({ ...s, sheet: e.target.value as SheetId }))}>
            {Object.values(SHEETS).map((s) => (
              <option key={s.id} value={s.id}>
                {s.title}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Пропустити на першому аркуші">
          <input type="number" min={0} max={perPage - 1} value={skip} onChange={(e) => setSkip(Math.max(0, Math.min(perPage - 1, Math.floor(Number(e.target.value) || 0))))} style={{ width: 90 }} />
        </Field>
        <Button variant="primary" disabled={busy || items.length === 0} onClick={print}>
          {busy ? 'Готую PDF…' : 'Етикетки PDF'}
        </Button>
        <span className="muted" aria-live="polite">
          {fmt.format(items.length)} етикеток, аркушів: {pages}
        </span>
      </div>
      <p className="muted">Зсув для калібрування принтера — спільний зі сторінкою «Етикетки». Друкувати в масштабі 100 %.</p>
    </section>
  );
}
