'use client';

import { useMemo, useState } from 'react';
import { contains, overlaps, rackFootprint, rackRow, zoneAt, type Rect, type Rotation } from '@wms/core';
import { Button, Dialog, Field, Notice } from '@/components/ui';
import type { Zone } from '@/lib/layout-data';

/** Те, що вже стоїть на плані. */
export interface Obstacle {
  id: string;
  /** Для повідомлень: «стелажем A-01», «місцем A-M01». */
  label: string;
  rect: Rect;
}

export interface RowDefaults {
  kind: 'rack' | 'place';
  firstCode: string;
  start: { x: number; y: number };
  width: number;
  depth: number;
  rotation: Rotation;
  levels: number;
  perLevel: number;
  pattern: string;
}

export interface RowItem {
  zone_id: string;
  code: string;
  x: number;
  y: number;
  width: number;
  depth: number;
}

export interface RowResult {
  items: RowItem[];
  /** Сітка комірок — лише для стелажів. */
  levels: number;
  perLevel: number;
}

/** «10 стелажів (або місць) уздовж осі X із кроком 1,2 м»: попередня перевірка зон, меж і перетинів до збереження. */
export function RowDialog(props: {
  warehouse: { id: string; layout_width_m: number; layout_height_m: number };
  zones: Zone[];
  obstacles: Obstacle[];
  /** Коди, які вже зайняті: стелажів або комірок складу — залежно від kind. */
  takenCodes: string[];
  defaults: RowDefaults;
  busy: boolean;
  onClose(): void;
  onCreate(row: RowResult): void;
}) {
  const d = props.defaults;
  const isRack = d.kind === 'rack';
  const [f, setF] = useState({
    firstCode: d.firstCode,
    count: '10',
    step: String(d.rotation % 180 ? d.depth : d.width),
    axis: (d.rotation % 180 ? 'y' : 'x') as 'x' | 'y',
    x: String(d.start.x),
    y: String(d.start.y),
    width: String(d.width),
    depth: String(d.depth),
    levels: String(d.levels),
    perLevel: String(d.perLevel),
  });
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF((s) => ({ ...s, [k]: e.target.value }));
  const n = (s: string) => Number(s.replace(',', '.'));

  const plan = useMemo(() => {
    const count = Math.floor(n(f.count));
    if (!(count >= 1 && count <= 100)) return { error: 'Кількість: 1–100' };
    if (!(n(f.step) > 0) || !(n(f.width) > 0) || !(n(f.depth) > 0)) return { error: 'Крок, ширина й глибина мають бути більше нуля' };
    const levels = Math.floor(n(f.levels));
    const per = Math.floor(n(f.perLevel));
    if (isRack && !(levels >= 1 && levels <= 30 && per >= 1 && per <= 60)) return { error: 'Рівнів 1–30, позицій 1–60' };
    if (!f.firstCode.trim()) return { error: isRack ? 'Вкажіть код першого стелажа' : 'Вкажіть код першого місця' };
    const storage = props.zones.filter((z) => z.type === 'storage');
    const room = { x: 0, y: 0, width: props.warehouse.layout_width_m, height: props.warehouse.layout_height_m };
    const existing = props.obstacles.map((o) => ({ label: o.label, rect: o.rect }));
    const taken = new Set(props.takenCodes.map((c) => c.toUpperCase()));
    const spots = rackRow({ firstCode: f.firstCode.trim(), count, step: n(f.step), axis: f.axis, start: { x: n(f.x), y: n(f.y) } });
    const items: RowItem[] = [];
    for (const it of spots) {
      const geom = { x: it.x, y: it.y, width: n(f.width), depth: n(f.depth) };
      const fp = rackFootprint({ ...geom, rotation: d.rotation });
      if (!contains(room, fp)) return { error: `${it.code} виходить за межі приміщення` };
      const zone = zoneAt(storage, fp);
      if (!zone) return { error: `${it.code} опиняється поза зоною зберігання` };
      if (taken.has(it.code.toUpperCase())) return { error: `Код ${it.code} уже зайнятий` };
      const hit = existing.find((e) => overlaps(e.rect, fp));
      if (hit) return { error: `${it.code} перетинається з ${hit.label}` };
      existing.push({ label: it.code, rect: fp });
      items.push({ zone_id: zone.id, code: it.code, ...geom });
    }
    return { row: { items, levels, perLevel: per }, last: spots[spots.length - 1]!.code };
  }, [f, props.zones, props.obstacles, props.takenCodes, props.warehouse, d.rotation, isRack]);

  return (
    <Dialog open title={isRack ? 'Ряд стелажів' : 'Ряд місць без стелажів'} onClose={props.onClose}>
      <div className="stack">
        <div className="row">
          <Field label="Код першого">
            <input value={f.firstCode} onChange={set('firstCode')} size={8} />
          </Field>
          <Field label="Кількість">
            <input inputMode="numeric" value={f.count} onChange={set('count')} size={4} />
          </Field>
          <Field label="Уздовж осі">
            <select value={f.axis} onChange={(e) => setF((s) => ({ ...s, axis: e.target.value as 'x' | 'y' }))}>
              <option value="x">X (праворуч)</option>
              <option value="y">Y (униз)</option>
            </select>
          </Field>
          <Field label="Крок, м">
            <input inputMode="decimal" value={f.step} onChange={set('step')} size={5} />
          </Field>
        </div>
        <div className="row">
          <Field label="Початок X, м">
            <input inputMode="decimal" value={f.x} onChange={set('x')} size={5} />
          </Field>
          <Field label="Початок Y, м">
            <input inputMode="decimal" value={f.y} onChange={set('y')} size={5} />
          </Field>
          <Field label="Ширина, м">
            <input inputMode="decimal" value={f.width} onChange={set('width')} size={5} />
          </Field>
          <Field label="Глибина, м">
            <input inputMode="decimal" value={f.depth} onChange={set('depth')} size={5} />
          </Field>
        </div>
        {isRack ? (
          <div className="row">
            <Field label="Рівнів">
              <input inputMode="numeric" value={f.levels} onChange={set('levels')} size={4} />
            </Field>
            <Field label="Позицій на рівні">
              <input inputMode="numeric" value={f.perLevel} onChange={set('perLevel')} size={4} />
            </Field>
          </div>
        ) : null}
        {'error' in plan ? (
          <Notice kind="warning">{plan.error}</Notice>
        ) : (
          <Notice>
            {isRack
              ? `Буде створено стелажів: ${plan.row.items.length} (${f.firstCode.trim()} … ${plan.last}), по ${plan.row.levels * plan.row.perLevel} комірок. Поворот і шаблон кодів — як у вихідного стелажа.`
              : `Буде створено місць: ${plan.row.items.length} (${f.firstCode.trim()} … ${plan.last}).`}
          </Notice>
        )}
        <div className="dialog-footer">
          <Button type="button" onClick={props.onClose}>
            Скасувати
          </Button>
          <Button variant="primary" disabled={props.busy || 'error' in plan} onClick={() => plan.row && props.onCreate(plan.row)}>
            Створити
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
