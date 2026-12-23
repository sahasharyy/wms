/** Стан офлайн-копії веб-версії; `none` — не браузер або браузер цього не вміє. */
export type OfflineCopy = 'none' | 'loading' | 'ready' | 'failed';

export interface WebOffline {
  copy: OfflineCopy;
  /** Завантажено новішу версію, вона чекає на перезапуск. */
  updateReady: boolean;
  /** Відкрито з іконки на початковому екрані. */
  installed: boolean;
}

/** На телефоні застосунок і так працює без мережі; логіка потрібна лише у браузері (web-offline.web.ts). */
export function startWebOffline(): void {}

export function applyWebUpdate(): void {}

export function useWebOffline(): WebOffline {
  return { copy: 'none', updateReady: false, installed: false };
}
