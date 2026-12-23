// Геометрія і правила плану складу (редактор лейауту в адмінці). Без залежностей від платформи:
// ті самі функції тестуються в Node, а binCode звіряється з однойменною функцією бази.

export type Rotation = 0 | 90 | 180 | 270;

export interface RackGeometry {
  x: number;
  y: number;
  width: number;
  depth: number;
  rotation: Rotation;
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export const DEFAULT_BIN_PATTERN = '{rack}-{level}-{pos}';

/** Код комірки за шаблоном: {rack}, {level}, {pos}; {level:2} — з нулями до двох знаків. Як public.bin_code. */
export function binCode(pattern: string, rack: string, level: number, pos: number): string {
  return pattern
    .split('{rack}')
    .join(rack)
    .replace(/\{level(?::(\d))?\}/g, (_, w: string | undefined) => String(level).padStart(w ? Number(w) : 1, '0'))
    .replace(/\{pos(?::(\d))?\}/g, (_, w: string | undefined) => String(pos).padStart(w ? Number(w) : 1, '0'));
}

/** Шаблон має розрізняти комірки стелажа, інакше коди збігатимуться. */
export function validateBinPattern(pattern: string): string | null {
  if (!pattern.trim()) return 'Шаблон порожній';
  if (pattern.length > 40) return 'Шаблон довший за 40 символів';
  if (!/\{level(:\d)?\}/.test(pattern) || !/\{pos(:\d)?\}/.test(pattern)) return 'Шаблон має містити {level} і {pos}';
  if (!pattern.includes('{rack}')) return 'Без {rack} коди різних стелажів збігатимуться';
  return null;
}

/** A-03 → A-04, A-09 → A-10, R7 → R8, B-01-L → B-02-L (останнє число в коді); без числа — додається «-2». */
export function nextRackCode(code: string, step = 1): string {
  const m = code.match(/^(.*?)(\d+)(\D*)$/);
  if (!m) return `${code}-${1 + step}`;
  const [, head, digits, tail] = m as unknown as [string, string, string, string];
  return `${head}${String(Number(digits) + step).padStart(digits.length, '0')}${tail}`;
}

/** Прямокутник, який стелаж займає на плані: при 90/270 ширина й глибина міняються місцями. */
export function rackFootprint(r: RackGeometry): Rect {
  const turned = r.rotation === 90 || r.rotation === 270;
  return { x: r.x, y: r.y, width: turned ? r.depth : r.width, height: turned ? r.width : r.depth };
}

/** Фронт стелажа (звідки беруть товар) — сторона прямокутника на плані. */
export function rackFront(rotation: Rotation): 'bottom' | 'left' | 'top' | 'right' {
  return ({ 0: 'bottom', 90: 'left', 180: 'top', 270: 'right' } as const)[rotation];
}

export const rotate = (r: Rotation, dir: 1 | -1): Rotation => (((r + dir * 90) % 360) + 360) % 360 as Rotation;

export function snap(value: number, step: number): number {
  return Math.round(value / step) * step;
}

/** Округлення до сантиметра, щоб 0.1 + 0.2 не давало 0.30000000000000004 в базі. */
export const cm = (v: number) => Math.round(v * 100) / 100;

export function contains(outer: Rect, inner: Rect, eps = 0.01): boolean {
  return (
    inner.x >= outer.x - eps &&
    inner.y >= outer.y - eps &&
    inner.x + inner.width <= outer.x + outer.width + eps &&
    inner.y + inner.height <= outer.y + outer.height + eps
  );
}

export function overlaps(a: Rect, b: Rect, eps = 0.01): boolean {
  return a.x < b.x + b.width - eps && b.x < a.x + a.width - eps && a.y < b.y + b.height - eps && b.y < a.y + a.height - eps;
}

/** Зона, якій належить стелаж: та, у якій лежить центр його прямокутника (найменша, якщо зони вкладені). */
export function zoneAt<Z extends Rect>(zones: Z[], r: Rect): Z | undefined {
  const cx = r.x + r.width / 2;
  const cy = r.y + r.height / 2;
  return zones
    .filter((z) => z.width > 0 && z.height > 0 && cx >= z.x && cx <= z.x + z.width && cy >= z.y && cy <= z.y + z.height)
    .sort((a, b) => a.width * a.height - b.width * b.height)[0];
}

export interface RackRowSpec {
  firstCode: string;
  count: number;
  /** Крок між лівими (верхніми) краями сусідніх стелажів, м. */
  step: number;
  axis: 'x' | 'y';
  start: { x: number; y: number };
}

/** Ряд стелажів: «10 стелажів уздовж осі X із кроком 1,2 м» — коди й позиції. */
export function rackRow(spec: RackRowSpec): Array<{ code: string; x: number; y: number }> {
  return Array.from({ length: spec.count }, (_, i) => ({
    code: i === 0 ? spec.firstCode : nextRackCode(spec.firstCode, i),
    x: cm(spec.start.x + (spec.axis === 'x' ? i * spec.step : 0)),
    y: cm(spec.start.y + (spec.axis === 'y' ? i * spec.step : 0)),
  }));
}

export type Fill = 'empty' | 'partial' | 'full';

/** Заповненість стелажа за часткою комірок, де щось лежить (місткості комірок у моделі немає). */
export function rackFill(activeBins: number, occupiedBins: number): Fill {
  if (occupiedBins <= 0 || activeBins === 0) return 'empty';
  return occupiedBins >= activeBins ? 'full' : 'partial';
}

/**
 * Перше вільне місце розміром size усередині area, що не перетинає obstacles: обхід сітки з кроком step
 * зліва направо, згори вниз. undefined — місця немає.
 */
export function findFreeSpot(area: Rect, size: { width: number; height: number }, obstacles: Rect[], step = 0.5): { x: number; y: number } | undefined {
  for (let y = area.y; y + size.height <= area.y + area.height + 1e-9; y = cm(y + step)) {
    for (let x = area.x; x + size.width <= area.x + area.width + 1e-9; x = cm(x + step)) {
      const candidate = { x: cm(x), y: cm(y), width: size.width, height: size.height };
      if (!obstacles.some((o) => overlaps(o, candidate))) return { x: candidate.x, y: candidate.y };
    }
  }
  return undefined;
}

/** Перший код за зразком, якого ще немає серед taken: A-03 зайнятий → A-04 → A-05… */
export function freeCode(start: string, taken: Iterable<string>): string {
  const set = new Set([...taken].map((c) => c.toUpperCase()));
  let code = start;
  for (let i = 0; set.has(code.toUpperCase()) && i < 10_000; i++) code = nextRackCode(code);
  return code;
}
