'use client';

import { useEffect, useState } from 'react';
import { WAREHOUSE_KEY } from './DocumentList';
import { useSession } from '@/lib/session';

/** Обраний склад, спільний для сторінок документів (зберігається в localStorage). */
export function useWarehouseChoice(): [string, (id: string) => void] {
  const { warehouses } = useSession();
  const [warehouseId, setWarehouseId] = useState('');
  useEffect(() => {
    const saved = localStorage.getItem(WAREHOUSE_KEY);
    setWarehouseId(warehouses.find((w) => w.id === saved)?.id ?? warehouses[0]?.id ?? '');
  }, [warehouses]);
  const choose = (id: string) => {
    localStorage.setItem(WAREHOUSE_KEY, id);
    setWarehouseId(id);
  };
  return [warehouseId, choose];
}

export function WarehouseSelect({ value, onChange }: { value: string; onChange(id: string): void }) {
  const { warehouses } = useSession();
  return (
    <select value={value} onChange={(e) => onChange(e.target.value)} aria-label="Склад">
      {warehouses.map((w) => (
        <option key={w.id} value={w.id}>
          {w.code} · {w.name}
        </option>
      ))}
    </select>
  );
}
