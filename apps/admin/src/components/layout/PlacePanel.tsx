'use client';

import { useState } from 'react';
import { Button, Field, Notice } from '@/components/ui';
import type { FloorPlace } from '@/lib/layout-data';

/** Місце без стелажа: код, розмір, етикетка. Вміст показує BinDetails поруч. */
export function PlacePanel(props: {
  place: FloorPlace;
  zoneName: string;
  occupied: boolean;
  editable: boolean;
  busy: boolean;
  onSave(patch: { code: string; width: number; height: number }): void;
  onRow(): void;
  onPrint(): void;
  onDelete(): void;
}) {
  const { place } = props;
  const [code, setCode] = useState(place.code);
  const [width, setWidth] = useState(String(place.width));
  const [height, setHeight] = useState(String(place.height));
  const [hint, setHint] = useState<string>();
  const n = (s: string) => Number(s.replace(',', '.'));
  const dirty = code.trim() !== place.code || n(width) !== place.width || n(height) !== place.height;

  function save() {
    setHint(undefined);
    if (!code.trim()) return setHint('Вкажіть код місця');
    if (!(n(width) > 0 && n(height) > 0)) return setHint('Ширина й глибина мають бути більше нуля');
    props.onSave({ code: code.trim(), width: n(width), height: n(height) });
  }

  return (
    <section className="panel stack">
      <h2 style={{ margin: 0 }}>Місце {place.code}</h2>
      <dl className="kv">
        <dt>Зона</dt>
        <dd>{props.zoneName}</dd>
        <dt>На плані</dt>
        <dd>
          {place.width} × {place.height} м, без стелажа
        </dd>
      </dl>
      {props.editable ? (
        <div className="row">
          <Field label="Код">
            <input value={code} onChange={(e) => setCode(e.target.value)} size={8} maxLength={40} />
          </Field>
          <Field label="Ширина, м">
            <input inputMode="decimal" value={width} onChange={(e) => setWidth(e.target.value)} size={5} />
          </Field>
          <Field label="Глибина, м">
            <input inputMode="decimal" value={height} onChange={(e) => setHeight(e.target.value)} size={5} />
          </Field>
        </div>
      ) : null}
      {hint ? <Notice kind="warning">{hint}</Notice> : null}
      <div className="row">
        {props.editable ? (
          <Button variant="primary" disabled={!dirty || props.busy} onClick={save}>
            Зберегти
          </Button>
        ) : null}
        <Button onClick={props.onPrint} disabled={props.busy}>
          Етикетка PDF
        </Button>
        {props.editable ? (
          <>
            <Button onClick={props.onRow} disabled={props.busy || dirty} title={dirty ? 'Спершу збережіть зміни' : undefined}>
              Ряд…
            </Button>
            <Button variant="danger" onClick={props.onDelete} disabled={props.busy || props.occupied} title={props.occupied ? 'Спершу перемістіть товар із цього місця' : undefined}>
              Видалити
            </Button>
          </>
        ) : null}
      </div>
    </section>
  );
}
