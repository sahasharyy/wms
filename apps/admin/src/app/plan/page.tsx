'use client';

import dynamic from 'next/dynamic';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { cm, contains, findFreeSpot, freeCode, nextRackCode, overlaps, rackFootprint, productMatchesQuery, zoneAt, DEFAULT_BIN_PATTERN, type Rect } from '@wms/core';
import { labelItems } from '@wms/labels';
import { BinDetails } from '@/components/layout/BinDetails';
import type { Selection } from '@/components/layout/PlanCanvas';
import { FILL_LEGEND } from '@/components/layout/legend';
import { PlacePanel } from '@/components/layout/PlacePanel';
import { RackPanel } from '@/components/layout/RackPanel';
import { ZoneLabelsDialog } from '@/components/layout/ZoneLabelsDialog';
import { printableZones } from '@/components/ZoneChecks';
import { RowDialog, type Obstacle, type RowDefaults, type RowResult } from '@/components/layout/RowDialog';
import { ZonePanel } from '@/components/layout/ZonePanel';
import { Button, Notice, PageHeader, Spinner, fmt } from '@/components/ui';
import { LiveStamp } from '@/components/LiveStamp';
import { useLive, useOnLiveChange } from '@/lib/live';
import { humanError } from '@/lib/errors';
import { downloadLabelsPdf, loadPrintSettings } from '@/lib/labels-pdf';
import { ZONE_TYPE_NAMES, createOpenFloor, floorPlaces, loadLayout, planStats, rackPayload, saveFloorPlaces, saveRacks, type FloorPlace, type LayoutData, type PlacePayload, type Rack, type RackPayload, type Zone } from '@/lib/layout-data';
import { useSession } from '@/lib/session';
import { supabase } from '@/lib/supabase';

// Konva працює лише в браузері.
const PlanCanvas = dynamic(() => import('@/components/layout/PlanCanvas'), { ssr: false, loading: () => <Spinner label="Завантаження плану…" /> });

const GRID_STEP = 0.25;
/** Європіддон, м. */
const PALLET = { width: 1.2, height: 0.8 };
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
    const lines = data.stock.filter((s) => s.qty !== 0 && productMatchesQuery(s.products, q));
    return { products: new Set(lines.map((l) => l.product_id)), bins: new Set(lines.map((l) => l.bin_id)), lines };
  }, [data, query]);

  const stats = useMemo(() => (data ? planStats(data, search?.products ?? null) : new Map()), [data, search]);
  const qtyByBin = useMemo(() => {
    const m = new Map<string, number>();
    for (const s of data?.stock ?? []) m.set(s.bin_id, (m.get(s.bin_id) ?? 0) + s.qty);
    return m;
  }, [data]);
  const places = useMemo(() => floorPlaces(data?.bins ?? []), [data]);
  const binCodes = useMemo(() => new Map((data?.bins ?? []).map((b) => [b.id, b.code])), [data]);

  const [choosingLabels, setChoosingLabels] = useState(false);

  if (!warehouse) return <Notice kind="warning">Немає доступних складів.</Notice>;

  const zones = data?.zones ?? [];
  const racks = data?.racks ?? [];
  const storageZones = zones.filter((z) => z.type === 'storage');
  const labelZones = printableZones(
    zones.map((z) => ({ key: z.id, code: z.code, type: z.type, count: (data?.bins ?? []).filter((b) => b.is_active && b.zone_id === z.id).length })),
  );
  const room: Rect = { x: 0, y: 0, width: warehouse.layout_width_m, height: warehouse.layout_height_m };
  const rack = selection?.kind === 'rack' ? racks.find((r) => r.id === selection.id) : undefined;
  const zone = selection?.kind === 'zone' ? zones.find((z) => z.id === selection.id) : undefined;
  const place = selection?.kind === 'place' ? places.find((p) => p.id === selection.id) : undefined;
  const unplaced = zones.filter((z) => !(z.width > 0 && z.height > 0));

  /** Усе, що займає підлогу: стелажі й місця без стелажів. */
  const obstacles: Obstacle[] = [
    ...racks.map((r) => ({ id: r.id, label: `стелажем ${r.code}`, rect: rackFootprint(r) })),
    ...places.map((p) => ({ id: p.id, label: `місцем ${p.code}`, rect: p })),
  ];
  const obstacleRects = obstacles.map((o) => o.rect);
  const activeBinCodes = (data?.bins ?? []).filter((b) => b.is_active).map((b) => b.code);
  const zoneTitle = (id: string) => {
    const z = zones.find((q) => q.id === id);
    return z ? `${z.code} · ${z.name}` : '—';
  };

  function placementProblem(what: 'Стелаж' | 'Місце', id: string | null, fp: Rect): string | null {
    if (!contains(room, fp)) return `${what} виходить за межі приміщення`;
    if (!zoneAt(storageZones, fp)) return `${what} має бути в зоні зберігання`;
    const hit = obstacles.find((o) => o.id !== id && overlaps(o.rect, fp));
    return hit ? `${what} перетинається з ${hit.label}` : null;
  }

  // ─── Стелажі ───

  function moveRack(id: string, x: number, y: number) {
    const r = racks.find((q) => q.id === id);
    if (!r || (r.x === x && r.y === y)) return;
    const fp = rackFootprint({ ...r, x, y });
    const problem = placementProblem('Стелаж', id, fp);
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
    const problem = placementProblem('Стелаж', r.id, fp);
    if (problem) return setError(`${problem}: змініть розмір або поворот, або спершу пересуньте стелаж`);
    run(() => saveRacks([{ ...p, zone_id: zoneAt(storageZones, fp)!.id }]), `Стелаж ${p.code} збережено`);
  }

  function disabledOf(r: Rack) {
    return (data?.bins ?? [])
      .filter((b) => b.rack_id === r.id && !b.is_active && b.level! <= r.levels_count && b.position! <= r.bins_per_level)
      .map((b) => ({ level: b.level!, position: b.position! }));
  }

  function newRack() {
    const target = targetZone();
    if (!target) return setError('Спершу додайте на план зону зберігання');
    const inZone = racks.filter((r) => r.zone_id === target.id).map((r) => r.code).sort((a, b) => a.localeCompare(b, 'uk', { numeric: true }));
    const code = freeCode(inZone.length ? nextRackCode(inZone[inZone.length - 1]!) : `${target.code}-01`, racks.map((r) => r.code));
    const size = { width: 2, depth: 1 };
    const spot = findFreeSpot(target, { width: size.width, height: size.depth }, obstacleRects, GRID_STEP);
    if (!spot) return setError(`У зоні ${target.code} немає вільного місця 2 × 1 м`);
    run(async () => {
      const [created] = await saveRacks([
        { warehouse_id: warehouse!.id, zone_id: target.id, code, ...spot, rotation: 0, ...size, levels_count: 4, bins_per_level: 1, bin_code_pattern: DEFAULT_BIN_PATTERN },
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
        const s = z && findFreeSpot(z, fp, obstacleRects, GRID_STEP);
        return s ? [s] : [];
      })(),
    ];
    const spot = candidates.find((c) => !placementProblem('Стелаж', null, { ...fp, ...c }));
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
      kind: 'rack',
      firstCode: freeCode(base ? nextRackCode(base.code) : `${storageZones[0]?.code ?? 'A'}-01`, racks.map((q) => q.code)),
      start: base ? (turned ? { x: base.x, y: base.y + fp.height } : { x: base.x + fp.width, y: base.y }) : { x: storageZones[0]?.x ?? 0, y: storageZones[0]?.y ?? 0 },
      width: base?.width ?? 2,
      depth: base?.depth ?? 1,
      rotation: base?.rotation ?? 0,
      levels: base?.levels_count ?? 4,
      perLevel: base?.bins_per_level ?? 1,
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

  // ─── Місця без стелажів ───
  const placePayload = (p: FloorPlace, patch: Partial<PlacePayload> = {}): PlacePayload => ({
    id: p.id,
    warehouse_id: warehouse!.id,
    zone_id: p.zone_id,
    code: p.code,
    x: p.x,
    y: p.y,
    width: p.width,
    height: p.height,
    ...patch,
  });

  /** Наступний вільний код місця в зоні: A-M01, A-M02… (M — місце). */
  function nextPlaceCode(z: Zone) {
    const inZone = places.filter((p) => p.zone_id === z.id).map((p) => p.code).sort((a, b) => a.localeCompare(b, 'uk', { numeric: true }));
    return freeCode(inZone.length ? nextRackCode(inZone[inZone.length - 1]!) : `${z.code}-M01`, activeBinCodes);
  }

  function selectPlace(id: string) {
    setSelection({ kind: 'place', id });
    setSelectedBin(id);
  }

  const targetZone = () => (zone?.type === 'storage' && zone.width > 0 ? zone : storageZones.find((z) => z.width > 0));

  /** Вільне місце в зоні; смугу з назвою зони вгорі займаємо, лише коли більше ніде. */
  function freePlaceSpot(z: Zone, size: { width: number; height: number }) {
    const belowTitle = { x: z.x, y: z.y + 0.75, width: z.width, height: z.height - 0.75 };
    return findFreeSpot(belowTitle, size, obstacleRects, GRID_STEP) ?? findFreeSpot(z, size, obstacleRects, GRID_STEP);
  }

  function newPlace() {
    const target = place ? zones.find((z) => z.id === place.zone_id) : targetZone();
    if (!target) return setError('Спершу додайте на план зону зберігання');
    const size = place ? { width: place.width, height: place.height } : PALLET;
    const spot = freePlaceSpot(target, size);
    if (!spot) return setError(`У зоні ${target.code} немає вільного місця ${size.width} × ${size.height} м`);
    const code = nextPlaceCode(target);
    run(async () => {
      const [created] = await saveFloorPlaces([{ warehouse_id: warehouse!.id, zone_id: target.id, code, ...spot, ...size }]);
      selectPlace(created!.id);
    }, `Місце ${code} додано: перетягніть його туди, де стоїть товар`);
  }

  /** Склад без стелажів і місць: один QR на все приміщення (або на вже намальовану зону зберігання). */
  function newOpenFloor() {
    run(async () => selectPlace(await createOpenFloor(warehouse!, targetZone())), `Увесь склад — одне місце ${warehouse!.code}: надрукуйте його QR-код`);
  }

  function movePlace(id: string, x: number, y: number) {
    const p = places.find((q) => q.id === id);
    if (!p || (p.x === x && p.y === y)) return;
    const rect = { x, y, width: p.width, height: p.height };
    const problem = placementProblem('Місце', id, rect);
    if (problem) return setError(problem);
    const zoneId = zoneAt(storageZones, rect)!.id;
    setData((d) => d && { ...d, bins: d.bins.map((b) => (b.id === id ? { ...b, x, y, zone_id: zoneId } : b)) });
    run(() => saveFloorPlaces([placePayload(p, { x, y, zone_id: zoneId })]), undefined, true);
  }

  function savePlace(p: FloorPlace, patch: { code: string; width: number; height: number }) {
    const rect = { x: p.x, y: p.y, width: patch.width, height: patch.height };
    const problem = placementProblem('Місце', p.id, rect);
    if (problem) return setError(`${problem}: змініть розмір або спершу пересуньте місце`);
    run(() => saveFloorPlaces([placePayload(p, { ...patch, zone_id: zoneAt(storageZones, rect)!.id })]), `Місце ${patch.code} збережено`);
  }

  function openPlaceRow(p?: FloorPlace) {
    const target = p ? zones.find((z) => z.id === p.zone_id) : targetZone();
    if (!target) return setError('Спершу додайте на план зону зберігання');
    const size = p ?? PALLET;
    const start = p ? { x: cm(p.x + p.width), y: p.y } : (freePlaceSpot(target, size) ?? { x: target.x, y: target.y });
    setRowDefaults({
      kind: 'place',
      firstCode: nextPlaceCode(target),
      start,
      width: size.width,
      depth: size.height,
      rotation: 0,
      levels: 1,
      perLevel: 1,
      pattern: DEFAULT_BIN_PATTERN,
    });
  }

  function deletePlace(p: FloorPlace) {
    if (!window.confirm(`Видалити місце ${p.code}? Його етикетка перестане діяти; історія рухів лишиться.`)) return;
    run(async () => {
      const { error } = await supabase.from('bins').update({ is_active: false }).eq('id', p.id);
      if (error) throw error;
      setSelection(null);
      setSelectedBin(undefined);
    }, `Місце ${p.code} видалено`);
  }

  function createRow(kind: RowDefaults['kind'], row: RowResult, base: RowDefaults) {
    const warehouse_id = warehouse!.id;
    run(async () => {
      if (kind === 'rack') {
        await saveRacks(
          row.items.map((it) => ({
            warehouse_id,
            ...it,
            rotation: base.rotation,
            levels_count: row.levels,
            bins_per_level: row.perLevel,
            bin_code_pattern: base.pattern,
          })),
        );
      } else {
        await saveFloorPlaces(row.items.map(({ depth, ...it }) => ({ warehouse_id, ...it, height: depth })));
      }
      setRowDefaults(null);
    }, kind === 'rack' ? `Створено стелажів: ${row.items.length}` : `Створено місць: ${row.items.length}`);
  }

  // ─── Етикетки ───
  /**
   * Одне місце, полички стелажа або вибрані зони складу: по одному коду на поличку, місце без стелажа й службову зону.
   * Торці стелажів друкують за потреби на сторінці «Етикетки».
   */
  async function printLabels(target: { rack: Rack } | { place: FloorPlace } | { zoneIds: ReadonlySet<string> }) {
    const s = loadPrintSettings();
    const allBins = data?.bins ?? [];
    const scope =
      'zoneIds' in target
        ? {
            bins: allBins.filter((b) => target.zoneIds.has(b.zone_id)),
            title: `Склад ${warehouse!.code}`,
            file: labelZones.filter((z) => target.zoneIds.has(z.key)).map((z) => z.code).join('-'),
          }
        : 'rack' in target
          ? { bins: allBins.filter((b) => b.rack_id === target.rack.id), title: `Стелаж ${target.rack.code}`, file: target.rack.code }
          : { bins: [target.place], title: `Місце ${target.place.code}`, file: target.place.code };
    const zoneById = new Map(zones.map((z) => [z.id, z]));
    const rackCodes = new Map(racks.map((r) => [r.id, r.code]));
    const items = labelItems({
      warehouse: warehouse!,
      bins: scope.bins.map((b) => ({
        code: b.code,
        label: b.label,
        is_active: b.is_active,
        zone_code: zoneById.get(b.zone_id)?.code ?? '',
        zone_type: zoneById.get(b.zone_id)?.type ?? 'storage',
        rack_code: (b.rack_id && rackCodes.get(b.rack_id)) || null,
        level: b.level,
        position: b.position,
      })),
      racks: [],
      products: [],
      packs: [],
    });
    const sheet = s.sheet === 'a4-5x13' ? 'a4-3x8' : s.sheet;
    setBusy(true);
    try {
      await downloadLabelsPdf(items, { sheet, offsetX: s.offsetX, offsetY: s.offsetY, title: scope.title }, `етикетки-${warehouse!.code}-${scope.file}.pdf`);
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
    const outside =
      racks.find((r) => r.zone_id === id && !contains(rect, rackFootprint(r))) ?? places.find((p) => p.zone_id === id && !contains(rect, p));
    if (outside) return setError(`Зона має вміщати свої стелажі й місця: ${outside.code} опиняється поза нею`);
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
        <Button onClick={() => setChoosingLabels(true)} disabled={!data || busy} title="PDF: по одному коду на кожну поличку й місце; які зони друкувати — оберете галочками">
          Етикетки всього складу
        </Button>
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
            places={places}
            stats={stats}
            searching={!!search}
            selection={selection}
            editable={editable}
            gridStep={GRID_STEP}
            onSelect={(s) => {
              setSelection(s);
              // Місце — це одна комірка: її вміст показуємо одразу.
              setSelectedBin(s?.kind === 'place' ? s.id : undefined);
            }}
            onRackMove={moveRack}
            onPlaceMove={movePlace}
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
                <Button onClick={newPlace} disabled={busy} title="Місце на підлозі або піддон у зоні зберігання">
                  Місце без стелажа
                </Button>
                <Button onClick={() => openPlaceRow(place)} disabled={busy}>
                  Ряд місць…
                </Button>
                {racks.length === 0 && places.length === 0 ? (
                  <Button onClick={newOpenFloor} disabled={busy} title="Один QR-код на весь склад: сканер запитає «прийняти чи відвантажити», далі скануються лише товари">
                    Увесь склад — одне місце
                  </Button>
                ) : null}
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
                          style={{ cursor: bin ? 'pointer' : undefined }}
                          onClick={() => {
                            if (bin?.rack_id) setSelection({ kind: 'rack', id: bin.rack_id });
                            else if (bin && places.some((p) => p.id === bin.id)) setSelection({ kind: 'place', id: bin.id });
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
                zoneName={zoneTitle(rack.zone_id)}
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
                onPrint={() => printLabels({ rack })}
                onSelectBin={setSelectedBin}
              />
            ) : null}
            {place ? (
              <PlacePanel
                key={`${place.id}:${panelVersion}`}
                place={place}
                zoneName={zoneTitle(place.zone_id)}
                occupied={(stats.get(place.id)?.occupied ?? 0) > 0}
                editable={editable}
                busy={busy}
                onSave={(patch) => savePlace(place, patch)}
                onRow={() => openPlaceRow(place)}
                onPrint={() => printLabels({ place })}
                onDelete={() => deletePlace(place)}
              />
            ) : null}
            {zone ? (
              <ZonePanel
                key={`${zone.id}:${panelVersion}`}
                zone={zone}
                racks={racks.filter((r) => r.zone_id === zone.id).length}
                places={places.filter((p) => p.zone_id === zone.id).length}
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
                  Зон: {zones.length}, стелажів: {racks.length}, місць без стелажів: {places.length}, комірок: {data.bins.filter((b) => b.is_active).length}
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
                  Колір стелажа — частка комірок, де щось лежить. Темна лінія — фронт стелажа, пунктир — місце без стелажа. Колесо миші — масштаб, перетягування фону — зсув.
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

      {choosingLabels ? (
        <ZoneLabelsDialog
          warehouseCode={warehouse.code}
          zones={labelZones}
          busy={busy}
          onClose={() => setChoosingLabels(false)}
          onPrint={(zoneIds) => {
            setChoosingLabels(false);
            void printLabels({ zoneIds });
          }}
        />
      ) : null}

      {rowDefaults ? (
        <RowDialog
          warehouse={warehouse}
          zones={zones}
          obstacles={obstacles}
          takenCodes={rowDefaults.kind === 'rack' ? racks.map((r) => r.code) : activeBinCodes}
          defaults={rowDefaults}
          busy={busy}
          onClose={() => setRowDefaults(null)}
          onCreate={(row) => createRow(rowDefaults.kind, row, rowDefaults)}
        />
      ) : null}
    </>
  );
}
