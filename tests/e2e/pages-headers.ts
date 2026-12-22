import { readFileSync } from 'node:fs';

/** Заголовки блоку «/*» з _headers: e2e віддає сайт із тими самими обмеженнями, що й Cloudflare Pages. */
export function siteHeaders(file: string): Record<string, string> {
  const headers: Record<string, string> = {};
  let inside = false;
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (/^\S/.test(line)) inside = line.trim() === '/*';
    const m = inside ? /^\s+([A-Za-z-]+):\s*(.+)$/.exec(line) : null;
    if (m) headers[m[1]!] = m[2]!;
  }
  if (!headers['Content-Security-Policy']) throw new Error(`Немає Content-Security-Policy у ${file}`);
  return headers;
}
