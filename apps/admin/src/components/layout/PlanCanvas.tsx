'use client';

// План складу згори на Konva. Шар масштабується так, що одиниця координат = 1 метр: позиції зон і
// стелажів з бази малюються як є, прилипання до сітки рахується в метрах, а товщина ліній не
// масштабується (strokeScaleEnabled = false).

import type Konva from 'konva';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Group, Layer, Line, Rect, Stage, Text, Transformer } from 'react-konva';
import { cm, rackFill, rackFootprint, rackFront, snap, type Fill, type Rect as Box } from '@wms/core';
import type { FloorPlace, Rack, RackStats, Zone, ZoneType } from '@/lib/layout-data';

export type Selection = { kind: 'rack' | 'zone' | 'place'; id: string } | null;

interface Props {
  width: number;
  height: number;
  zones: Zone[];
  racks: Rack[];
  places: FloorPlace[];
  stats: Map<string, RackStats>;
  searching: boolean;
  selection: Selection;
  editable: boolean;
  gridStep: number;
  onSelect(s: Selection): void;
  onRackMove(id: string, x: number, y: number): void;
  onPlaceMove(id: string, x: number, y: number): void;
  onZoneChange(id: string, rect: { x: number; y: number; width: number; height: number }): void;
}

const ZONE_COLORS: Record<ZoneType, { fill: string; stroke: string }> = {
  storage: { fill: '#eef3fb', stroke: '#9db3d8' },
  receiving: { fill: '#e7f5ec', stroke: '#8cc9a2' },
  shipping: { fill: '#fff3e0', stroke: '#e6b873' },
  defect: { fill: '#fdecea', stroke: '#e8a39b' },
  transit: { fill: '#f1ecfb', stroke: '#b9a6e3' },
};

import { FILL_LEGEND } from './legend';

export const FILL_COLORS: Record<Fill, string> = { empty: FILL_LEGEND[0]!.color, partial: FILL_LEGEND[1]!.color, full: FILL_LEGEND[2]!.color };

export default function PlanCanvas(props: Props) {
  const { width: W, height: H, zones, racks, places, stats, searching, selection, editable, gridStep } = props;
  const wrapRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<Konva.Stage>(null);
  const zoneRefs = useRef(new Map<string, Konva.Rect>());
  const trRef = useRef<Konva.Transformer>(null);
  const [size, setSize] = useState({ w: 800, h: 600 });
  const [view, setView] = useState<{ scale: number; x: number; y: number } | null>(null);

  // Розмір полотна = розмір контейнера.
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setSize({ w: Math.max(200, e!.contentRect.width), h: Math.max(200, e!.contentRect.height) }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const fit = useMemo(() => {
    const pad = 32;
    const scale = Math.min((size.w - 2 * pad) / W, (size.h - 2 * pad) / H);
    return { scale, x: (size.w - W * scale) / 2, y: (size.h - H * scale) / 2 };
  }, [size, W, H]);
  const v = view ?? fit;

  // Трансформер — лише на вибраній зоні в режимі редагування.
  useEffect(() => {
    const tr = trRef.current;
    if (!tr) return;
    const node = editable && selection?.kind === 'zone' ? zoneRefs.current.get(selection.id) : undefined;
    tr.nodes(node ? [node] : []);
    tr.getLayer()?.batchDraw();
  }, [selection, editable, zones]);

  function zoomAt(factor: number, point = { x: size.w / 2, y: size.h / 2 }) {
    const scale = Math.min(fit.scale * 20, Math.max(fit.scale * 0.5, v.scale * factor));
    const mx = (point.x - v.x) / v.scale;
    const my = (point.y - v.y) / v.scale;
    setView({ scale, x: point.x - mx * scale, y: point.y - my * scale });
  }

  const gridLines = useMemo(() => {
    const lines: Array<{ pts: number[]; major: boolean }> = [];
    for (let x = 0; x <= W + 1e-9; x += 1) lines.push({ pts: [x, 0, x, H], major: Math.round(x) % 5 === 0 });
    for (let y = 0; y <= H + 1e-9; y += 1) lines.push({ pts: [0, y, W, y], major: Math.round(y) % 5 === 0 });
    return lines;
  }, [W, H]);

  const font = Math.max(0.25, Math.min(0.5, 14 / v.scale));
  const placed = zones.filter((z) => z.width > 0 && z.height > 0);

  /** Вибір і перетягування стелажа чи місця: прилипання до сітки в межах приміщення. */
  const itemHandlers = (item: NonNullable<Selection>, box: Box, onMove: (id: string, x: number, y: number) => void) => ({
    onMouseDown: (e: Konva.KonvaEventObject<MouseEvent>) => {
      e.cancelBubble = true;
      props.onSelect(item);
    },
    onTap: (e: Konva.KonvaEventObject<Event>) => {
      e.cancelBubble = true;
      props.onSelect(item);
    },
    onDragMove: (e: Konva.KonvaEventObject<DragEvent>) => {
      const n = e.target;
      n.x(Math.min(W - box.width, Math.max(0, snap(n.x(), gridStep))));
      n.y(Math.min(H - box.height, Math.max(0, snap(n.y(), gridStep))));
    },
    onDragEnd: (e: Konva.KonvaEventObject<DragEvent>) => {
      const x = cm(e.target.x());
      const y = cm(e.target.y());
      // Вузол повертаємо на місце з даних: якщо зміну прийнято, нові x/y прийдуть пропсами.
      e.target.position({ x: box.x, y: box.y });
      onMove(item.id, x, y);
    },
    onMouseEnter: (e: Konva.KonvaEventObject<MouseEvent>) => {
      const c = e.target.getStage()?.container();
      if (c) c.style.cursor = editable ? 'move' : 'pointer';
    },
    onMouseLeave: (e: Konva.KonvaEventObject<MouseEvent>) => {
      const c = e.target.getStage()?.container();
      if (c) c.style.cursor = '';
    },
  });

  return (
    <div ref={wrapRef} className="plan-canvas">
      <div className="plan-zoom">
        <button type="button" className="btn" onClick={() => zoomAt(1.25)} aria-label="Збільшити">
          +
        </button>
        <button type="button" className="btn" onClick={() => zoomAt(0.8)} aria-label="Зменшити">
          −
        </button>
        <button type="button" className="btn" onClick={() => setView(null)}>
          Увесь склад
        </button>
      </div>
      <Stage
        ref={stageRef}
        width={size.w}
        height={size.h}
        draggable
        x={v.x}
        y={v.y}
        onDragEnd={(e) => {
          if (e.target === stageRef.current) setView({ scale: v.scale, x: e.target.x(), y: e.target.y() });
        }}
        onWheel={(e) => {
          e.evt.preventDefault();
          const p = stageRef.current?.getPointerPosition();
          if (p) zoomAt(e.evt.deltaY < 0 ? 1.1 : 1 / 1.1, p);
        }}
        onMouseDown={(e) => {
          if (e.target === stageRef.current || e.target.name() === 'floor') props.onSelect(null);
        }}
        onTap={(e) => {
          if (e.target === stageRef.current || e.target.name() === 'floor') props.onSelect(null);
        }}
      >
        <Layer scaleX={v.scale} scaleY={v.scale}>
          <Rect name="floor" x={0} y={0} width={W} height={H} fill="#ffffff" stroke="#18202d" strokeWidth={2} strokeScaleEnabled={false} />
          {gridLines.map((l, i) => (
            <Line key={i} points={l.pts} stroke={l.major ? '#c9d0da' : '#eceff3'} strokeWidth={1} strokeScaleEnabled={false} listening={false} />
          ))}
          {Array.from({ length: Math.floor(W / 5) + 1 }, (_, i) => (
            <Text key={`gx${i}`} x={i * 5 + 0.1} y={-font * 1.4} text={`${i * 5} м`} fontSize={font * 0.9} fill="#8a94a6" listening={false} />
          ))}

          {placed.map((z) => {
            const colors = ZONE_COLORS[z.type];
            const selected = selection?.kind === 'zone' && selection.id === z.id;
            return (
              <Group key={z.id}>
                <Rect
                  ref={(n) => {
                    if (n) zoneRefs.current.set(z.id, n);
                    else zoneRefs.current.delete(z.id);
                  }}
                  x={z.x}
                  y={z.y}
                  width={z.width}
                  height={z.height}
                  fill={colors.fill}
                  stroke={selected ? '#1f5fbf' : colors.stroke}
                  strokeWidth={selected ? 2 : 1}
                  dash={z.type === 'storage' ? undefined : [6, 4]}
                  strokeScaleEnabled={false}
                  draggable={editable && selected}
                  onMouseDown={(e) => {
                    e.cancelBubble = true;
                    props.onSelect({ kind: 'zone', id: z.id });
                  }}
                  onTap={(e) => {
                    e.cancelBubble = true;
                    props.onSelect({ kind: 'zone', id: z.id });
                  }}
                  onDragMove={(e) => {
                    e.target.x(snap(e.target.x(), gridStep));
                    e.target.y(snap(e.target.y(), gridStep));
                  }}
                  onDragEnd={(e) => {
                    const rect = { x: cm(e.target.x()), y: cm(e.target.y()), width: z.width, height: z.height };
                    e.target.position({ x: z.x, y: z.y });
                    props.onZoneChange(z.id, rect);
                  }}
                  onTransformEnd={(e) => {
                    const n = e.target;
                    const rect = {
                      x: cm(snap(n.x(), gridStep)),
                      y: cm(snap(n.y(), gridStep)),
                      width: cm(Math.max(gridStep, snap(n.width() * n.scaleX(), gridStep))),
                      height: cm(Math.max(gridStep, snap(n.height() * n.scaleY(), gridStep))),
                    };
                    n.scaleX(1);
                    n.scaleY(1);
                    n.position({ x: z.x, y: z.y });
                    props.onZoneChange(z.id, rect);
                  }}
                />
                <Text x={z.x + 0.15} y={z.y + 0.1} text={`${z.code} · ${z.name}`} fontSize={font} fill="#4a5568" listening={false} />
              </Group>
            );
          })}

          {places.map((p) => {
            const st = stats.get(p.id) ?? { active: 1, occupied: 0, found: 0 };
            const selected = selection?.kind === 'place' && selection.id === p.id;
            const found = searching && st.found > 0;
            const vertical = p.height > p.width * 1.3;
            return (
              <Group
                key={p.id}
                x={p.x}
                y={p.y}
                opacity={searching && !found ? 0.35 : 1}
                draggable={editable}
                {...itemHandlers({ kind: 'place', id: p.id }, p, props.onPlaceMove)}
              >
                <Rect
                  width={p.width}
                  height={p.height}
                  fill={editable ? '#e9edf4' : FILL_COLORS[rackFill(1, st.occupied)]}
                  stroke={found ? '#d92d20' : selected ? '#1f5fbf' : '#5d6778'}
                  strokeWidth={found || selected ? 3 : 1}
                  dash={found || selected ? undefined : [4, 3]}
                  strokeScaleEnabled={false}
                />
                <ItemLabel text={found ? `${p.code}\n${st.found}` : p.code} width={p.width} height={p.height} vertical={vertical} font={font} />
              </Group>
            );
          })}

          {racks.map((r) => {
            const fp = rackFootprint(r);
            const st = stats.get(r.id) ?? { active: 0, occupied: 0, found: 0 };
            const fill = editable ? '#d5dce7' : FILL_COLORS[rackFill(st.active, st.occupied)];
            const selected = selection?.kind === 'rack' && selection.id === r.id;
            const found = searching && st.found > 0;
            const dimmed = searching && !found;
            const front = rackFront(r.rotation);
            const frontPts =
              front === 'bottom' ? [0, fp.height, fp.width, fp.height] : front === 'top' ? [0, 0, fp.width, 0] : front === 'left' ? [0, 0, 0, fp.height] : [fp.width, 0, fp.width, fp.height];
            const vertical = fp.height > fp.width * 1.3;
            return (
              <Group
                key={r.id}
                x={r.x}
                y={r.y}
                opacity={dimmed ? 0.35 : 1}
                draggable={editable}
                {...itemHandlers({ kind: 'rack', id: r.id }, { x: r.x, y: r.y, width: fp.width, height: fp.height }, props.onRackMove)}
              >
                <Rect
                  width={fp.width}
                  height={fp.height}
                  fill={fill}
                  stroke={found ? '#d92d20' : selected ? '#1f5fbf' : '#5d6778'}
                  strokeWidth={found || selected ? 3 : 1}
                  strokeScaleEnabled={false}
                />
                <Line points={frontPts} stroke="#18202d" strokeWidth={3} strokeScaleEnabled={false} listening={false} />
                <ItemLabel text={found ? `${r.code}\n${st.found}` : r.code} width={fp.width} height={fp.height} vertical={vertical} font={font} />
              </Group>
            );
          })}
          <Transformer
            ref={trRef}
            rotateEnabled={false}
            ignoreStroke
            keepRatio={false}
            flipEnabled={false}
            boundBoxFunc={(oldBox, newBox) => (newBox.width < 10 || newBox.height < 10 ? oldBox : newBox)}
          />
        </Layer>
      </Stage>
    </div>
  );
}

/** Код стелажа або місця по центру прямокутника; на вузьких і високих — повернутий уздовж. */
function ItemLabel({ text, width, height, vertical, font }: { text: string; width: number; height: number; vertical: boolean; font: number }) {
  const along = vertical ? height : width;
  const across = vertical ? width : height;
  return (
    <Text
      width={along}
      height={across}
      x={vertical ? width : 0}
      rotation={vertical ? 90 : 0}
      text={text}
      align="center"
      verticalAlign="middle"
      fontSize={Math.min(font, across * 0.45)}
      fontStyle="bold"
      fill="#18202d"
      listening={false}
    />
  );
}
