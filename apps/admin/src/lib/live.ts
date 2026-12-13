'use client';

// Автооновлення сторінок: раз на LIVE_INTERVAL_MS питаємо базу один номер останньої зміни складу
// (RPC warehouse_change_marker, міграція 0015). Номер змінився — version росте, і сторінка
// перечитує свої дані без спінера. Прихована вкладка не опитує; повернення на неї — перевірка одразу.
import { useEffect, useRef, useState } from 'react';
import { useSession } from './session';
import { supabase } from './supabase';

export const LIVE_INTERVAL_MS = 10_000;

export interface Live {
  /** Росте з кожною зміною на складі після відкриття сторінки; 0 — змін ще не було. */
  version: number;
  /** Коли востаннє вдалося перевірити (null — ще не перевіряли або немає мережі з самого початку). */
  checkedAt: Date | null;
  /** Остання перевірка не вдалась (немає мережі). */
  offline: boolean;
}

export function useLive(warehouseIds: readonly string[]): Live {
  // Лише склади з сесії (видимі користувачу): чужий склад RPC відхилив би з 403.
  const { warehouses } = useSession();
  const key = warehouseIds.filter((id) => !!id && warehouses.some((w) => w.id === id)).join(',');
  const [live, setLive] = useState<Live>({ version: 0, checkedAt: null, offline: false });
  const last = useRef<string | null>(null);

  useEffect(() => {
    last.current = null;
    if (!key) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let running = false;

    const check = async () => {
      if (running || stopped || document.visibilityState !== 'visible') return;
      running = true;
      try {
        const markers = await Promise.all(
          key.split(',').map(async (id) => {
            const { data, error } = await supabase.rpc('warehouse_change_marker', { p_warehouse_id: id });
            if (error) throw error;
            return String(data);
          }),
        );
        if (stopped) return;
        const marker = markers.join('|');
        const changed = last.current !== null && last.current !== marker;
        last.current = marker;
        setLive((l) => ({ version: changed ? l.version + 1 : l.version, checkedAt: new Date(), offline: false }));
      } catch {
        // Немає мережі чи сесія оновлюється — наступна спроба за розкладом.
        if (!stopped) setLive((l) => (l.offline ? l : { ...l, offline: true }));
      } finally {
        running = false;
      }
    };
    const schedule = () => {
      timer = setTimeout(async () => {
        await check();
        if (!stopped) schedule();
      }, LIVE_INTERVAL_MS);
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible') void check();
    };

    void check();
    schedule();
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      stopped = true;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [key]);

  return live;
}

/**
 * Перечитати дані, коли на складі щось змінилось. Перший рендер не рахується: дані сторінка
 * вже вантажить сама. `enabled: false` — пропустити (наприклад, поки користувач редагує).
 */
export function useOnLiveChange(live: Live, reload: () => void, enabled = true): void {
  const reloadRef = useRef(reload);
  reloadRef.current = reload;
  useEffect(() => {
    if (live.version > 0 && enabled) reloadRef.current();
    // Лише на зміну version: reload і enabled читаються з останнього рендера.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live.version]);
}
