'use client';

import { useEffect, useState, type FormEvent } from 'react';
import { Button, Dialog, Field, Notice, PageHeader, Spinner } from '@/components/ui';
import { humanError } from '@/lib/errors';
import { createOpenFloor } from '@/lib/layout-data';
import { useSession } from '@/lib/session';
import { supabase } from '@/lib/supabase';
import type { Warehouse } from '@/lib/types';

interface Zone {
  id: string;
  warehouse_id: string;
  code: string;
  name: string;
  type: string;
}

const ZONE_TYPES: Record<string, string> = {
  storage: 'зберігання',
  receiving: 'приймання',
  shipping: 'відвантаження',
  defect: 'брак',
  transit: 'в дорозі',
};

export default function WarehousesPage() {
  const { warehouses, access, reload } = useSession();
  const [zones, setZones] = useState<Zone[]>();
  const [error, setError] = useState<string>();
  const [editing, setEditing] = useState<Warehouse | 'new' | null>(null);

  useEffect(() => {
    supabase
      .from('zones')
      .select('id, warehouse_id, code, name, type')
      .is('deleted_at', null)
      .order('code')
      .then(({ data, error }) => (error ? setError(humanError(error)) : setZones((data ?? []) as Zone[])));
  }, [warehouses]);

  return (
    <>
      <PageHeader title="Склади">
        {access.canManageWarehouses ? (
          <Button variant="primary" onClick={() => setEditing('new')}>
            Новий склад
          </Button>
        ) : null}
      </PageHeader>
      {error ? <Notice kind="error">{error}</Notice> : null}
      <Notice>План складу (зони й стелажі на 2D-плані) редагується в редакторі лейауту — наступна частина адмінки.</Notice>
      <div className="cards">
        {warehouses.map((w) => (
          <section key={w.id} className="panel stack">
            <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
              <h2 style={{ margin: 0 }}>
                {w.code} · {w.name} {w.is_active ? null : <span className="badge">неактивний</span>}
              </h2>
              {access.canManageWarehouses ? (
                <Button variant="ghost" onClick={() => setEditing(w)}>
                  Змінити
                </Button>
              ) : null}
            </div>
            <div className="muted">{w.address || 'Адреса не вказана'}</div>
            <div>
              Приміщення {w.layout_width_m} × {w.layout_height_m} м
            </div>
            <div>
              Зони:{' '}
              {!zones ? (
                <Spinner />
              ) : (
                zones
                  .filter((z) => z.warehouse_id === w.id)
                  .map((z) => `${z.code} (${ZONE_TYPES[z.type] ?? z.type})`)
                  .join(', ')
              )}
            </div>
          </section>
        ))}
      </div>
      {editing ? (
        <WarehouseDialog
          warehouse={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
          onWarning={setError}
          onSaved={async () => {
            setEditing(null);
            await reload();
          }}
        />
      ) : null}
    </>
  );
}

function WarehouseDialog({
  warehouse,
  onClose,
  onSaved,
  onWarning,
}: {
  warehouse: Warehouse | null;
  onClose(): void;
  onSaved(): void;
  onWarning(text: string): void;
}) {
  const [form, setForm] = useState({
    code: warehouse?.code ?? '',
    name: warehouse?.name ?? '',
    address: warehouse?.address ?? '',
    width: String(warehouse?.layout_width_m ?? 50),
    height: String(warehouse?.layout_height_m ?? 30),
    active: warehouse?.is_active ?? true,
    openFloor: false,
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const set = (k: keyof typeof form) => (e: { target: { value: string } }) => setForm((f) => ({ ...f, [k]: e.target.value }));

  async function save(e: FormEvent) {
    e.preventDefault();
    const code = form.code.trim().toUpperCase();
    if (!/^[A-Z0-9]{1,6}$/.test(code)) return setError('Код складу: 1–6 латинських літер або цифр, напр. K1');
    const row = {
      code,
      name: form.name.trim(),
      address: form.address.trim(),
      layout_width_m: Number(form.width.replace(',', '.')),
      layout_height_m: Number(form.height.replace(',', '.')),
      is_active: form.active,
    };
    if (!(row.layout_width_m > 0 && row.layout_height_m > 0)) return setError('Розміри приміщення мають бути більше нуля');
    setBusy(true);
    setError(undefined);
    try {
      if (warehouse) {
        const { error } = await supabase.from('warehouses').update(row).eq('id', warehouse.id);
        if (error) throw error;
      } else {
        const { data, error } = await supabase.from('warehouses').insert(row).select('id, code, layout_width_m, layout_height_m').single<Warehouse>();
        if (error) throw error;
        if (form.openFloor) {
          // Склад уже створено: повторне «Зберегти» створило б його вдруге, тож про невдачу кажемо на сторінці.
          await createOpenFloor(data).catch((e) => onWarning(`Склад ${code} створено, але єдине місце — ні: ${humanError(e)}. Натисніть «Увесь склад — одне місце» на плані складу.`));
        }
      }
      onSaved();
    } catch (e) {
      setError(humanError(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open title={warehouse ? `Склад ${warehouse.code}` : 'Новий склад'} onClose={onClose}>
      <form className="stack" onSubmit={save}>
        {error ? <Notice kind="error">{error}</Notice> : null}
        <div className="row">
          <Field label="Код" hint="Друкується на етикетках комірок">
            <input required value={form.code} onChange={set('code')} size={6} />
          </Field>
          <Field label="Назва">
            <input required value={form.name} onChange={set('name')} />
          </Field>
        </div>
        <Field label="Адреса">
          <input value={form.address} onChange={set('address')} />
        </Field>
        <div className="row">
          <Field label="Ширина приміщення, м">
            <input inputMode="decimal" value={form.width} onChange={set('width')} size={8} />
          </Field>
          <Field label="Довжина приміщення, м">
            <input inputMode="decimal" value={form.height} onChange={set('height')} size={8} />
          </Field>
        </div>
        {warehouse ? (
          <label>
            <input type="checkbox" checked={form.active} onChange={(e) => setForm((f) => ({ ...f, active: e.target.checked }))} /> Активний
          </label>
        ) : (
          <>
            <label>
              <input type="checkbox" checked={form.openFloor} onChange={(e) => setForm((f) => ({ ...f, openFloor: e.target.checked }))} /> Один відкритий простір без стелажів
            </label>
            {form.openFloor ? (
              <span className="field-hint">На весь склад буде один QR-код. Сканер після нього запитає «прийняти чи відвантажити», далі скануються лише товари.</span>
            ) : null}
            <span className="field-hint">Службові зони «Приймання», «Відвантаження», «Брак», «В дорозі» з комірками створюються автоматично.</span>
          </>
        )}
        <div className="dialog-footer">
          <Button type="button" onClick={onClose}>
            Скасувати
          </Button>
          <Button variant="primary" type="submit" disabled={busy}>
            Зберегти
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
