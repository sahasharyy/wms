-- Інвентаризація і черга розбіжностей (ТЗ, «Інвентаризація»).
--
-- Завдання — документ inventory з обсягом: увесь склад, зона (scope_zone_id), стелаж
-- (scope_rack_id) або список артикулів (позиції без кількості). Створює його create_inventory.
-- Комірник надсилає перерахунки комірок (push_batch.bin_counts, як і раніше). Наприкінці
-- транзакції відкладений тригер звіряє останній перерахунок комірки з очікуваним на момент
-- перерахунку (bin_count_diff — та сама логіка, що inventory_diff) і веде розбіжності причини
-- 'inventory': новий перерахунок замінює відкриті розбіжності цієї комірки за цим документом.
-- Завідувач вирішує resolve_discrepancies: затвердити (документ коригування з рухами від
-- службового пристрою сервера), на повторний перерахунок або відхилити без змін.
-- Розбіжності й перерахунки відкритих інвентаризацій ідуть на телефони через pull_changes.
-- Помилки: WM044 — обсяг інвентаризації не з цього складу, WM045 — розбіжність не можна вирішити.

alter table public.documents
  add column scope_zone_id uuid references public.zones (id),
  add column scope_rack_id uuid references public.racks (id);

-- ─────────────── Завдання ───────────────

create function public.create_inventory(p jsonb) returns jsonb
language plpgsql security invoker set search_path = public, pg_temp as $$
declare
  v_wh   uuid;
  v_zone uuid;
  v_rack uuid;
  v_doc  public.documents;
  v_pid  uuid;
  v_no   int := 0;
begin
  begin
    v_wh   := (p ->> 'warehouse_id')::uuid;
    v_zone := nullif(p ->> 'scope_zone_id', '')::uuid;
    v_rack := nullif(p ->> 'scope_rack_id', '')::uuid;
  exception when invalid_text_representation then
    raise exception 'document_bad_payload' using errcode = 'WM034', hint = 'Некоректні параметри інвентаризації';
  end;
  if v_wh is null or not public.can_manage_warehouse(v_wh) then
    raise exception 'document_forbidden' using errcode = 'WM035', hint = 'Інвентаризацію призначає власник або завідувач складу';
  end if;
  if v_zone is not null and not exists (select 1 from zones where id = v_zone and warehouse_id = v_wh) then
    raise exception 'inventory_scope_invalid' using errcode = 'WM044', hint = 'Зона не з цього складу';
  end if;
  if v_rack is not null and not exists (select 1 from racks where id = v_rack and warehouse_id = v_wh) then
    raise exception 'inventory_scope_invalid' using errcode = 'WM044', hint = 'Стелаж не з цього складу';
  end if;
  if jsonb_typeof(coalesce(p -> 'product_ids', '[]'::jsonb)) <> 'array' then
    raise exception 'document_bad_payload' using errcode = 'WM034', hint = 'Список артикулів — масив';
  end if;

  insert into documents (type, warehouse_id, status, note, scope_zone_id, scope_rack_id)
  values ('inventory', v_wh, 'open', coalesce(p ->> 'note', ''), v_zone, v_rack)
  returning * into v_doc;

  for v_pid in select distinct (x #>> '{}')::uuid from jsonb_array_elements(coalesce(p -> 'product_ids', '[]'::jsonb)) x loop
    if not exists (select 1 from products where id = v_pid) then
      raise exception 'document_product_invalid' using errcode = 'WM039', hint = 'Товар не знайдено';
    end if;
    v_no := v_no + 1;
    insert into document_lines (document_id, line_no, product_id, qty_expected) values (v_doc.id, v_no, v_pid, null);
  end loop;

  return jsonb_build_object('id', v_doc.id, 'number', v_doc.number);
end $$;
revoke all on function public.create_inventory(jsonb) from public, anon;
grant execute on function public.create_inventory(jsonb) to authenticated, service_role;

-- ─────────────── Розбіжності з перерахунків ───────────────

alter table public.discrepancies add column sync_seq bigint;
create trigger sync_seq before insert or update on public.discrepancies for each row execute function public.tg_set_sync_seq();
update public.discrepancies set status = status;
alter table public.discrepancies alter column sync_seq set not null;
create index discrepancies_wh_idx on public.discrepancies (warehouse_id, sync_seq);

create function public.tg_record_discrepancy_deletion() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  insert into sync_deletions (sync_seq, tbl, row_id, warehouse_id)
  values (public.next_sync_seq(), 'discrepancies', old.id, old.warehouse_id);
  return old;
end $$;
revoke all on function public.tg_record_discrepancy_deletion() from public, anon, authenticated;
create trigger record_deletion after delete on public.discrepancies for each row execute function public.tg_record_discrepancy_deletion();

-- Очікуване й пораховане для одного перерахунку: рухи свого пристрою з меншим device_seq
-- і рухи інших пристроїв, створені не пізніше часу перерахунку (як inventory_diff).
create function public.bin_count_diff(p_count_id uuid)
returns table (product_id uuid, expected int, counted int)
language sql stable set search_path = public, pg_temp as $$
  with c as (select * from inventory_bin_counts where id = p_count_id),
  expected as (
    select m.product_id, sum(case when m.to_bin_id = c.bin_id then m.qty_base else -m.qty_base end)::int as qty
    from c join movements m on (m.to_bin_id = c.bin_id or m.from_bin_id = c.bin_id)
    where (m.device_id = c.device_id and m.device_seq < c.device_seq)
       or (m.device_id <> c.device_id and m.created_at_device <= c.counted_at_device)
    group by m.product_id
  ),
  counted as (
    select l.product_id, l.qty from inventory_count_lines l where l.bin_count_id = p_count_id
  )
  select coalesce(e.product_id, k.product_id), coalesce(e.qty, 0), coalesce(k.qty, 0)
  from expected e full join counted k on k.product_id = e.product_id
  where coalesce(e.qty, 0) <> coalesce(k.qty, 0);
$$;

create function public.tg_count_discrepancies() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  -- Діє останній перерахунок комірки: старіший (прийшов пізніше з офлайн-телефона) нічого не змінює.
  if exists (
    select 1 from inventory_bin_counts c
    where c.document_id = new.document_id and c.bin_id = new.bin_id and c.id <> new.id
      and (c.counted_at_device, c.server_seq) > (new.counted_at_device, new.server_seq)
  ) then
    return null;
  end if;
  delete from discrepancies
  where document_id = new.document_id and bin_id = new.bin_id and cause = 'inventory' and status in ('open', 'recount');
  insert into discrepancies (warehouse_id, product_id, bin_id, expected, actual, cause, document_id)
  select new.warehouse_id, d.product_id, new.bin_id, d.expected, d.counted, 'inventory', new.document_id
  from bin_count_diff(new.id) d;
  return null;
end $$;
revoke all on function public.tg_count_discrepancies() from public, anon, authenticated;
-- Відкладений: позиції перерахунку вставляються після самого перерахунку в тій самій транзакції.
create constraint trigger count_discrepancies after insert on public.inventory_bin_counts
  deferrable initially deferred for each row execute function public.tg_count_discrepancies();

-- ─────────────── Рішення завідувача ───────────────

-- p_decision: 'approve' — коригування до порахованого (від'ємний залишок — до нуля),
-- 'recount' — на повторний перерахунок, 'reject' — закрити без змін.
create function public.resolve_discrepancies(p_ids uuid[], p_decision text, p_note text default '') returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_wh    uuid;
  v_count int;
  v_doc   public.documents;
  v_d     public.discrepancies;
  v_delta int;
  v_moves int := 0;
begin
  if p_decision not in ('approve', 'recount', 'reject') or coalesce(cardinality(p_ids), 0) = 0 then
    raise exception 'discrepancy_bad_request' using errcode = 'WM045', hint = 'Оберіть розбіжності й рішення';
  end if;
  select min(warehouse_id::text)::uuid, count(distinct warehouse_id) into v_wh, v_count
  from discrepancies where id = any (p_ids);
  if v_count <> 1 then
    raise exception 'discrepancy_bad_request' using errcode = 'WM045', hint = 'Розбіжності мають бути з одного складу';
  end if;
  if not public.can_manage_warehouse(v_wh) then
    raise exception 'document_forbidden' using errcode = 'WM035', hint = 'Розбіжності вирішує власник або завідувач складу';
  end if;
  perform 1 from discrepancies where id = any (p_ids) for update;
  if (select count(*) from discrepancies where id = any (p_ids) and status in ('open', 'recount')) <> cardinality(p_ids) then
    raise exception 'discrepancy_bad_request' using errcode = 'WM045', hint = 'Частину розбіжностей уже вирішено — оновіть сторінку';
  end if;

  if p_decision in ('recount', 'reject') then
    update discrepancies set status = case p_decision when 'recount' then 'recount'::discrepancy_status else 'rejected'::discrepancy_status end,
                             resolved_by = auth.uid(), resolved_at = now()
    where id = any (p_ids);
    return jsonb_build_object('status', p_decision);
  end if;

  insert into documents (type, warehouse_id, status, note)
  values ('adjustment', v_wh, 'done', coalesce(nullif(trim(p_note), ''), 'Коригування за розбіжностями'))
  returning * into v_doc;

  for v_d in select * from discrepancies where id = any (p_ids) order by bin_route_key(bin_id), product_id loop
    v_delta := case
      when v_d.cause = 'negative_balance' then
        -least(coalesce((select qty from stock_balances where product_id = v_d.product_id and bin_id = v_d.bin_id), 0), 0)
      else coalesce(v_d.actual, 0) - v_d.expected
    end;
    if v_delta <> 0 then
      insert into movements (id, product_id, from_bin_id, to_bin_id, from_warehouse_id, to_warehouse_id, qty_base, document_id, reason,
                             user_id, pushed_by, device_id, device_seq, created_at_device)
      values (gen_random_uuid(), v_d.product_id,
              case when v_delta < 0 then v_d.bin_id end, case when v_delta > 0 then v_d.bin_id end,
              case when v_delta < 0 then v_wh end, case when v_delta > 0 then v_wh end,
              abs(v_delta), v_doc.id, 'discrepancy:' || v_d.id, auth.uid(), auth.uid(),
              '00000000-0000-4000-8000-000000000001', nextval('public.server_device_seq'), now());
      v_moves := v_moves + 1;
    end if;
  end loop;
  -- Від'ємний залишок, закритий коригуванням, не має породжувати нову розбіжність від того ж руху.
  update discrepancies set status = 'approved', resolved_by = auth.uid(), resolved_at = now() where id = any (p_ids);
  return jsonb_build_object('status', 'approve', 'document_id', v_doc.id, 'number', v_doc.number, 'movements', v_moves);
end $$;
revoke all on function public.resolve_discrepancies(uuid[], text, text) from public, anon;
grant execute on function public.resolve_discrepancies(uuid[], text, text) to authenticated, service_role;

-- ─────────────── Синхронізація ───────────────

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
    select 'discrepancies', ds.sync_seq, to_jsonb(ds)
      from discrepancies ds where ds.sync_seq > p_since and ds.warehouse_id = p_warehouse_id
    union all
    -- Перерахунки відкритих інвентаризацій без позицій: телефону досить знати, яку комірку вже пораховано.
    select 'inventory_bin_counts', c.server_seq,
           jsonb_build_object('id', c.id, 'document_id', c.document_id, 'bin_id', c.bin_id, 'counted_at_device', c.counted_at_device)
      from inventory_bin_counts c join documents d on d.id = c.document_id
      where c.server_seq > p_since and c.warehouse_id = p_warehouse_id and d.status = 'open'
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
