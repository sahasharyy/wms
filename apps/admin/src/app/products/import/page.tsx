'use client';

import Link from 'next/link';
import { useState, type ChangeEvent } from 'react';
import { ImportFormatError, parseProductSheet, type ImportReport, type ParsedImport } from '@wms/core';
import { Button, Notice, PageHeader, fmt } from '@/components/ui';
import { humanError } from '@/lib/errors';
import { useSession } from '@/lib/session';
import { XLSX_TYPE, downloadBytes } from '@/lib/products';
import { supabase } from '@/lib/supabase';
import { buildXlsx, catalogRows } from '@/lib/xlsx';

const STATUS: Record<ImportReport['rows'][number]['status'], string> = {
  created: 'новий',
  updated: 'оновлення',
  unchanged: 'без змін',
  error: 'помилка',
};

type Stage =
  | { kind: 'idle' }
  | { kind: 'busy'; text: string }
  | { kind: 'preview'; parsed: ParsedImport; report: ImportReport; fileName: string }
  | { kind: 'done'; report: ImportReport };

/**
 * Імпорт: файл → розбір у браузері → прев'ю з бази (import_products з p_dry_run) → запис.
 * Прев'ю й запис виконує та сама функція бази, тож звіт показує саме те, що буде записано.
 */
export default function ImportPage() {
  const { access } = useSession();
  const [stage, setStage] = useState<Stage>({ kind: 'idle' });
  const [error, setError] = useState<string>();
  const [onlyChanges, setOnlyChanges] = useState(true);

  async function callImport(parsed: ParsedImport, dryRun: boolean): Promise<ImportReport> {
    const { data, error } = await supabase.rpc('import_products', { p_rows: parsed.rows, p_dry_run: dryRun });
    if (error) throw error;
    return data as ImportReport;
  }

  async function onFile(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setError(undefined);
    setStage({ kind: 'busy', text: `Читаю ${file.name}…` });
    try {
      if (!/\.xlsx$/i.test(file.name)) throw new ImportFormatError('Потрібен файл Excel .xlsx (старий .xls збережіть як .xlsx)');
      const { readSheet } = await import('read-excel-file/browser');
      const parsed = parseProductSheet(await readSheet(file));
      if (parsed.issues.length) {
        // Помилки, видимі без бази, показуємо одразу: їх треба виправити у файлі.
        setStage({ kind: 'idle' });
        setError(
          `У файлі ${parsed.issues.length} проблем(и); виправте й завантажте знову:\n` +
            parsed.issues.slice(0, 30).map((i) => `рядок ${i.row}: ${i.message}`).join('\n') +
            (parsed.issues.length > 30 ? `\n…і ще ${parsed.issues.length - 30}` : ''),
        );
        return;
      }
      setStage({ kind: 'busy', text: `Перевіряю ${fmt.format(parsed.rows.length)} рядків на сервері…` });
      setStage({ kind: 'preview', parsed, report: await callImport(parsed, true), fileName: file.name });
    } catch (err) {
      setStage({ kind: 'idle' });
      setError(err instanceof ImportFormatError ? err.message : humanError(err));
    }
  }

  async function apply() {
    if (stage.kind !== 'preview') return;
    const { parsed } = stage;
    setStage({ kind: 'busy', text: 'Записую…' });
    try {
      setStage({ kind: 'done', report: await callImport(parsed, false) });
    } catch (err) {
      setStage({ kind: 'idle' });
      setError(humanError(err));
    }
  }

  if (!access.canEditCatalog) {
    return <Notice kind="warning">Імпорт товарів доступний власнику й завідувачам складу.</Notice>;
  }

  const report = stage.kind === 'preview' || stage.kind === 'done' ? stage.report : null;
  const rows = report?.rows.filter((r) => !onlyChanges || r.status !== 'unchanged') ?? [];

  return (
    <>
      <PageHeader title="Імпорт товарів з Excel">
        <Link className="btn" href="/products/">
          До товарів
        </Link>
      </PageHeader>

      <section className="panel stack">
        <p style={{ margin: 0 }}>
          Перший рядок — заголовки. Обов’язкові колонки: <b>Артикул</b> і <b>Назва</b>. Необов’язкові: <b>Одиниця</b> (за замовчуванням
          «шт»), <b>Зовнішній код</b> (код BAS), пари <b>Упаковка</b> + <b>Кількість в упаковці</b> (для другої упаковки — «Упаковка 2» і
          «Кількість в упаковці 2»), <b>Старий артикул</b> — щоб перейменувати товар: він отримає артикул із колонки «Артикул», а старий
          лишиться за ним як попередній. Інші колонки ігноруються.
        </p>
        <p className="muted" style={{ margin: 0 }}>
          Товари шукаються за артикулом, зокрема попереднім (файл зі старими артикулами оновить той самий товар, не створить дубль): нові створюються, наявні оновлюються, мітки й надруковані етикетки не змінюються. Якщо кількість в
          упаковці змінилася, створюється нова упаковка з новою етикеткою, а стара деактивується. Нічого не видаляється.
        </p>
        <p className="muted" style={{ margin: 0 }}>
          Найпростіше почати з{' '}
          <a
            href="#"
            onClick={(e) => {
              e.preventDefault();
              downloadBytes(buildXlsx(catalogRows([]), { sheetName: 'Товари', widths: [16, 48, 10, 16, 14, 12] }), 'шаблон-товари.xlsx', XLSX_TYPE);
            }}
          >
            шаблону
          </a>{' '}
          або з експорту на сторінці «Товари»: його можна виправити й завантажити назад.
        </p>
        <div>
          <input type="file" accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" onChange={onFile} aria-label="Файл Excel" disabled={stage.kind === 'busy'} />
        </div>
      </section>

      {error ? (
        <Notice kind="error">
          <span style={{ whiteSpace: 'pre-line' }}>{error}</span>
        </Notice>
      ) : null}
      {stage.kind === 'busy' ? <Notice>{stage.text}</Notice> : null}

      {report ? (
        <section className="panel stack">
          {stage.kind === 'done' ? (
            <Notice kind="success">Імпорт записано.</Notice>
          ) : report.summary.errors ? (
            <Notice kind="error">Сервер знайшов помилки в {fmt.format(report.summary.errors)} рядках. Виправте файл: поки є помилки, нічого не записується.</Notice>
          ) : (
            <Notice>Попередній перегляд {stage.kind === 'preview' ? `«${stage.fileName}»` : ''}: у базі ще нічого не змінено.</Notice>
          )}
          {stage.kind === 'preview' && stage.parsed.ignored.length ? (
            <span className="muted">Проігноровані колонки: {stage.parsed.ignored.join(', ')}</span>
          ) : null}
          <div className="row" style={{ alignItems: 'center' }}>
            <span>
              Нових: <b>{fmt.format(report.summary.created)}</b>, оновлень: <b>{fmt.format(report.summary.updated)}</b>, без змін:{' '}
              {fmt.format(report.summary.unchanged)}, нових упаковок: {fmt.format(report.summary.packs_created)}
              {report.summary.packs_replaced ? (
                <>
                  , <b>замінених упаковок: {fmt.format(report.summary.packs_replaced)}</b> (передрукуйте їхні етикетки)
                </>
              ) : null}
            </span>
            <label className="row" style={{ alignItems: 'center', gap: '0.35rem', marginLeft: 'auto' }}>
              <input type="checkbox" checked={onlyChanges} onChange={(e) => setOnlyChanges(e.target.checked)} /> лише зміни й помилки
            </label>
            {stage.kind === 'preview' ? (
              <Button variant="primary" disabled={report.summary.errors > 0 || report.summary.created + report.summary.updated === 0} onClick={apply}>
                Імпортувати
              </Button>
            ) : null}
          </div>
          <div className="table-wrap">
            <table className="grid">
              <thead>
                <tr>
                  <th className="num">Рядок</th>
                  <th>Артикул</th>
                  <th>Результат</th>
                  <th>Деталі</th>
                </tr>
              </thead>
              <tbody>
                {rows.slice(0, 1000).map((r) => (
                  <tr key={r.row}>
                    <td className="num">{r.row}</td>
                    <td>{r.sku ?? '—'}</td>
                    <td>
                      <span className={`badge badge-${r.status}`}>{STATUS[r.status]}</span>
                    </td>
                    <td>
                      {r.errors?.join('; ')}
                      {r.changes?.length ? `змінено: ${r.changes.join(', ')}` : null}
                      {r.packs
                        ?.filter((p) => p.status !== 'unchanged')
                        .map((p) => (
                          <div key={p.name}>
                            {p.status === 'replaced' ? `упаковка «${p.name}»: ${p.old_factor} → ${p.factor}, нова етикетка` : `нова упаковка «${p.name}» ${p.factor}`}
                          </div>
                        ))}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {rows.length === 0 ? <p className="muted">Немає змін.</p> : null}
          </div>
        </section>
      ) : null}
    </>
  );
}
