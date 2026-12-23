import type { Outbox } from './outbox';
import type { Replica } from './replica';
import type { BinCountRecord, MovementRecord, PullResponse, PushBatch, PushResponse, UUID } from './types';

/** Транспорт до сервера: у застосунку — supabase.rpc('push_batch' | 'pull_changes'). */
export interface SyncTransport {
  push(batch: PushBatch): Promise<PushResponse>;
  pull(warehouseId: UUID, since: number, limit: number): Promise<PullResponse>;
  /** Епоха бази (sync_epoch): змінюється після відновлення з копії. */
  epoch?(): Promise<string>;
}

export interface SyncReport {
  accepted: number;
  duplicates: number;
  rejected: number;
  pulled: number;
  pruned: number;
  cursor: number;
  /** Наскільки годинник телефона випереджає сервер (мс). */
  clockSkewMs: number | null;
  clockWarning: boolean;
  /** Сервер відновлено з копії: локальну копію складу перезавантажено, прийняте ще раз відправлено. */
  epochReset: boolean;
}

export const CLOCK_SKEW_LIMIT_MS = 5 * 60 * 1000;

export interface SyncClientOptions {
  outbox: Outbox;
  replica: Replica;
  transport: SyncTransport;
  deviceId: UUID;
  deviceName?: string;
  warehouseId: UUID;
  clock?: () => Date;
  pushBatchSize?: number;
  pullPageSize?: number;
  /**
   * Чергу відправлено, зміни складу ще не забрано. Тут екран має перечитати чергу: інакше, коли копія
   * складу вже міститиме прийняті рухи, а його список ще вважатиме їх невідправленими, вони порахуються двічі.
   */
  onPushed?: () => Promise<void>;
}

/**
 * Один цикл синхронізації: відправити чергу пакетами, забрати зміни від курсора,
 * прибрати з черги те, що вже є у знімку. Будь-яка помилка транспорту — виняток,
 * черга лишається недоторканою і наступний цикл повторить (сервер ідемпотентний).
 */
export class SyncClient {
  private running: Promise<SyncReport> | null = null;
  private readonly clock: () => Date;

  constructor(private readonly o: SyncClientOptions) {
    this.clock = o.clock ?? (() => new Date());
  }

  /** Паралельні виклики об'єднуються в один цикл. */
  sync(): Promise<SyncReport> {
    if (!this.running) {
      this.running = this.run().finally(() => {
        this.running = null;
      });
    }
    return this.running;
  }

  private async run(): Promise<SyncReport> {
    const { outbox, replica, transport } = this.o;
    const report: SyncReport = {
      accepted: 0,
      duplicates: 0,
      rejected: 0,
      pulled: 0,
      pruned: 0,
      cursor: 0,
      clockSkewMs: null,
      clockWarning: false,
      epochReset: false,
    };

    // Інша епоха — база відновлена з копії: курсор недійсний, прийняте могло загубитися.
    if (transport.epoch && replica.epoch && replica.setEpoch && replica.reset) {
      const serverEpoch = await transport.epoch();
      const known = await replica.epoch();
      if (known && known !== serverEpoch) {
        await replica.reset();
        await outbox.requeueSent();
        report.epochReset = true;
      }
      if (known !== serverEpoch) await replica.setEpoch(serverEpoch);
    }

    for (;;) {
      const batch = await outbox.pending(this.o.pushBatchSize ?? 200);
      if (batch.length === 0) break;
      const sentAt = this.clock();
      const res = await transport.push({
        device_id: this.o.deviceId,
        device_name: this.o.deviceName,
        device_clock: sentAt.toISOString(),
        movements: batch.filter((e) => e.kind === 'movement').map((e) => e.record as MovementRecord),
        bin_counts: batch.filter((e) => e.kind === 'bin_count').map((e) => e.record as BinCountRecord),
      });
      await outbox.applyPushResults(res.results);
      for (const r of res.results) {
        if (r.status === 'accepted') report.accepted++;
        else if (r.status === 'duplicate') report.duplicates++;
        else report.rejected++;
      }
      report.clockSkewMs = sentAt.getTime() - Date.parse(res.server_time);
      // Захист від нескінченного циклу, якщо сервер не відповів про жоден запис.
      const ids = new Set(batch.map((e) => e.record.id));
      if (!res.results.some((r) => ids.has(r.id))) break;
    }

    if (report.accepted + report.duplicates + report.rejected > 0) await this.o.onPushed?.();

    let cursor = await replica.cursor();
    for (;;) {
      const res = await transport.pull(this.o.warehouseId, cursor, this.o.pullPageSize ?? 2000);
      await replica.applyChanges(res.changes, res.cursor, res.server_time);
      report.pulled += res.changes.length;
      cursor = res.cursor;
      if (!res.has_more) break;
    }

    report.cursor = cursor;
    report.pruned = await outbox.prune(cursor);
    report.clockWarning = report.clockSkewMs !== null && Math.abs(report.clockSkewMs) > CLOCK_SKEW_LIMIT_MS;
    return report;
  }
}
