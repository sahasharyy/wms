'use client';

import { useState } from 'react';
import { Button, Field } from '@/components/ui';
import { ZONE_TYPE_NAMES, type Zone } from '@/lib/layout-data';

export function ZonePanel(props: {
  zone: Zone;
  racks: number;
  places: number;
  editable: boolean;
  busy: boolean;
  onRename(code: string, name: string): void;
  onDelete(): void;
}) {
  const { zone } = props;
  const [code, setCode] = useState(zone.code);
  const [name, setName] = useState(zone.name);
  const storage = zone.type === 'storage';
  return (
    <section className="panel stack">
      <h2 style={{ margin: 0 }}>
        Зона {zone.code} · {zone.name}
      </h2>
      <dl className="kv">
        <dt>Тип</dt>
        <dd>{ZONE_TYPE_NAMES[zone.type]}</dd>
        <dt>На плані</dt>
        <dd>
          {zone.width} × {zone.height} м, кут ({zone.x}; {zone.y})
        </dd>
        {storage ? (
          <>
            <dt>Стелажів</dt>
            <dd>{props.racks}</dd>
            <dt>Місць без стелажів</dt>
            <dd>{props.places}</dd>
          </>
        ) : null}
      </dl>
      {props.editable ? (
        <>
          <span className="field-hint">Перетягніть зону або її кути на плані; зона має вміщати свої стелажі й місця.</span>
          {storage ? (
            <div className="row">
              <Field label="Код">
                <input value={code} onChange={(e) => setCode(e.target.value)} size={6} />
              </Field>
              <Field label="Назва">
                <input value={name} onChange={(e) => setName(e.target.value)} />
              </Field>
            </div>
          ) : (
            <span className="field-hint">Службова зона: код, назва й тип задані системою.</span>
          )}
          <div className="row">
            {storage ? (
              <>
                <Button variant="primary" disabled={props.busy || (code.trim() === zone.code && name.trim() === zone.name)} onClick={() => props.onRename(code.trim(), name.trim())}>
                  Зберегти
                </Button>
                <Button variant="danger" disabled={props.busy || props.racks + props.places > 0} title={props.racks + props.places ? 'Спершу видаліть або перенесіть стелажі й місця' : undefined} onClick={props.onDelete}>
                  Видалити зону
                </Button>
              </>
            ) : null}
          </div>
        </>
      ) : null}
    </section>
  );
}
