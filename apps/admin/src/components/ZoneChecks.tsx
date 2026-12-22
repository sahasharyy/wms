import { ZONE_TYPE_NAMES, type ZoneType } from '@/lib/layout-data';

export interface ZoneOption {
  /** Ключ вибору: id або код зони. */
  key: string;
  code: string;
  type: ZoneType;
  /** Скільки етикеток дасть зона. */
  count: number;
}

const TYPE_ORDER: ZoneType[] = ['storage', 'receiving', 'shipping', 'defect'];

/** Зони, які є що друкувати: зберігання, далі службові. «В дорозі» — не місце на складі, коду не потребує. */
export function printableZones<T extends ZoneOption>(zones: T[]): T[] {
  return zones
    .filter((z) => z.count > 0 && z.type !== 'transit')
    .sort((a, b) => TYPE_ORDER.indexOf(a.type) - TYPE_ORDER.indexOf(b.type) || a.code.localeCompare(b.code, 'uk', { numeric: true }));
}

/** Окрема галочка на кожну зону складу. */
export function ZoneChecks<T extends ZoneOption>({ zones, isChecked, onToggle }: { zones: T[]; isChecked(zone: T): boolean; onToggle(zone: T): void }) {
  return (
    <fieldset className="stack" style={{ gap: '0.5rem', border: 0, margin: 0, padding: 0 }}>
      <legend style={{ padding: 0, marginBottom: '0.5rem' }}>Зони</legend>
      {zones.map((z) => (
        <label key={z.key}>
          <input type="checkbox" checked={isChecked(z)} onChange={() => onToggle(z)} /> {z.code} · {ZONE_TYPE_NAMES[z.type]} <span className="muted">({z.count})</span>
        </label>
      ))}
    </fieldset>
  );
}
