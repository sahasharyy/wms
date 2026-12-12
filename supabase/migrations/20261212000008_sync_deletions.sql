-- Видалення в синхронізації телефонів і резерви на телефоні.
--
-- pull_changes віддає змінені рядки за sync_seq, але рядок, якого вже немає, віддати не може.
-- Позиції документа (save_document прибирає позицію) і резерви (лист відбору перебудовано)
-- видаляються фізично, тож тригер пише «надгробок» у sync_deletions з номером із того самого
-- лічильника: телефон отримує {table, id} у тому самому порядку фіксації, що й решту змін.
-- Резерви тепер теж ідуть на телефон: лист відбору — це резерви документа відвантаження.
--
-- document_totals — виконання документів (те саме, що view document_progress), яке веде тригер
-- на журналі рухів: телефон бачить поступ із рухами інших комірників, а свої ще не відправлені
-- рухи накладає зверху так само, як на залишки.

alter table public.reservations add column sync_seq bigint;
create trigger sync_seq before insert or update on public.reservations for each row execute function public.tg_set_sync_seq();
update public.reservations set qty = qty;
alter table public.reservations alter column sync_seq set not null;

create table public.sync_deletions (
  sync_seq                 bigint primary key,
  tbl                      text not null,
  row_id                   uuid not null,
  warehouse_id             uuid not null,
  counterpart_warehouse_id uuid,
  deleted_at               timestamptz not null default now()
);
create index sync_deletions_wh_idx on public.sync_deletions (warehouse_id, sync_seq);
-- Читає лише pull_changes (security definer).
alter table public.sync_deletions enable row level security;
revoke all on public.sync_deletions from anon, authenticated;
grant select on public.sync_deletions to service_role;

create function public.tg_record_deletion() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  -- Документ видалено разом із рядком (каскад): телефонам нема чого показувати.
  insert into sync_deletions (sync_seq, tbl, row_id, warehouse_id, counterpart_warehouse_id)
  select public.next_sync_seq(), tg_table_name, old.id, d.warehouse_id, d.counterpart_warehouse_id
  from documents d where d.id = old.document_id;
  return old;
end $$;
revoke all on function public.tg_record_deletion() from public, anon, authenticated;

create trigger record_deletion after delete on public.document_lines for each row execute function public.tg_record_deletion();
create trigger record_deletion after delete on public.reservations for each row execute function public.tg_record_deletion();

create table public.document_totals (
  document_id uuid not null references public.documents (id) on delete cascade,
  product_id  uuid not null references public.products (id),
  qty_done    int not null,
  sync_seq    bigint not null,
  primary key (document_id, product_id)
);
alter table public.document_totals enable row level security;
create policy document_totals_read on public.document_totals for select to authenticated
  using (exists (select 1 from public.documents d where d.id = document_id));
grant select on public.document_totals to authenticated, service_role;

create function public.tg_document_totals() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_doc uuid := new.document_id;
begin
  if v_doc is null and new.reverses_movement_id is not null then
    select document_id into v_doc from movements where id = new.reverses_movement_id;
  end if;
  if v_doc is null then return null; end if;
  insert into document_totals (document_id, product_id, qty_done, sync_seq)
  select v_doc, new.product_id, coalesce((select qty_done from document_progress where document_id = v_doc and product_id = new.product_id), 0),
         public.next_sync_seq()
  on conflict (document_id, product_id) do update set qty_done = excluded.qty_done, sync_seq = excluded.sync_seq
  where document_totals.qty_done is distinct from excluded.qty_done;
  return null;
end $$;
revoke all on function public.tg_document_totals() from public, anon, authenticated;

create trigger document_totals after insert on public.movements for each row execute function public.tg_document_totals();

insert into public.document_totals (document_id, product_id, qty_done, sync_seq)
select document_id, product_id, qty_done, public.next_sync_seq() from public.document_progress where qty_done <> 0;

create or replace function public.pull_changes(p_warehouse_id uuid, p_since bigint default 0, p_limit int default 2000)
returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v_changes jsonb;
  v_cursor  bigint;
  v_count   int;
begin
  if auth.uid() is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  if not can_read_warehouse(p_warehouse_id) then
    raise exception 'no_access' using errcode = '42501';
  end if;

  with changes as (
    select 'warehouses' as t, w.sync_seq as s, to_jsonb(w) as r
      from warehouses w where w.sync_seq > p_since
    union all
    select 'zones', z.sync_seq, to_jsonb(z)
      from zones z where z.sync_seq > p_since and (z.warehouse_id = p_warehouse_id or z.type = 'transit')
    union all
    select 'racks', r.sync_seq, to_jsonb(r)
      from racks r where r.sync_seq > p_since and r.warehouse_id = p_warehouse_id
    union all
    select 'bins', b.sync_seq, to_jsonb(b)
      from bins b join zones z on z.id = b.zone_id
      where b.sync_seq > p_since and (b.warehouse_id = p_warehouse_id or z.type = 'transit')
    union all
    select 'products', p.sync_seq, to_jsonb(p)
      from products p where p.sync_seq > p_since
    union all
    select 'pack_units', pu.sync_seq, to_jsonb(pu)
      from pack_units pu where pu.sync_seq > p_since
    union all
    select 'stock_balances', sb.sync_seq, to_jsonb(sb)
      from stock_balances sb where sb.sync_seq > p_since and sb.warehouse_id = p_warehouse_id
    union all
    select 'documents', d.sync_seq, to_jsonb(d)
      from documents d
      where d.sync_seq > p_since and (d.warehouse_id = p_warehouse_id or d.counterpart_warehouse_id = p_warehouse_id)
    union all
    select 'document_lines', dl.sync_seq, to_jsonb(dl)
      from document_lines dl join documents d on d.id = dl.document_id
      where dl.sync_seq > p_since and (d.warehouse_id = p_warehouse_id or d.counterpart_warehouse_id = p_warehouse_id)
    union all
    select 'reservations', r.sync_seq, to_jsonb(r)
      from reservations r join documents d on d.id = r.document_id
      where r.sync_seq > p_since and d.warehouse_id = p_warehouse_id
    union all
    select 'document_totals', t.sync_seq, to_jsonb(t)
      from document_totals t join documents d on d.id = t.document_id
      where t.sync_seq > p_since and (d.warehouse_id = p_warehouse_id or d.counterpart_warehouse_id = p_warehouse_id)
    union all
    select 'deleted', x.sync_seq, jsonb_build_object('table', x.tbl, 'id', x.row_id)
      from sync_deletions x
      where x.sync_seq > p_since and (x.warehouse_id = p_warehouse_id or x.counterpart_warehouse_id = p_warehouse_id)
  ),
  page as (
    select * from changes order by s limit p_limit
  )
  select coalesce(jsonb_agg(jsonb_build_object('table', t, 'seq', s, 'row', r) order by s), '[]'::jsonb),
         max(s),
         count(*)
    into v_changes, v_cursor, v_count
    from page;

  return jsonb_build_object(
    'changes', v_changes,
    'cursor', coalesce(v_cursor, p_since),
    'has_more', v_count = p_limit,
    'server_time', now()
  );
end $$;
