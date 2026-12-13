'use client';

import { LIVE_INTERVAL_MS, type Live } from '@/lib/live';

const time = new Intl.DateTimeFormat('uk-UA', { timeStyle: 'medium' });

/** Позначка в заголовку сторінки: дані оновлюються самі, і станом на коли. */
export function LiveStamp({ live }: { live: Live }) {
  return (
    <span className={`live-stamp ${live.offline ? 'live-offline' : 'muted'}`} title={`Сторінка сама перевіряє зміни кожні ${LIVE_INTERVAL_MS / 1000} с`}>
      {live.checkedAt ? `Автооновлення · ${time.format(live.checkedAt)}` : 'Автооновлення…'}
      {live.offline ? ' · немає зв’язку' : ''}
    </span>
  );
}
