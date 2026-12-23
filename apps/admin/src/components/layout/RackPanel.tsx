'use client';

import { useMemo, useState } from 'react';
import { rotate, validateBinPattern, type Rotation } from '@wms/core';
import { Button, Field, Notice } from '@/components/ui';
import type { Bin, Rack, RackPayload, RackStats } from '@/lib/layout-data';
import { RackScheme, schemeCells, type SchemeCell } from './RackScheme';

interface Props {
  rack: Rack;
  zoneName: string;
  bins: Bin[];
  stats: RackStats;
  qtyByBin: Map<string, number>;
  foundBins: Set<string>;
  editable: boolean;
  busy: boolean;
  selectedBin?: string;
  onSave(p: RackPayload): void;
  onCopy(): void;
  onRow(): void;
  onDelete(): void;
  onPrint(): void;
  onSelectBin(binId: string): void;
}

const ROTATION_NAMES: Record<Rotation, string> = { 0: 'фронт униз', 90: 'фронт ліворуч', 180: 'фронт угору', 270: 'фронт праворуч' };

export function RackPanel(p: Props) {
  const { rack } = p;
  const initialDisabled = useMemo(
    () => new Set(p.bins.filter((b) => !b.is_active && b.level! <= rack.levels_count && b.position! <= rack.bins_per_level).map((b) => `${b.level}:${b.position}`)),
    [p.bins, rack],
  );
  const [code, setCode] = useState(rack.code);
  const [width, setWidth] = useState(String(rack.width));
  const [depth, setDepth] = useState(String(rack.depth));
  const [levels, setLevels] = useState(String(rack.levels_count));
  const [per, setPer] = useState(String(rack.bins_per_level));
  const [pattern, setPattern] = useState(rack.bin_code_pattern);
  const [rotation, setRotation] = useState<Rotation>(rack.rotation);
  const [disabled, setDisabled] = useState(initialDisabled);
  const [hint, setHint] = useState<string>();

  const n = (s: string) => Number(s.replace(',', '.'));
  const levelsN = Math.floor(n(levels));
  const perN = Math.floor(n(per));
  const gridOk = levelsN >= 1 && levelsN <= 30 && perN >= 1 && perN <= 60;
  const patternError = validateBinPattern(pattern);
  const rows = useMemo(
    () =>
      schemeCells({
        rackCode: p.editable ? code.trim() || rack.code : rack.code,
        pattern: p.editable && !patternError ? pattern : rack.bin_code_pattern,
        levels: p.editable && gridOk ? levelsN : rack.levels_count,
        perLevel: p.editable && gridOk ? perN : rack.bins_per_level,
        bins: p.bins,
        disabled: p.editable ? disabled : initialDisabled,
        qtyByBin: p.qtyByBin,
        foundBins: p.foundBins,
      }),
    [p.editable, code, pattern, patternError, levelsN, perN, gridOk, p.bins, disabled, initialDisabled, p.qtyByBin, p.foundBins, rack],
  );

  const dirty =
    code.trim() !== rack.code ||
    n(width) !== rack.width ||
    n(depth) !== rack.depth ||
    levelsN !== rack.levels_count ||
    perN !== rack.bins_per_level ||
    pattern !== rack.bin_code_pattern ||
    rotation !== rack.rotation ||
    disabled.size !== initialDisabled.size ||
    [...disabled].some((k) => !initialDisabled.has(k));

  function onCell(c: SchemeCell) {
    setHint(undefined);
    if (!p.editable) {
      if (c.bin) p.onSelectBin(c.bin.id);
      return;
    }
    const key = `${c.level}:${c.position}`;
    if (c.enabled && c.qty !== 0) {
      setHint(`Комірка ${c.code} має залишок ${c.qty}: її не можна вимкнути, поки товар не переміщено.`);
      return;
    }
    setDisabled((s) => {
      const next = new Set(s);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  function save() {
    setHint(undefined);
    if (!code.trim()) return setHint('Вкажіть код стелажа');
    if (!(n(width) > 0 && n(depth) > 0)) return setHint('Ширина й глибина мають бути більше нуля');
    if (!gridOk) return setHint('Рівнів 1–30, позицій на рівні 1–60');
    if (patternError) return setHint(patternError);
    p.onSave({
      id: rack.id,
      warehouse_id: rack.warehouse_id,
      zone_id: rack.zone_id,
      code: code.trim(),
      x: rack.x,
      y: rack.y,
      rotation,
      width: n(width),
      depth: n(depth),
      levels_count: levelsN,
      bins_per_level: perN,
      bin_code_pattern: pattern,
      disabled: [...disabled].map((k) => {
        const [level, position] = k.split(':').map(Number);
        return { level: level!, position: position! };
      }).filter((d) => d.level <= levelsN && d.position <= perN),
    });
  }

  return (
    <section className="panel stack">
      <h2 style={{ margin: 0 }}>Стелаж {rack.code}</h2>
      <dl className="kv">
        <dt>Зона</dt>
        <dd>{p.zoneName}</dd>
        <dt>Комірок</dt>
        <dd>
          {p.stats.active} активних, з товаром {p.stats.occupied}
        </dd>
        <dt>Мітка</dt>
        <dd className="mono">R:{rack.label}</dd>
      </dl>

      {p.editable ? (
        <>
          <div className="row">
            <Field label="Код">
              <input value={code} onChange={(e) => setCode(e.target.value)} size={8} />
            </Field>
            <Field label="Ширина, м">
              <input inputMode="decimal" value={width} onChange={(e) => setWidth(e.target.value)} size={5} />
            </Field>
            <Field label="Глибина, м">
              <input inputMode="decimal" value={depth} onChange={(e) => setDepth(e.target.value)} size={5} />
            </Field>
          </div>
          <div className="row">
            <Field label="Рівнів">
              <input inputMode="numeric" value={levels} onChange={(e) => setLevels(e.target.value)} size={4} />
            </Field>
            <Field label="Позицій на рівні">
              <input inputMode="numeric" value={per} onChange={(e) => setPer(e.target.value)} size={4} />
            </Field>
            <Field label="Поворот">
              <div className="row" style={{ gap: '0.25rem', alignItems: 'center' }}>
                <Button type="button" onClick={() => setRotation(rotate(rotation, -1))} aria-label="Повернути проти годинникової">
                  ⟲
                </Button>
                <Button type="button" onClick={() => setRotation(rotate(rotation, 1))} aria-label="Повернути за годинниковою">
                  ⟳
                </Button>
              </div>
            </Field>
          </div>
          <span className="field-hint">
            {ROTATION_NAMES[rotation]}; на плані займає {rotation % 180 ? `${depth} × ${width}` : `${width} × ${depth}`} м
          </span>
          <Field label="Шаблон кодів комірок" hint="{rack}, {level}, {pos}; {pos:2} — з нулями. Змінює лише текст, QR лишаються дійсними.">
            <input value={pattern} onChange={(e) => setPattern(e.target.value)} className="mono" />
          </Field>
          {patternError ? <span className="field-hint" style={{ color: 'var(--danger)' }}>{patternError}</span> : null}
        </>
      ) : null}

      <div>
        <div className="field-label" style={{ marginBottom: 4 }}>
          {p.editable ? 'Схема: клік вимикає або вмикає комірку' : 'Схема: клік показує вміст комірки'}
        </div>
        <RackScheme rows={rows} editable={p.editable} selectedBin={p.selectedBin} onCell={onCell} />
        <div className="legend" style={{ marginTop: 6 }}>
          <span>
            <i style={{ background: '#f6d58b' }} />з товаром
          </span>
          <span>
            <i style={{ background: '#e3e6eb' }} />вимкнена
          </span>
          <span>знизу — рівень 1</span>
        </div>
      </div>
      {hint ? <Notice kind="warning">{hint}</Notice> : null}

      <div className="row">
        {p.editable ? (
          <Button variant="primary" disabled={!dirty || p.busy} onClick={save}>
            Зберегти
          </Button>
        ) : null}
        <Button onClick={p.onPrint} disabled={p.busy}>
          Етикетки PDF
        </Button>
        {p.editable ? (
          <>
            <Button onClick={p.onCopy} disabled={p.busy || dirty} title={dirty ? 'Спершу збережіть зміни' : undefined}>
              Копіювати
            </Button>
            <Button onClick={p.onRow} disabled={p.busy || dirty}>
              Ряд…
            </Button>
            <Button variant="danger" onClick={p.onDelete} disabled={p.busy}>
              Видалити
            </Button>
          </>
        ) : null}
      </div>
    </section>
  );
}
