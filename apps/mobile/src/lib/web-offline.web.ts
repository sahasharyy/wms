import { useSyncExternalStore } from 'react';
import type { WebOffline } from './web-offline';

export type { OfflineCopy, WebOffline } from './web-offline';

const UPDATE_CHECK_MS = 60 * 60 * 1000;

let state: WebOffline = { copy: 'none', updateReady: false, installed: false };
let registration: ServiceWorkerRegistration | null = null;
let started = false;
let lastCheck = 0;
const listeners = new Set<() => void>();

function update(patch: Partial<WebOffline>): void {
  state = { ...state, ...patch };
  listeners.forEach((notify) => notify());
}

function readRegistration(reg: ServiceWorkerRegistration): void {
  if (reg.active) update({ copy: 'ready', updateReady: !!reg.waiting });
}

function watchInstalling(reg: ServiceWorkerRegistration): void {
  const worker = reg.installing;
  if (!worker) return;
  worker.addEventListener('statechange', () => {
    // Перше завантаження обірвалося: копії немає. Невдале оновлення не шкодить — працює попередня версія.
    if (worker.state === 'redundant' && !reg.active) update({ copy: 'failed' });
    else readRegistration(reg);
  });
}

async function checkForUpdate(): Promise<void> {
  if (!registration || Date.now() - lastCheck < UPDATE_CHECK_MS) return;
  lastCheck = Date.now();
  await registration.update().catch(() => undefined); // без мережі — наступного разу
}

async function register(): Promise<void> {
  update({ copy: 'loading' });
  try {
    const reg = await navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' });
    registration = reg;
    lastCheck = Date.now();
    readRegistration(reg);
    watchInstalling(reg);
    reg.addEventListener('updatefound', () => watchInstalling(reg));
  } catch {
    // Без мережі реєстрація може не вдатися, хоча копія вже працює.
    update({ copy: navigator.serviceWorker.controller ? 'ready' : 'failed' });
  }
}

/** Зберігає застосунок у браузері для роботи без мережі й стежить за новими версіями. */
export function startWebOffline(): void {
  if (started || __DEV__) return;
  started = true;
  const standalone = (navigator as Navigator & { standalone?: boolean }).standalone === true;
  update({ installed: standalone || globalThis.matchMedia('(display-mode: standalone)').matches });
  // Просимо браузер не видаляти локальну базу з невідправленими операціями, коли бракує місця.
  void navigator.storage?.persist?.().catch(() => undefined);
  if (!('serviceWorker' in navigator)) return;

  // Перша поява воркера сторінку не змінює; зміна діючого означає іншу версію — перезавантажуємось на неї.
  let controlled = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (controlled) globalThis.location.reload();
    controlled = true;
  });
  void register();

  setInterval(() => void checkForUpdate(), UPDATE_CHECK_MS);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void checkForUpdate();
  });
}

/** Перемикає на завантажену версію; сторінка перезавантажиться сама. Черга операцій лежить у базі й не губиться. */
export function applyWebUpdate(): void {
  registration?.waiting?.postMessage('SKIP_WAITING');
}

export function useWebOffline(): WebOffline {
  return useSyncExternalStore(
    (notify) => {
      listeners.add(notify);
      return () => listeners.delete(notify);
    },
    () => state,
    () => state,
  );
}
