// Шрифти для PDF-етикеток (кирилиця) беруться з пакета dejavu-fonts-ttf і віддаються як статичні файли.
import { copyFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);
const src = join(dirname(require.resolve('dejavu-fonts-ttf/package.json')), 'ttf');
const dest = join(import.meta.dirname, '..', 'public', 'fonts');
mkdirSync(dest, { recursive: true });
for (const f of ['DejaVuSansCondensed.ttf', 'DejaVuSansCondensed-Bold.ttf']) copyFileSync(join(src, f), join(dest, f));
console.log(`fonts → ${dest}`);
