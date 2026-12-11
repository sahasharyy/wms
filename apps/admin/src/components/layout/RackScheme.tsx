'use client';

import { binCode } from '@wms/core';
import type { Bin } from '@/lib/layout-data';

export interface SchemeCell {
  level: number;
  position: number;
  code: string;
  bin?: Bin;
  enabled: boolean;
  qty: number;
  found: boolean;
}

/** Клітинки схеми стелажа: верхній рівень зверху, як дивиться комірник. */
export function schemeCells(opts: {
  rackCode: string;
  pattern: string;
  levels: number;
  perLevel: number;
  bins: Bin[];
  disabled: Set<string>;
  qtyByBin: Map<string, number>;
  foundBins: Set<string>;
}): SchemeCell[][] {
  const byCell = new Map(opts.bins.map((b) => [`${b.level}:${b.position}`, b]));
  const rows: SchemeCell[][] = [];
  for (let level = opts.levels; level >= 1; level--) {
    const row: SchemeCell[] = [];
    for (let position = 1; position <= opts.perLevel; position++) {
      const bin = byCell.get(`${level}:${position}`);
      row.push({
        level,
        position,
        code: binCode(opts.pattern, opts.rackCode, level, position),
        bin,
        enabled: !opts.disabled.has(`${level}:${position}`),
        qty: bin ? (opts.qtyByBin.get(bin.id) ?? 0) : 0,
        found: bin ? opts.foundBins.has(bin.id) : false,
      });
    }
    rows.push(row);
  }
  return rows;
}

export function RackScheme({
  rows,
  editable,
  selectedBin,
  onCell,
}: {
  rows: SchemeCell[][];
  editable: boolean;
  selectedBin?: string;
  onCell(cell: SchemeCell): void;
}) {
  return (
    <div className="scheme" role="grid" aria-label="Схема стелажа">
      {rows.map((row) => (
        <div className="scheme-row" role="row" key={row[0]!.level}>
          <span className="scheme-level">{row[0]!.level}</span>
          {row.map((c) => {
            const cls = [
              'scheme-cell',
              !c.enabled && 'off',
              c.qty !== 0 && 'stocked',
              c.found && 'found',
              c.bin && c.bin.id === selectedBin && 'selected',
            ]
              .filter(Boolean)
              .join(' ');
            const title = `${c.code}${c.enabled ? '' : ' — вимкнена'}${c.qty ? ` — залишок ${c.qty}` : ''}`;
            return (
              <button type="button" role="gridcell" key={c.position} className={cls} title={title} aria-label={title} onClick={() => onCell(c)} disabled={!editable && !c.bin}>
                {c.position}
              </button>
            );
          })}
        </div>
      ))}
    </div>
  );
}
