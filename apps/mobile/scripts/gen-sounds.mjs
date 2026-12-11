// Генерує короткі звуки відгуку на скан (WAV, 16 біт, моно). Запуск: node scripts/gen-sounds.mjs
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const RATE = 22050;

function tone(parts) {
  const samples = [];
  for (const { freq, ms, gap = 0 } of parts) {
    const n = Math.round((RATE * ms) / 1000);
    for (let i = 0; i < n; i++) {
      const fade = Math.min(1, i / 200, (n - i) / 200);
      const wave = freq > 400 ? Math.sin((2 * Math.PI * freq * i) / RATE) : Math.sign(Math.sin((2 * Math.PI * freq * i) / RATE)) * 0.6;
      samples.push(wave * 0.8 * fade);
    }
    for (let i = 0; i < Math.round((RATE * gap) / 1000); i++) samples.push(0);
  }
  const data = Buffer.alloc(samples.length * 2);
  samples.forEach((s, i) => data.writeInt16LE(Math.round(s * 32767), i * 2));
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + data.length, 4);
  h.write('WAVE', 8);
  h.write('fmt ', 12);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(RATE, 24);
  h.writeUInt32LE(RATE * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36);
  h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

const dir = join(import.meta.dirname, '..', 'assets', 'sounds');
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, 'ok.wav'), tone([{ freq: 1760, ms: 70, gap: 30 }, { freq: 2350, ms: 90 }]));
writeFileSync(join(dir, 'error.wav'), tone([{ freq: 220, ms: 180, gap: 60 }, { freq: 180, ms: 260 }]));
console.log('ok.wav, error.wav →', dir);
