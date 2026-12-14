import { prepareZXingModule } from 'barcode-detector';

/** Де лежить zxing_reader.wasm: збирання веб-версії копіює його поруч з index.html (scripts/build-sklad-web.ts). */
export const ZXING_WASM_PATH = '/zxing_reader.wasm';

let prepared = false;

/**
 * У браузері expo-camera розпізнає коди через BarcodeDetector; Safari (iPhone) його не має, тож працює
 * поліфіл на zxing-wasm. За замовчуванням він тягне .wasm з jsDelivr — віддаємо його з нашого сайту:
 * без стороннього CDN, з кешем браузера і під заголовками COEP, яких вимагає локальна база.
 */
export function prepareWebScanner(): void {
  if (prepared) return;
  prepared = true;
  prepareZXingModule({
    overrides: {
      locateFile: (path: string, prefix: string) => (path.endsWith('.wasm') ? ZXING_WASM_PATH : prefix + path),
    },
  });
}

/**
 * Ліхтарик у браузері: обмеження `torch` відеодоріжки камери (Chrome на Android, Safari на нових iOS).
 * expo-camera теж його ставить через enableTorch, але мовчки пропускає, якщо камера не вміє, — тут
 * перевіряємо можливість самі, щоб сказати людині, що ліхтарик у цьому браузері недоступний.
 * Повертає false, якщо жодна активна камера ліхтарика не має.
 */
export async function setWebTorch(on: boolean): Promise<boolean> {
  const tracks = Array.from(document.querySelectorAll('video'))
    .map((v) => v.srcObject)
    .filter((s): s is MediaStream => s instanceof MediaStream)
    .flatMap((s) => s.getVideoTracks())
    .filter((t) => t.readyState === 'live');
  let supported = false;
  for (const track of tracks) {
    const caps = (track.getCapabilities?.() ?? {}) as MediaTrackCapabilities & { torch?: boolean };
    if (!caps.torch) continue;
    supported = true;
    await track.applyConstraints({ advanced: [{ torch: on } as MediaTrackConstraintSet] }).catch(() => undefined);
  }
  return supported;
}
