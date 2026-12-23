'use client';

import { useEffect, useMemo, useState } from 'react';
import { SHEETS, labelItems, type LabelData, type LabelItem, type SheetId } from '@wms/labels';
import { Button, Field, Notice, PageHeader, Spinner, fmt } from '@/components/ui';
import { humanError } from '@/lib/errors';
import { downloadLabelsPdf, loadPrintSettings, savePrintSettings, type PrintSettings } from '@/lib/labels-pdf';
import { SkuBatchPrint } from '@/components/labels/SkuBatchPrint';
import { ZoneChecks, printableZones, type ZoneOption } from '@/components/ZoneChecks';
import type { ZoneType } from '@/lib/layout-data';
import { useSession } from '@/lib/session';
import { fetchAll, supabase } from '@/lib/supabase';

type BinRow = LabelData['bins'][number];

async function loadWarehouseLabels(warehouseId: string): Promise<Pick<LabelData, 'bins' | 'racks'>> {
  const [bins, racks] = await Promise.all([
    fetchAll<any>((from, to) =>
      supabase.from('bins').select('code, label, is_active, level, position, zones(code, type), racks(code)').eq('warehouse_id', warehouseId).order('code').range(from, to),
    ),
    fetchAll<{ code: string; label: string }>((from, to) =>
      supabase.from('racks').select('code, label').eq('warehouse_id', warehouseId).is('deleted_at', null).order('code').range(from, to),
    ),
  ]);
  return {
    bins: bins.map((b): BinRow => ({ code: b.code, label: b.label, is_active: b.is_active, zone_code: b.zones.code, zone_type: b.zones.type, rack_code: b.racks?.code ?? null, level: b.level, position: b.position })),
    racks,
  };
}

async function loadCatalogLabels(): Promise<Pick<LabelData, 'products' | 'packs'>> {
  const [products, packs] = await Promise.all([
    fetchAll<LabelData['products'][number]>((from, to) => supabase.from('products').select('sku, name, label, is_active').eq('is_active', true).order('sku').range(from, to)),
    fetchAll<any>((from, to) =>
      supabase.from('pack_units').select('name, factor, label, is_active, products!inner(sku, name, base_unit, is_active)').eq('is_active', true).eq('products.is_active', true).range(from, to),
    ),
  ]);
  return {
    products,
    packs: packs.map((u) => ({ sku: u.products.sku, product_name: u.products.name, base_unit: u.products.base_unit, name: u.name, factor: u.factor, label: u.label, is_active: u.is_active })),
  };
}

/** Зона з тим, що в ній друкувати: стелажі й кількість комірок поза стелажами (місця на підлозі, службова комірка). */
interface ZoneGroup extends ZoneOption {
  racks: string[];
  loose: number;
}

function groupByZone(bins: BinRow[]): ZoneGroup[] {
  const groups = new Map<string, ZoneGroup>();
  for (const b of bins) {
    if (!b.is_active) continue;
    let g = groups.get(b.zone_code);
    if (!g) groups.set(b.zone_code, (g = { key: b.zone_code, code: b.zone_code, type: b.zone_type as ZoneType, count: 0, racks: [], loose: 0 }));
    g.count++;
    if (b.rack_code === null) g.loose++;
    else if (!g.racks.includes(b.rack_code)) g.racks.push(b.rack_code);
  }
  return printableZones([...groups.values()]);
}

export default function LabelsPage() {
  const { warehouses } = useSession();
  const [warehouseId, setWarehouseId] = useState(warehouses[0]?.id ?? '');
  const [data, setData] = useState<Pick<LabelData, 'bins' | 'racks'>>();
  const [catalog, setCatalog] = useState<Pick<LabelData, 'products' | 'packs'>>();
  const [error, setError] = useState<string>();
  /** Зони, з яких друкуються комірки поза стелажами. */
  const [looseZones, setLooseZones] = useState<Set<string>>(new Set());
  const [racksChosen, setRacksChosen] = useState<Set<string>>(new Set());
  const [rackLabels, setRackLabels] = useState(false);
  const [withCatalog, setWithCatalog] = useState(false);
  const [settings, setSettings] = useState<PrintSettings>({ sheet: 'a4-3x8', offsetX: 0, offsetY: 0 });
  const [skip, setSkip] = useState(0);
  const [outline, setOutline] = useState(false);
  const [busy, setBusy] = useState(false);

  const [settingsLoaded, setSettingsLoaded] = useState(false);
  useEffect(() => {
    setSettings(loadPrintSettings());
    setSettingsLoaded(true);
  }, []);
  useEffect(() => {
    if (settingsLoaded) savePrintSettings(settings);
  }, [settings, settingsLoaded]);

  const warehouse = warehouses.find((w) => w.id === warehouseId);
  useEffect(() => {
    if (!warehouseId) return;
    setData(undefined);
    setRacksChosen(new Set());
    setLooseZones(new Set());
    loadWarehouseLabels(warehouseId).then(setData, (e) => setError(humanError(e)));
  }, [warehouseId]);
  useEffect(() => {
    if (withCatalog && !catalog) loadCatalogLabels().then(setCatalog, (e) => setError(humanError(e)));
  }, [withCatalog, catalog]);

  const binsByRack = useMemo(() => {
    const m = new Map<string, number>();
    for (const b of data?.bins ?? []) if (b.is_active && b.zone_type === 'storage' && b.rack_code) m.set(b.rack_code, (m.get(b.rack_code) ?? 0) + 1);
    return [...m].sort(([a], [b]) => a.localeCompare(b, 'uk', { numeric: true }));
  }, [data]);

  const zoneGroups = useMemo(() => groupByZone(data?.bins ?? []), [data]);

  const smallSheet = settings.sheet === 'a4-5x13';
  const items: LabelItem[] = useMemo(() => {
    if (!data || !warehouse) return [];
    const bins = smallSheet
      ? []
      : data.bins.filter((b) => (b.rack_code !== null ? racksChosen.has(b.rack_code) : looseZones.has(b.zone_code)));
    return labelItems({
      warehouse,
      bins,
      racks: !smallSheet && rackLabels ? data.racks.filter((r) => racksChosen.size === 0 || racksChosen.has(r.code)) : [],
      products: withCatalog ? (catalog?.products ?? []) : [],
      packs: withCatalog ? (catalog?.packs ?? []) : [],
    });
  }, [data, warehouse, smallSheet, racksChosen, looseZones, rackLabels, withCatalog, catalog]);

  const perPage = SHEETS[settings.sheet].cols * SHEETS[settings.sheet].rows;
  const pages = Math.ceil((items.length + skip) / perPage);

  async function print() {
    setBusy(true);
    setError(undefined);
    try {
      await downloadLabelsPdf(
        items,
        { sheet: settings.sheet, skip, outline, offsetX: settings.offsetX, offsetY: settings.offsetY, title: `Етикетки ${warehouse?.code ?? ''}` },
        `етикетки-${warehouse?.code ?? ''}-${settings.sheet}${outline ? '-проба' : ''}.pdf`,
      );
    } catch (e) {
      setError(humanError(e));
    } finally {
      setBusy(false);
    }
  }

  function chooseWholeWarehouse() {
    // Щоденній роботі досить поличок і місць; службові зони й торці стелажів — окремими галочками.
    setLooseZones(new Set(zoneGroups.filter((z) => z.type === 'storage').map((z) => z.key)));
    setRacksChosen(new Set(binsByRack.map(([c]) => c)));
    setRackLabels(false);
  }

  const zoneChosen = (z: ZoneGroup) => (z.loose === 0 || looseZones.has(z.key)) && z.racks.every((r) => racksChosen.has(r));

  /** Галочка зони вмикає чи вимикає все в ній: і стелажі, і місця поза ними. */
  function toggleZone(z: ZoneGroup) {
    const on = !zoneChosen(z);
    const apply = (codes: string[]) => (current: Set<string>) => {
      const next = new Set(current);
      for (const c of codes) if (on) next.add(c); else next.delete(c);
      return next;
    };
    setRacksChosen(apply(z.racks));
    setLooseZones(apply(z.loose ? [z.key] : []));
  }

  const toggleLoose = (key: string) =>
    setLooseZones((s) => {
      const next = new Set(s);
      if (!next.delete(key)) next.add(key);
      return next;
    });

  const toggleRack = (code: string) =>
    setRacksChosen((s) => {
      const n = new Set(s);
      if (n.has(code)) n.delete(code);
      else n.add(code);
      return n;
    });

  return (
    <>
      <PageHeader title="Етикетки" />
      {error ? <Notice kind="error">{error}</Notice> : null}
      <div className="cards" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))' }}>
        <section className="panel stack">
          <h2>Що друкувати</h2>
          <Field label="Склад">
            <select aria-label="Склад" value={warehouseId} onChange={(e) => setWarehouseId(e.target.value)}>
              {warehouses.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.code} · {w.name}
                </option>
              ))}
            </select>
          </Field>
          {smallSheet ? (
            <>
              <Notice kind="warning">На аркуші 5×13 QR лише 18 мм: замало для комірок на висоті, тому тут друкуються тільки товари й упаковки.</Notice>
              <div>
                <Button onClick={() => setSettings((s) => ({ ...s, sheet: 'a4-3x8' }))}>Друкувати полички й зони: аркуш 3×8</Button>
              </div>
            </>
          ) : !data ? (
            <Spinner />
          ) : (
            <>
              <div>
                <Button onClick={chooseWholeWarehouse}>Вибрати весь склад</Button>
              </div>
              <ZoneChecks zones={zoneGroups} isChecked={zoneChosen} onToggle={toggleZone} />
              {zoneGroups
                .filter((z) => z.type === 'storage' && z.loose > 0 && z.racks.length > 0)
                .map((z) => (
                  <label key={z.key}>
                    <input type="checkbox" checked={looseZones.has(z.key)} onChange={() => toggleLoose(z.key)} /> Місця без стелажів, зона {z.code}{' '}
                    <span className="muted">({z.loose})</span>
                  </label>
                ))}
              <div className="stack" style={{ gap: '0.25rem' }}>
                <div className="row" style={{ alignItems: 'center' }}>
                  <span>Полички стелажів:</span>
                  <Button variant="ghost" onClick={() => setRacksChosen(new Set(binsByRack.map(([c]) => c)))}>
                    усі
                  </Button>
                  <Button variant="ghost" onClick={() => setRacksChosen(new Set())}>
                    жоден
                  </Button>
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(130px, 1fr))', gap: '0.25rem' }}>
                  {binsByRack.map(([code, n]) => (
                    <label key={code}>
                      <input type="checkbox" checked={racksChosen.has(code)} onChange={() => toggleRack(code)} /> {code} <span className="muted">({n})</span>
                    </label>
                  ))}
                </div>
              </div>
              <label>
                <input type="checkbox" checked={rackLabels} onChange={(e) => setRackLabels(e.target.checked)} /> Етикетки на торці стелажів{' '}
                {racksChosen.size ? '(вибраних)' : '(усіх)'}
              </label>
            </>
          )}
          <label>
            <input type="checkbox" checked={withCatalog} onChange={(e) => setWithCatalog(e.target.checked)} /> Усі активні товари й упаковки{' '}
            <span className="muted">(вибрані товари — зі сторінки «Товари»)</span>
          </label>
        </section>

        <section className="panel stack">
          <h2>Аркуш і принтер</h2>
          <Field label="Формат самоклейок">
            <select value={settings.sheet} onChange={(e) => setSettings((s) => ({ ...s, sheet: e.target.value as SheetId }))}>
              {Object.values(SHEETS).map((s) => (
                <option key={s.id} value={s.id}>
                  {s.title}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Пропустити на першому аркуші" hint={`Уже використані місця на початому аркуші (0–${perPage - 1})`}>
            <input type="number" min={0} max={perPage - 1} value={skip} onChange={(e) => setSkip(Math.max(0, Math.min(perPage - 1, Math.floor(Number(e.target.value) || 0))))} />
          </Field>
          <div className="row">
            <Field label="Зсув праворуч, мм">
              <input type="number" step={0.5} value={settings.offsetX} onChange={(e) => setSettings((s) => ({ ...s, offsetX: Number(e.target.value) || 0 }))} style={{ width: 90 }} />
            </Field>
            <Field label="Зсув вниз, мм">
              <input type="number" step={0.5} value={settings.offsetY} onChange={(e) => setSettings((s) => ({ ...s, offsetY: Number(e.target.value) || 0 }))} style={{ width: 90 }} />
            </Field>
          </div>
          <label>
            <input type="checkbox" checked={outline} onChange={(e) => setOutline(e.target.checked)} /> Рамки — пробний друк на звичайному папері
          </label>
          <p className="muted" style={{ margin: 0 }}>
            Друкуйте в масштабі 100 % («Фактичний розмір»). Пробний аркуш прикладіть до самоклейок на світло; якщо рамки не збігаються, задайте зсув — він
            запам’ятається для цього браузера.
          </p>
          <div className="row" style={{ alignItems: 'center' }}>
            <Button variant="primary" disabled={busy || items.length === 0} onClick={print}>
              {busy ? 'Готую PDF…' : 'Завантажити PDF'}
            </Button>
            <span className="muted">
              {fmt.format(items.length)} етикеток, аркушів: {fmt.format(items.length ? pages : 0)}
            </span>
          </div>
        </section>
      </div>
      <SkuBatchPrint settings={settings} skip={skip} outline={outline} />
    </>
  );
}
