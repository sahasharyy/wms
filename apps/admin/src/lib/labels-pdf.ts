import { renderLabelsPdf, type LabelFonts, type LabelItem, type LabelsPdfOptions } from '@wms/labels';

let fontsPromise: Promise<LabelFonts> | null = null;

/** Шрифти (~700 КБ) вантажимо раз і лише коли друкують; у PDF вбудовується підмножина. */
function loadFonts(): Promise<LabelFonts> {
  fontsPromise ??= Promise.all(
    ['/fonts/DejaVuSansCondensed.ttf', '/fonts/DejaVuSansCondensed-Bold.ttf'].map(async (url) => {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`Шрифт ${url}: ${res.status}`);
      return new Uint8Array(await res.arrayBuffer());
    }),
  ).then(([regular, bold]) => ({ regular: regular!, bold: bold! }));
  fontsPromise.catch(() => (fontsPromise = null));
  return fontsPromise;
}

/** Будує PDF у браузері й завантажує файл; друкувати з переглядача PDF у масштабі 100 %. */
export async function downloadLabelsPdf(items: LabelItem[], opts: LabelsPdfOptions, fileName: string): Promise<void> {
  const bytes = await renderLabelsPdf(items, await loadFonts(), opts);
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'application/pdf' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
