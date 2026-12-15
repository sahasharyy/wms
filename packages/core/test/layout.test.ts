import { describe, expect, test } from 'vitest';
import { binCode, nextRackCode, rackFill, rackFootprint, rackRow, rotate, validateBinPattern, zoneAt } from '../src';

describe('layout helpers', () => {
  test('binCode placeholders and padding', () => {
    expect(binCode('{rack}-{level}-{pos}', 'A-03', 2, 4)).toBe('A-03-2-4');
    expect(binCode('{rack}.{level:2}.{pos:2}', 'B1', 3, 12)).toBe('B1.03.12');
    expect(binCode('{rack}-{level}{pos:3}', 'C', 10, 7)).toBe('C-10007');
  });

  test('pattern validation', () => {
    expect(validateBinPattern('{rack}-{level}-{pos}')).toBeNull();
    expect(validateBinPattern('{rack}-{level}')).toMatch(/\{pos\}/);
    expect(validateBinPattern('{level}-{pos}')).toMatch(/rack/);
  });

  test('nextRackCode keeps prefix, suffix and padding', () => {
    expect(['A-03', 'A-09', 'A-99', 'R7', 'B-01-L', 'X'].map((c) => nextRackCode(c))).toEqual(['A-04', 'A-10', 'A-100', 'R8', 'B-02-L', 'X-2']);
    expect(nextRackCode('A-01', 9)).toBe('A-10');
  });

  test('footprint swaps sides when turned; rotate wraps', () => {
    expect(rackFootprint({ x: 1, y: 2, width: 3, depth: 1, rotation: 90 })).toEqual({ x: 1, y: 2, width: 1, height: 3 });
    expect(rackFootprint({ x: 1, y: 2, width: 3, depth: 1, rotation: 180 })).toEqual({ x: 1, y: 2, width: 3, height: 1 });
    expect([rotate(0, -1), rotate(270, 1), rotate(90, 1)]).toEqual([270, 0, 180]);
  });

  test('zoneAt uses the rack centre and prefers the smallest zone', () => {
    const big = { id: 'big', x: 0, y: 0, width: 20, height: 20 };
    const small = { id: 'small', x: 5, y: 5, width: 4, height: 4 };
    const hidden = { id: 'unplaced', x: 0, y: 0, width: 0, height: 0 };
    expect(zoneAt([big, small, hidden], { x: 6, y: 6, width: 1, height: 1 })?.id).toBe('small');
    expect(zoneAt([big, small], { x: 1, y: 1, width: 1, height: 1 })?.id).toBe('big');
    expect(zoneAt([small], { x: 1, y: 1, width: 1, height: 1 })).toBeUndefined();
  });

  test('rackRow: «10 стелажів уздовж X із кроком 1,2 м»', () => {
    const row = rackRow({ firstCode: 'A-03', count: 10, step: 1.2, axis: 'x', start: { x: 2, y: 4 } });
    expect(row).toHaveLength(10);
    expect(row[0]).toEqual({ code: 'A-03', x: 2, y: 4 });
    expect(row[9]).toEqual({ code: 'A-12', x: 12.8, y: 4 });
  });

  test('rackFill', () => {
    expect([rackFill(12, 0), rackFill(12, 5), rackFill(12, 12), rackFill(0, 0)]).toEqual(['empty', 'partial', 'full', 'empty']);
  });
});

describe('manual bin code lookup after layout changes', () => {
  test('an active bin wins over an inactive one with the same code', async () => {
    const { MemoryReplica } = await import('../src');
    const r = new MemoryReplica();
    const bin = (id: string, is_active: boolean) => ({
      table: 'bins' as const,
      seq: 0,
      row: { id, warehouse_id: 'w', zone_id: 'z', rack_id: null, code: 'A-04-1-1', label: id.padEnd(8, '0').toUpperCase(), is_active },
    });
    await r.applyChanges([bin('old', false), bin('new', true)], 1, '2026-12-11T00:00:00Z');
    expect(r.findByText('a-04-1-1', 'w').bin?.id).toBe('new');
    const only = new MemoryReplica();
    await only.applyChanges([bin('old', false)], 1, '2026-12-11T00:00:00Z');
    expect(only.findByText('A-04-1-1', 'w').bin?.id).toBe('old');
  });
});

describe('placement', () => {
  test('findFreeSpot skips occupied places and gives up when full', async () => {
    const { findFreeSpot, freeCode } = await import('../src');
    const area = { x: 0, y: 0, width: 4, height: 2 };
    expect(findFreeSpot(area, { width: 2, height: 1 }, [])).toEqual({ x: 0, y: 0 });
    expect(findFreeSpot(area, { width: 2, height: 1 }, [{ x: 0, y: 0, width: 2, height: 1 }])).toEqual({ x: 2, y: 0 });
    // Сусідство впритул — не перетин.
    expect(findFreeSpot(area, { width: 2, height: 1 }, [{ x: 0, y: 0, width: 4, height: 1 }])).toEqual({ x: 0, y: 1 });
    expect(findFreeSpot(area, { width: 2, height: 1 }, [{ x: 0, y: 0, width: 4, height: 2 }])).toBeUndefined();
    expect(freeCode('A-03', ['A-03', 'a-04'])).toBe('A-05');
  });
});
