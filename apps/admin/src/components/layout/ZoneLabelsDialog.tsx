'use client';

import { useState } from 'react';
import { ZoneChecks, type ZoneOption } from '@/components/ZoneChecks';
import { Button, Dialog, Notice } from '@/components/ui';

/** Друк етикеток складу: які зони. Спершу вибрано зберігання — цього досить для щоденної роботи. */
export function ZoneLabelsDialog({
  warehouseCode,
  zones,
  busy,
  onClose,
  onPrint,
}: {
  warehouseCode: string;
  zones: ZoneOption[];
  busy: boolean;
  onClose(): void;
  onPrint(zoneIds: Set<string>): void;
}) {
  const [chosen, setChosen] = useState(() => new Set(zones.filter((z) => z.type === 'storage').map((z) => z.key)));
  const total = zones.reduce((sum, z) => sum + (chosen.has(z.key) ? z.count : 0), 0);

  function toggle(zone: ZoneOption) {
    const next = new Set(chosen);
    if (!next.delete(zone.key)) next.add(zone.key);
    setChosen(next);
  }

  return (
    <Dialog open title={`Етикетки складу ${warehouseCode}`} onClose={onClose}>
      <div className="stack">
        {zones.some((z) => z.type === 'storage') ? null : <Notice>На складі ще немає поличок і місць зберігання.</Notice>}
        <ZoneChecks zones={zones} isChecked={(z) => chosen.has(z.key)} onToggle={toggle} />
        <div className="dialog-footer">
          <span className="muted" style={{ marginRight: 'auto', alignSelf: 'center' }}>
            Етикеток: {total}
          </span>
          <Button type="button" onClick={onClose}>
            Скасувати
          </Button>
          <Button variant="primary" disabled={busy || total === 0} onClick={() => onPrint(chosen)}>
            Завантажити PDF
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
