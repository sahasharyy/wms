/** На телефоні камера сканує засобами ОС; налаштування потрібне лише у браузері (web-scanner.web.ts). */
export function prepareWebScanner(): void {}

/** На телефоні ліхтарик вмикає сам CameraView (enableTorch); тут лише відповідь «підтримується». */
export async function setWebTorch(_on: boolean): Promise<boolean> {
  return true;
}
