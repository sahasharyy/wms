import { uuidv7, cryptoRandomBytes, type RandomBytes } from './ids';
import type { BinCountRecord, MovementRecord, PushResult, UUID } from './types';

/**
 * pending  — ще не прийнятий сервером;
 * sent     — прийнятий (server_seq відомий), але ще не врахований у знімку залишків;
 * rejected — сервер відхилив; лишається на пристрої для показу «Відхилені операції».
 */
export type OutboxState = 'pending' | 'sent' | 'rejected';

export type OutboxEntry =
  | { kind: 'movement'; record: MovementRecord; state: OutboxState; server_seq?: number; error?: string }
  | { kind: 'bin_count'; record: BinCountRecord; state: OutboxState; server_seq?: number; error?: string };

/**
 * Сховище черги. На телефоні — таблиця SQLite; лічильник device_seq і запис
 * мають оновлюватися в одній транзакції, щоб черга пережила перезапуск і розряд.
 */
export interface OutboxStorage {
  /** Атомарно: наступний device_seq + збереження запису, побудованого з нього. */
  appendWithSeq(build: (deviceSeq: number) => OutboxEntry): Promise<OutboxEntry>;
  list(): Promise<OutboxEntry[]>;
  update(entries: OutboxEntry[]): Promise<void>;
  remove(ids: UUID[]): Promise<void>;
}

export class MemoryOutboxStorage implements OutboxStorage {
  private seq = 0;
  private entries: OutboxEntry[] = [];

  async appendWithSeq(build: (deviceSeq: number) => OutboxEntry): Promise<OutboxEntry> {
    const entry = build(this.seq + 1);
    this.seq += 1;
    this.entries.push(structuredClone(entry));
    return entry;
  }
  async list(): Promise<OutboxEntry[]> {
    return structuredClone(this.entries);
  }
  async update(entries: OutboxEntry[]): Promise<void> {
    for (const e of entries) {
      const i = this.entries.findIndex((x) => x.record.id === e.record.id);
      if (i >= 0) this.entries[i] = structuredClone(e);
    }
  }
  async remove(ids: UUID[]): Promise<void> {
    const set = new Set(ids);
    this.entries = this.entries.filter((e) => !set.has(e.record.id));
  }
}

export interface MovementDraft {
  product_id: UUID;
  from_bin_id: UUID | null;
  to_bin_id: UUID | null;
  qty_base: number;
  document_id?: UUID | null;
  reason?: string | null;
  reverses_movement_id?: UUID | null;
  unit_code?: string;
}

export interface BinCountDraft {
  document_id: UUID;
  bin_id: UUID;
  lines: Array<{ product_id: UUID; qty: number }>;
  unit_codes?: string[];
}

export interface OutboxOptions {
  userId: () => UUID;
  clock?: () => Date;
  random?: RandomBytes;
}

export class OutboxError extends Error {}

/** Та сама межа, що й у документах. Більше — майже напевно штрихкод, зчитаний у поле кількості. */
export const MAX_QTY = 10_000_000;

export class Outbox {
  private readonly clock: () => Date;
  private readonly random: RandomBytes;

  constructor(
    private readonly storage: OutboxStorage,
    private readonly opts: OutboxOptions,
  ) {
    this.clock = opts.clock ?? (() => new Date());
    this.random = opts.random ?? cryptoRandomBytes;
  }

  async recordMovement(draft: MovementDraft): Promise<MovementRecord> {
    if (!Number.isInteger(draft.qty_base) || draft.qty_base <= 0) throw new OutboxError('qty_invalid');
    if (draft.qty_base > MAX_QTY) throw new OutboxError('кількість завелика');
    if (draft.from_bin_id === null && draft.to_bin_id === null) throw new OutboxError('no_bins');
    if (draft.from_bin_id === draft.to_bin_id) throw new OutboxError('same_bin');
    const now = this.clock();
    const entry = await this.storage.appendWithSeq((deviceSeq) => ({
      kind: 'movement',
      state: 'pending',
      record: {
        id: uuidv7(now.getTime(), this.random),
        product_id: draft.product_id,
        from_bin_id: draft.from_bin_id,
        to_bin_id: draft.to_bin_id,
        qty_base: draft.qty_base,
        document_id: draft.document_id ?? null,
        reason: draft.reason ?? null,
        reverses_movement_id: draft.reverses_movement_id ?? null,
        user_id: this.opts.userId(),
        device_seq: deviceSeq,
        created_at_device: now.toISOString(),
        ...(draft.unit_code ? { unit_code: draft.unit_code } : {}),
      },
    }));
    return entry.record as MovementRecord;
  }

  async recordBinCount(draft: BinCountDraft): Promise<BinCountRecord> {
    const seen = new Set<UUID>();
    for (const l of draft.lines) {
      if (!Number.isInteger(l.qty) || l.qty < 0) throw new OutboxError('qty_invalid');
      if (l.qty > MAX_QTY) throw new OutboxError('кількість завелика');
      if (seen.has(l.product_id)) throw new OutboxError('duplicate_product');
      seen.add(l.product_id);
    }
    const now = this.clock();
    const entry = await this.storage.appendWithSeq((deviceSeq) => ({
      kind: 'bin_count',
      state: 'pending',
      record: {
        id: uuidv7(now.getTime(), this.random),
        document_id: draft.document_id,
        bin_id: draft.bin_id,
        user_id: this.opts.userId(),
        device_seq: deviceSeq,
        counted_at_device: now.toISOString(),
        lines: draft.lines.map((l) => ({ ...l })),
        ...(draft.unit_codes ? { unit_codes: [...draft.unit_codes] } : {}),
      },
    }));
    return entry.record as BinCountRecord;
  }

  async entries(): Promise<OutboxEntry[]> {
    return (await this.storage.list()).sort((a, b) => a.record.device_seq - b.record.device_seq);
  }

  async pending(limit = Infinity): Promise<OutboxEntry[]> {
    return (await this.entries()).filter((e) => e.state === 'pending').slice(0, limit);
  }

  async stats(): Promise<{ pending: number; sent: number; rejected: number }> {
    const all = await this.storage.list();
    return {
      pending: all.filter((e) => e.state === 'pending').length,
      sent: all.filter((e) => e.state === 'sent').length,
      rejected: all.filter((e) => e.state === 'rejected').length,
    };
  }

  /** Записати відповідь сервера на пакет. Невідомі id ігноруються. */
  async applyPushResults(results: PushResult[]): Promise<void> {
    const byId = new Map(results.map((r) => [r.id, r]));
    const changed: OutboxEntry[] = [];
    for (const e of await this.storage.list()) {
      const r = byId.get(e.record.id);
      if (!r || e.state !== 'pending') continue;
      if (r.status === 'rejected') changed.push({ ...e, state: 'rejected', error: r.error });
      else changed.push({ ...e, state: 'sent', server_seq: r.server_seq });
    }
    await this.storage.update(changed);
  }

  /** Після відновлення сервера з копії: прийняті записи ще раз у чергу (сервер ідемпотентний). */
  async requeueSent(): Promise<number> {
    const sent = (await this.storage.list()).filter((e) => e.state === 'sent');
    await this.storage.update(sent.map(({ server_seq: _seq, ...e }) => ({ ...e, state: 'pending' }) as OutboxEntry));
    return sent.length;
  }

  /** Прибрати прийняті записи, які вже враховано у знімку з сервера (server_seq ≤ курсор). */
  async prune(cursor: number): Promise<number> {
    const ids = (await this.storage.list())
      .filter((e) => e.state === 'sent' && e.server_seq !== undefined && e.server_seq <= cursor)
      .map((e) => e.record.id);
    await this.storage.remove(ids);
    return ids.length;
  }
}
