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
