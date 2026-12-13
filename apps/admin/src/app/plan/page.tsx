'use client';

import dynamic from 'next/dynamic';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { contains, findFreeSpot, freeCode, nextRackCode, overlaps, rackFootprint, zoneAt, DEFAULT_BIN_PATTERN, type Rect } from '@wms/core';
import { labelItems } from '@wms/labels';
import { BinDetails } from '@/components/layout/BinDetails';
import type { Selection } from '@/components/layout/PlanCanvas';
import { FILL_LEGEND } from '@/components/layout/legend';
import { RackPanel } from '@/components/layout/RackPanel';
import { RowDialog, type RowDefaults } from '@/components/layout/RowDialog';
import { ZonePanel } from '@/components/layout/ZonePanel';
import { Button, Notice, PageHeader, Spinner, fmt } from '@/components/ui';
import { LiveStamp } from '@/components/LiveStamp';
import { useLive, useOnLiveChange } from '@/lib/live';
import { humanError } from '@/lib/errors';
import { downloadLabelsPdf, loadPrintSettings } from '@/lib/labels-pdf';
import { ZONE_TYPE_NAMES, loadLayout, rackPayload, rackStats, saveRacks, type LayoutData, type Rack, type RackPayload, type Zone } from '@/lib/layout-data';
import { useSession } from '@/lib/session';
import { supabase } from '@/lib/supabase';

// Konva працює лише в браузері.
const PlanCanvas = dynamic(() => import('@/components/layout/PlanCanvas'), { ssr: false, loading: () => <Spinner label="Завантаження плану…" /> });

const GRID_STEP = 0.25;
const WAREHOUSE_KEY = 'wms.plan.warehouse';

export default function PlanPage() {
  const { warehouses, access } = useSession();
  const [warehouseId, setWarehouseId] = useState('');
  const [data, setData] = useState<LayoutData>();
  const [selection, setSelection] = useState<Selection>(null);
  const [selectedBin, setSelectedBin] = useState<string>();
  const [editing, setEditing] = useState(false);
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [info, setInfo] = useState<string>();
  const [rowDefaults, setRowDefaults] = useState<RowDefaults | null>(null);
  const [panelVersion, setPanelVersion] = useState(0);

  useEffect(() => {
    const saved = localStorage.getItem(WAREHOUSE_KEY);
    setWarehouseId(warehouses.find((w) => w.id === saved)?.id ?? warehouses[0]?.id ?? '');
  }, [warehouses]);

  const warehouse = warehouses.find((w) => w.id === warehouseId);
  const canEdit = warehouse ? access.canManageWarehouse(warehouse.id) : false;
  const editable = editing && canEdit;

  /** keepPanels: не перестворювати відкриту панель — введене в неї, поки зберігалось перетягування, не зникає. */
  const reload = useCallback(async (keepPanels = false) => {
    if (!warehouseId) return;
    try {
      setData(await loadLayout(warehouseId));
      if (!keepPanels) setPanelVersion((v) => v + 1);
    } catch (e) {
      setError(humanError(e));
    }
  }, [warehouseId]);

  useEffect(() => {
    if (!warehouseId) return;
    localStorage.setItem(WAREHOUSE_KEY, warehouseId);
    setData(undefined);
    setSelection(null);
    setSelectedBin(undefined);
    setEditing(false);
    reload();
  }, [warehouseId, reload]);

  // Під час редагування плану не перечитуємо: зміни користувача мають лишитися на екрані.
  const live = useLive([warehouseId]);
  useOnLiveChange(live, () => void reload(), !editing && !busy);

  /** Виконати зміну, показати помилку бази людською мовою, перечитати план. */
  async function run(fn: () => Promise<unknown>, done?: string, keepPanels = false) {
    setBusy(true);
    setError(undefined);
    setInfo(undefined);
    try {
      await fn();
      if (done) setInfo(done);
    } catch (e) {
      setError(humanError(e));
    } finally {
      await reload(keepPanels);
      setBusy(false);
    }
  }

  // ─── Пошук артикула ───
  const search = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!data || q.length < 2) return null;
    const lines = data.stock.filter((s) => s.qty !== 0 && (s.products.sku.toLowerCase().includes(q) || s.products.name.toLowerCase().includes(q)));
    return { products: new Set(lines.map((l) => l.product_id)), bins: new Set(lines.map((l) => l.bin_id)), lines };
  }, [data, query]);

  const stats = useMemo(() => (data ? rackStats(data, search?.products ?? null) : new Map()), [data, search]);
  const qtyByBin = useMemo(() => {
    const m = new Map<string, number>();
    for (const s of data?.stock ?? []) m.set(s.bin_id, (m.get(s.bin_id) ?? 0) + s.qty);
    return m;
  }, [data]);
  const binCodes = useMemo(() => new Map((data?.bins ?? []).map((b) => [b.id, b.code])), [data]);

  if (!warehouse) return <Notice kind="warning">Немає доступних складів.</Notice>;

  const zones = data?.zones ?? [];
  const racks = data?.racks ?? [];
  const storageZones = zones.filter((z) => z.type === 'storage');
  const room: Rect = { x: 0, y: 0, width: warehouse.layout_width_m, height: warehouse.layout_height_m };
  const rack = selection?.kind === 'rack' ? racks.find((r) => r.id === selection.id) : undefined;
  const zone = selection?.kind === 'zone' ? zones.find((z) => z.id === selection.id) : undefined;
  const unplaced = zones.filter((z) => !(z.width > 0 && z.height > 0));

  // ─── Стелажі ───
  function placementProblem(id: string | null, fp: Rect): string | null {
    if (!contains(room, fp)) return 'Стелаж виходить за межі приміщення';
    if (!zoneAt(storageZones, fp)) return 'Стелаж має стояти в зоні зберігання';
    const hit = racks.find((r) => r.id !== id && overlaps(rackFootprint(r), fp));
    return hit ? `Стелаж перетинається з ${hit.code}` : null;
  }

  function moveRack(id: string, x: number, y: number) {
    const r = racks.find((q) => q.id === id);
    if (!r || (r.x === x && r.y === y)) return;
    const fp = rackFootprint({ ...r, x, y });
    const problem = placementProblem(id, fp);
    if (problem) return setError(problem);
    const zoneId = zoneAt(storageZones, fp)!.id;
    // Одразу показуємо нове місце, а якщо база відмовить — reload поверне старе.
    setData((d) => d && { ...d, racks: d.racks.map((q) => (q.id === id ? { ...q, x, y, zone_id: zoneId } : q)) });
    // Панель стелажа місця не показує, а введене в неї під час збереження має лишитись.
    run(() => saveRacks([rackPayload(r, { x, y, zone_id: zoneId })]), undefined, true);
  }

  function saveRack(p: RackPayload) {
    const r = racks.find((q) => q.id === p.id)!;
    const fp = rackFootprint(p);
    const problem = placementProblem(r.id, fp);
    if (problem) return setError(`${problem}: змініть розмір або поворот, або спершу пересуньте стелаж`);
    run(() => saveRacks([{ ...p, zone_id: zoneAt(storageZones, fp)!.id }]), `Стелаж ${p.code} збережено`);
  }

  function disabledOf(r: Rack) {
    return (data?.bins ?? [])
      .filter((b) => b.rack_id === r.id && !b.is_active && b.level! <= r.levels_count && b.position! <= r.bins_per_level)
      .map((b) => ({ level: b.level!, position: b.position! }));
  }

  function newRack() {
    const target = zone?.type === 'storage' && zone.width > 0 ? zone : storageZones.find((z) => z.width > 0);
    if (!target) return setError('Спершу додайте на план зону зберігання');
    const inZone = racks.filter((r) => r.zone_id === target.id).map((r) => r.code).sort((a, b) => a.localeCompare(b, 'uk', { numeric: true }));
    const code = freeCode(inZone.length ? nextRackCode(inZone[inZone.length - 1]!) : `${target.code}-01`, racks.map((r) => r.code));
    const size = { width: 2, depth: 1 };
    const spot = findFreeSpot(target, { width: size.width, height: size.depth }, racks.map(rackFootprint), GRID_STEP);
    if (!spot) return setError(`У зоні ${target.code} немає вільного місця 2 × 1 м`);
    run(async () => {
      const [created] = await saveRacks([
        { warehouse_id: warehouse!.id, zone_id: target.id, code, ...spot, rotation: 0, ...size, levels_count: 4, bins_per_level: 3, bin_code_pattern: DEFAULT_BIN_PATTERN },
      ]);
      setSelection({ kind: 'rack', id: created!.id });
    }, `Стелаж ${code} додано: перетягніть його на місце й задайте розміри`);
  }

  function copyRack(r: Rack) {
    const fp = rackFootprint(r);
    const code = freeCode(nextRackCode(r.code), racks.map((q) => q.code));
    const candidates = [
      { x: r.x + fp.width, y: r.y },
      { x: r.x, y: r.y + fp.height },
      ...(() => {
        const z = zones.find((q) => q.id === r.zone_id);
        const s = z && findFreeSpot(z, fp, racks.map(rackFootprint), GRID_STEP);
        return s ? [s] : [];
      })(),
    ];
    const spot = candidates.find((c) => !placementProblem(null, { ...fp, ...c }));
    if (!spot) return setError('Поруч і в зоні немає вільного місця для копії');
    run(async () => {
      const [created] = await saveRacks([
        { ...rackPayload(r), id: undefined, code, x: spot.x, y: spot.y, zone_id: zoneAt(storageZones, { ...fp, ...spot })!.id, disabled: disabledOf(r) },
      ]);
      setSelection({ kind: 'rack', id: created!.id });
    }, `Створено копію ${code}`);
  }

  function openRow(r?: Rack) {
    const base = r ?? racks[racks.length - 1];
    const fp = base ? rackFootprint(base) : { x: 0, y: 0, width: 2, height: 1 };
    const turned = base ? base.rotation % 180 !== 0 : false;
    setRowDefaults({
      firstCode: freeCode(base ? nextRackCode(base.code) : `${storageZones[0]?.code ?? 'A'}-01`, racks.map((q) => q.code)),
      start: base ? (turned ? { x: base.x, y: base.y + fp.height } : { x: base.x + fp.width, y: base.y }) : { x: storageZones[0]?.x ?? 0, y: storageZones[0]?.y ?? 0 },
      width: base?.width ?? 2,
      depth: base?.depth ?? 1,
      rotation: base?.rotation ?? 0,
      levels: base?.levels_count ?? 4,
      perLevel: base?.bins_per_level ?? 3,
      pattern: base?.bin_code_pattern ?? DEFAULT_BIN_PATTERN,
    });
  }

  function deleteRack(r: Rack) {
    if (!window.confirm(`Видалити стелаж ${r.code}? Його комірки буде вимкнено; історія рухів лишиться.`)) return;
    run(async () => {
      const { error } = await supabase.from('racks').update({ deleted_at: new Date().toISOString() }).eq('id', r.id);
      if (error) throw error;
      setSelection(null);
    }, `Стелаж ${r.code} видалено`);
  }

  async function printRack(r: Rack) {
    const s = loadPrintSettings();
    const bins = (data?.bins ?? []).filter((b) => b.rack_id === r.id);
    const zoneCode = zones.find((z) => z.id === r.zone_id)?.code ?? '';
    const items = labelItems({
      warehouse: warehouse!,
      bins: bins.map((b) => ({ code: b.code, label: b.label, is_active: b.is_active, zone_code: zoneCode, zone_type: 'storage', rack_code: r.code })),
      racks: [{ code: r.code, label: r.label }],
      products: [],
      packs: [],
    });
    const sheet = s.sheet === 'a4-5x13' ? 'a4-3x8' : s.sheet;
    setBusy(true);
    try {
      await downloadLabelsPdf(items, { sheet, offsetX: s.offsetX, offsetY: s.offsetY, title: `Стелаж ${r.code}` }, `етикетки-${warehouse!.code}-${r.code}.pdf`);
    } catch (e) {
      setError(humanError(e));
    } finally {
      setBusy(false);
    }
  }

  // ─── Зони ───
  function changeZone(id: string, rect: Rect) {
    const z = zones.find((q) => q.id === id)!;
    if (!contains(room, rect)) return setError('Зона виходить за межі приміщення');
    const outside = racks.filter((r) => r.zone_id === id).find((r) => !contains(rect, rackFootprint(r)));
    if (outside) return setError(`Зона має вміщати свої стелажі: ${outside.code} опиняється поза нею`);
    if (z.x === rect.x && z.y === rect.y && z.width === rect.width && z.height === rect.height) return;
    setData((d) => d && { ...d, zones: d.zones.map((q) => (q.id === id ? { ...q, ...rect } : q)) });
    run(async () => {
      const { error } = await supabase.from('zones').update(rect).eq('id', id);
      if (error) throw error;
    });
  }

  function placeZone(z: Zone, size = { width: 4, height: 3 }) {
    const spot = findFreeSpot(room, size, zones.filter((q) => q.width > 0 && q.id !== z.id), 1);
    if (!spot) return setError('На плані немає вільного місця для зони');
    run(async () => {
      const { error } = await supabase.from('zones').update({ ...spot, ...size }).eq('id', z.id);
      if (error) throw error;
      setSelection({ kind: 'zone', id: z.id });
    });
  }

  function newZone() {
    const used = new Set(zones.map((z) => z.code.toUpperCase()));
    const code = 'ABCDEFGHJKLMNPRSTUVWXYZ'.split('').find((c) => !used.has(c)) ?? freeCode('Z1', used);
    const size = { width: 8, height: 6 };
    const spot = findFreeSpot(room, size, zones.filter((q) => q.width > 0), 1);
    if (!spot) return setError('На плані немає вільного місця 8 × 6 м для нової зони');
    run(async () => {
      const { data: created, error } = await supabase
        .from('zones')
        .insert({ warehouse_id: warehouse!.id, code, name: `Зона ${code}`, type: 'storage', ...spot, ...size })
        .select('id')
        .single<{ id: string }>();
      if (error) throw error;
      setSelection({ kind: 'zone', id: created.id });
    }, `Зону ${code} додано`);
  }

  function renameZone(z: Zone, code: string, name: string) {
    if (!code || !name) return setError('Код і назва зони обов’язкові');
    run(async () => {
      const { error } = await supabase.from('zones').update({ code, name }).eq('id', z.id);
      if (error) throw error;
    }, 'Зону збережено');
  }

  function deleteZone(z: Zone) {
    if (!window.confirm(`Видалити зону ${z.code}?`)) return;
    run(async () => {
      const { error } = await supabase.from('zones').update({ deleted_at: new Date().toISOString() }).eq('id', z.id);
      if (error) throw error;
      setSelection(null);
    }, `Зону ${z.code} видалено`);
  }

  return (
    <>
      <PageHeader title="План складу">
        <LiveStamp live={live} />
        <select value={warehouseId} onChange={(e) => setWarehouseId(e.target.value)} aria-label="Склад">
          {warehouses.map((w) => (
            <option key={w.id} value={w.id}>
              {w.code} · {w.name}
            </option>
          ))}
        </select>
        <input type="search" placeholder="Знайти артикул на плані" value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Пошук артикула" />
        {canEdit ? (
          <Button variant={editing ? 'primary' : 'default'} onClick={() => setEditing((v) => !v)} aria-pressed={editing}>
            {editing ? 'Редагування: увімкнено' : 'Редагувати план'}
          </Button>
        ) : null}
      </PageHeader>
      {error ? <Notice kind="error">{error}</Notice> : null}
      {info && !error ? <Notice kind="success">{info}</Notice> : null}

      {!data ? (
        <Spinner />
      ) : (
        <div className="layout-editor">
          <PlanCanvas
            width={warehouse.layout_width_m}
            height={warehouse.layout_height_m}
            zones={zones}
            racks={racks}
            stats={stats}
            searching={!!search}
            selection={selection}
            editable={editable}
            gridStep={GRID_STEP}
            onSelect={(s) => {
              setSelection(s);
              setSelectedBin(undefined);
            }}
            onRackMove={moveRack}
            onZoneChange={changeZone}
          />
          <aside className="side-panel">
            {editable ? (
              <section className="panel row">
                <Button onClick={newRack} disabled={busy}>
                  Новий стелаж
                </Button>
                <Button onClick={() => openRow(rack)} disabled={busy}>
                  Ряд стелажів…
                </Button>
                <Button onClick={newZone} disabled={busy}>
                  Нова зона
                </Button>
              </section>
            ) : null}

            {search ? (
              <section className="panel stack">
                <h2 style={{ margin: 0 }}>Знайдено: {search.lines.length ? `${new Set(search.lines.map((l) => l.product_id)).size} артикул(и)` : 'нічого'}</h2>
                <table className="grid mini">
                  <tbody>
                    {search.lines.slice(0, 100).map((l) => {
                      const bin = data.bins.find((b) => b.id === l.bin_id);
                      return (
                        <tr
                          key={`${l.product_id}:${l.bin_id}`}
                          style={{ cursor: bin?.rack_id ? 'pointer' : undefined }}
                          onClick={() => {
                            if (bin?.rack_id) setSelection({ kind: 'rack', id: bin.rack_id });
                            if (bin) setSelectedBin(bin.id);
                          }}
                        >
                          <td>{l.products.sku}</td>
                          <td>{bin?.code ?? '?'}</td>
                          <td className="num">{fmt.format(l.qty)}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </section>
            ) : null}

            {rack ? (
              <RackPanel
                key={`${rack.id}:${panelVersion}`}
                rack={rack}
                zoneName={(() => {
                  const z = zones.find((q) => q.id === rack.zone_id);
                  return z ? `${z.code} · ${z.name}` : '—';
                })()}
                bins={data.bins.filter((b) => b.rack_id === rack.id)}
                stats={stats.get(rack.id) ?? { active: 0, occupied: 0, found: 0 }}
                qtyByBin={qtyByBin}
                foundBins={search?.bins ?? new Set()}
                editable={editable}
                busy={busy}
                selectedBin={selectedBin}
                onSave={saveRack}
                onCopy={() => copyRack(rack)}
                onRow={() => openRow(rack)}
                onDelete={() => deleteRack(rack)}
                onPrint={() => printRack(rack)}
                onSelectBin={setSelectedBin}
              />
            ) : null}
            {zone ? (
              <ZonePanel
                key={`${zone.id}:${panelVersion}`}
                zone={zone}
                racks={racks.filter((r) => r.zone_id === zone.id).length}
                editable={editable}
                busy={busy}
                onRename={(code, name) => renameZone(zone, code, name)}
                onDelete={() => deleteZone(zone)}
              />
            ) : null}
            {selectedBin && data.bins.find((b) => b.id === selectedBin) ? (
              <BinDetails bin={data.bins.find((b) => b.id === selectedBin)!} stock={data.stock.filter((s) => s.bin_id === selectedBin)} binCodes={binCodes} />
            ) : null}

            {!selection && !search ? (
              <section className="panel stack">
                <h2 style={{ margin: 0 }}>
                  {warehouse.code} · {warehouse.layout_width_m} × {warehouse.layout_height_m} м
                </h2>
                <div>
                  Зон: {zones.length}, стелажів: {racks.length}, комірок: {data.bins.filter((b) => b.is_active).length}
                </div>
                <div className="legend">
                  {FILL_LEGEND.map((l) => (
                    <span key={l.label}>
                      <i style={{ background: l.color }} />
                      {l.label}
                    </span>
                  ))}
                </div>
                <p className="muted mini" style={{ margin: 0 }}>
                  Колір стелажа — частка комірок, де щось лежить. Темна лінія — фронт стелажа. Колесо миші — масштаб, перетягування фону — зсув.
                  {canEdit ? ' Щоб змінити план, увімкніть «Редагувати план».' : ''}
                </p>
                {unplaced.length ? (
                  <div className="stack">
                    <div className="field-label">Не розміщені на плані</div>
                    {unplaced.map((z) => (
                      <div key={z.id} className="row" style={{ alignItems: 'center', justifyContent: 'space-between' }}>
                        <span>
                          {z.code} · {ZONE_TYPE_NAMES[z.type]}
                        </span>
                        {editable ? (
                          <Button variant="ghost" onClick={() => placeZone(z)} disabled={busy}>
                            Розмістити
                          </Button>
                        ) : null}
                      </div>
                    ))}
                  </div>
                ) : null}
              </section>
            ) : null}
          </aside>
        </div>
      )}

      {rowDefaults ? (
        <RowDialog
          warehouse={warehouse}
          zones={zones}
          racks={racks}
          defaults={rowDefaults}
          busy={busy}
          onClose={() => setRowDefaults(null)}
          onCreate={(payloads) =>
            run(async () => {
              await saveRacks(payloads);
              setRowDefaults(null);
            }, `Створено ${payloads.length} стелажів`)
          }
        />
      ) : null}
    </>
  );
}
