-- Відвантаження: замовлення, лист відбору з резервом, зняття резерву при відборі.
--
-- Замовлення (documents.type = 'shipment') створює менеджер з продажу або завідувач через
-- save_document; воно народжується чернеткою. «Сформувати лист відбору» (release_shipment)
-- розкладає незібране на комірки зберігання за маршрутом (код стелажа, рівень, позиція) з
-- доступного залишку (залишок мінус резерви інших відкритих документів), пише резерви і
-- відкриває документ — тоді він з'являється на телефонах.
--
-- Резерв — це ще не зібране: рух за документом із комірки з резервом зменшує резерв тригером
-- (у тій самій транзакції, що й рух), тож stock_available не рахує відібране двічі.
-- Повторне формування (змінили позиції, бракувало товару) перебудовує резерви з нуля для
-- незібраного залишку. Закриття чи скасування документа знімає його резерви.
--
-- Помилки: WM040 — документ не відвантаження, WM041 — документ не в тому стані,
-- WM042 — позиція відвантаження без кількості.

-- ─────────────── Права менеджера з продажу на свої чернетки ───────────────

create policy documents_update_sales on public.documents for update to authenticated
  using (type = 'shipment' and status = 'draft' and created_by = auth.uid() and public.my_global_role() = 'sales_manager')
  with check (type = 'shipment' and status in ('draft', 'cancelled') and created_by = auth.uid());

-- Хто може змінювати позиції документа: завідувач складу (власник) або автор-менеджер чернетки.
create function public.can_edit_document(p_doc public.documents) returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select public.can_manage_warehouse(p_doc.warehouse_id)
      or (p_doc.type = 'shipment' and p_doc.status = 'draft' and p_doc.created_by = auth.uid()
          and public.my_global_role() = 'sales_manager');
$$;
revoke all on function public.can_edit_document(public.documents) from public, anon;
grant execute on function public.can_edit_document(public.documents) to authenticated, service_role;

drop policy document_lines_write on public.document_lines;
create policy document_lines_write on public.document_lines for all to authenticated
  using (exists (select 1 from public.documents d where d.id = document_id and public.can_edit_document(d)))
  with check (exists (select 1 from public.documents d where d.id = document_id and public.can_edit_document(d)));

-- ─────────────── save_document: приймання і відвантаження ───────────────

create or replace function public.save_document(p jsonb) returns jsonb
language plpgsql security invoker set search_path = public, pg_temp as $$
declare
  v_id    uuid;
  v_type  public.document_type;
  v_doc   public.documents;
  v_lines jsonb := coalesce(p -> 'lines', '[]'::jsonb);
  v_line  jsonb;
  v_pid   uuid;
  v_qty   int;
  v_seen  uuid[] := '{}';
  v_no    int := 0;
begin
  if jsonb_typeof(p) is distinct from 'object' or jsonb_typeof(v_lines) <> 'array' then
    raise exception 'document_bad_payload' using errcode = 'WM034', hint = 'Очікується документ із масивом позицій';
  end if;
  if jsonb_array_length(v_lines) > 500 then
    raise exception 'document_bad_payload' using errcode = 'WM034', hint = 'Не більше 500 позицій у документі';
  end if;
  begin
    v_id := nullif(p ->> 'id', '')::uuid;
  exception when invalid_text_representation then
    raise exception 'document_bad_payload' using errcode = 'WM034', hint = 'Некоректний id документа';
  end;

  if v_id is null then
    v_type := case coalesce(p ->> 'type', 'receipt') when 'receipt' then 'receipt'::document_type when 'shipment' then 'shipment'::document_type end;
    if v_type is null then
      raise exception 'document_bad_payload' using errcode = 'WM034', hint = 'З адмінки створюються документи приймання і відвантаження';
    end if;
  else
    select * into v_doc from documents where id = v_id;
    if not found then
      raise exception 'document_not_found' using errcode = 'WM036', hint = 'Документ не знайдено';
    end if;
    v_type := v_doc.type;
  end if;

  -- Позиції перевіряються до будь-якого запису.
  for v_line in select * from jsonb_array_elements(v_lines) loop
    begin
      v_pid := (v_line ->> 'product_id')::uuid;
      v_qty := (v_line ->> 'qty_expected')::int;
    exception when invalid_text_representation or numeric_value_out_of_range then
      raise exception 'document_bad_payload' using errcode = 'WM034', hint = 'Позиція: некоректний товар або кількість';
    end;
    if v_pid is null then
      raise exception 'document_bad_payload' using errcode = 'WM034', hint = 'Позиція без товару';
    end if;
    if v_qty is not null and (v_qty < 0 or v_qty > 10000000) then
      raise exception 'document_qty_out_of_range' using errcode = 'WM037', hint = 'Кількість — ціле число від 0 до 10 000 000';
    end if;
    if v_type = 'shipment' and (v_qty is null or v_qty = 0) then
      raise exception 'shipment_qty_required' using errcode = 'WM042', hint = 'У замовленні на відвантаження кожна позиція має кількість більше нуля';
    end if;
    if v_pid = any (v_seen) then
      raise exception 'document_duplicate_product' using errcode = 'WM038', hint = 'Товар повторюється: одна позиція на товар';
    end if;
    if not exists (select 1 from products where id = v_pid and is_active) then
      raise exception 'document_product_invalid' using errcode = 'WM039', hint = 'Товар не знайдено або його деактивовано';
    end if;
    v_seen := v_seen || v_pid;
  end loop;

  if v_id is null then
    if not (public.can_manage_warehouse((p ->> 'warehouse_id')::uuid)
            or (v_type = 'shipment' and public.my_global_role() = 'sales_manager')) then
      raise exception 'document_forbidden' using errcode = 'WM035', hint = 'Документи складу створює власник або завідувач цього складу, замовлення — також менеджер з продажу';
    end if;
    insert into documents (type, warehouse_id, status, number, note, external_ref)
    values (v_type, (p ->> 'warehouse_id')::uuid,
            case when v_type = 'shipment' then 'draft'::document_status else 'open'::document_status end,
            coalesce(p ->> 'number', ''), coalesce(p ->> 'note', ''),
            nullif(trim(coalesce(p ->> 'external_ref', '')), ''))
    returning * into v_doc;
  else
    if v_doc.status in ('done', 'cancelled') then
      raise exception 'document_closed' using errcode = 'WM030', hint = 'Документ закрито: змінювати його не можна';
    end if;
    if not public.can_edit_document(v_doc) then
      raise exception 'document_forbidden' using errcode = 'WM035', hint = 'Документ змінює власник або завідувач складу, чернетку замовлення — також її автор';
    end if;
    update documents set
      number       = coalesce(nullif(trim(p ->> 'number'), ''), number),
      note         = coalesce(p ->> 'note', note),
      external_ref = case when p ? 'external_ref' then nullif(trim(coalesce(p ->> 'external_ref', '')), '') else external_ref end
    where id = v_id
    returning * into v_doc;
  end if;

  delete from document_lines where document_id = v_doc.id and not (product_id = any (v_seen));
  for v_line in select * from jsonb_array_elements(v_lines) loop
    v_no  := v_no + 1;
    v_pid := (v_line ->> 'product_id')::uuid;
    v_qty := (v_line ->> 'qty_expected')::int;
    if exists (select 1 from document_lines where document_id = v_doc.id and product_id = v_pid) then
      -- Без змін — без нового sync_seq, щоб телефони не тягнули те саме.
      update document_lines set qty_expected = v_qty, line_no = v_no
      where document_id = v_doc.id and product_id = v_pid
        and (qty_expected is distinct from v_qty or line_no <> v_no);
    else
      insert into document_lines (document_id, line_no, product_id, qty_expected) values (v_doc.id, v_no, v_pid, v_qty);
    end if;
  end loop;

  return jsonb_build_object('id', v_doc.id, 'number', v_doc.number, 'status', v_doc.status);
exception
  when unique_violation then
    raise exception 'document_number_taken' using errcode = 'WM033', hint = 'Документ з таким номером на цьому складі вже є';
end $$;

-- ─────────────── Лист відбору ───────────────

-- Порядок обходу складу: стелаж, рівень, позиція; комірки поза стелажами — за кодом у кінці.
create function public.bin_route_key(p_bin uuid) returns text
language sql stable set search_path = public, pg_temp as $$
  select coalesce(r.code, '~') || '|' || lpad(coalesce(b.level, 0)::text, 4, '0') || '|' || lpad(coalesce(b.position, 0)::text, 4, '0') || '|' || b.code
  from bins b left join racks r on r.id = b.rack_id where b.id = p_bin;
$$;
grant execute on function public.bin_route_key(uuid) to authenticated, service_role;

-- Формує (або перебудовує) лист відбору. Повертає {status, shortages: [{product_id, missing}]}.
create function public.release_shipment(p_document_id uuid) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_doc       public.documents;
  v_line      record;
  v_bin       record;
  v_need      int;
  v_take      int;
  v_shortages jsonb := '[]'::jsonb;
begin
  select * into v_doc from documents where id = p_document_id for update;
  if not found then
    raise exception 'document_not_found' using errcode = 'WM036', hint = 'Документ не знайдено';
  end if;
  if not public.can_manage_warehouse(v_doc.warehouse_id) then
    raise exception 'document_forbidden' using errcode = 'WM035', hint = 'Лист відбору формує власник або завідувач складу';
  end if;
  if v_doc.type <> 'shipment' then
    raise exception 'not_a_shipment' using errcode = 'WM040', hint = 'Лист відбору формується лише для відвантаження';
  end if;
  if v_doc.status not in ('draft', 'open') then
    raise exception 'document_closed' using errcode = 'WM030', hint = 'Документ закрито: змінювати його не можна';
  end if;
  if not exists (select 1 from document_lines where document_id = v_doc.id) then
    raise exception 'shipment_qty_required' using errcode = 'WM042', hint = 'У замовленні немає позицій';
  end if;

  -- Однакові залишки двох замовлень не мають розійтися на обидва: формування листів по складу — по черзі.
  perform pg_advisory_xact_lock(hashtext('release_shipment'), hashtext(v_doc.warehouse_id::text));

  delete from reservations where document_id = v_doc.id;

  for v_line in
    select l.product_id, l.qty_expected - coalesce(t.qty_done, 0) as need
    from document_lines l
    left join document_totals t on t.document_id = l.document_id and t.product_id = l.product_id
    where l.document_id = v_doc.id
    order by l.line_no
  loop
    v_need := greatest(v_line.need, 0);
    for v_bin in
      select a.bin_id, a.available
      from stock_available a
      join bins b on b.id = a.bin_id and b.is_active
      join zones z on z.id = b.zone_id and z.type = 'storage'
      where a.product_id = v_line.product_id and a.warehouse_id = v_doc.warehouse_id and a.available > 0
      order by public.bin_route_key(a.bin_id)
    loop
      exit when v_need <= 0;
      v_take := least(v_need, v_bin.available);
      insert into reservations (document_id, product_id, bin_id, qty) values (v_doc.id, v_line.product_id, v_bin.bin_id, v_take);
      v_need := v_need - v_take;
    end loop;
    if v_need > 0 then
      v_shortages := v_shortages || jsonb_build_object('product_id', v_line.product_id, 'missing', v_need);
    end if;
  end loop;

  if v_doc.status = 'draft' then
    update documents set status = 'open' where id = v_doc.id;
  end if;
  return jsonb_build_object('status', 'open', 'shortages', v_shortages);
end $$;
revoke all on function public.release_shipment(uuid) from public, anon;
grant execute on function public.release_shipment(uuid) to authenticated, service_role;

-- ─────────────── Відбір знімає резерв ───────────────

create function public.tg_consume_reservation() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_res public.reservations;
begin
  if new.document_id is null or new.from_bin_id is null or new.reverses_movement_id is not null then return null; end if;
  select * into v_res from reservations
  where document_id = new.document_id and product_id = new.product_id and bin_id = new.from_bin_id
  order by created_at limit 1 for update;
  if not found then return null; end if;
  if v_res.qty <= new.qty_base then
    delete from reservations where id = v_res.id;
  else
    update reservations set qty = qty - new.qty_base where id = v_res.id;
  end if;
  return null;
end $$;
revoke all on function public.tg_consume_reservation() from public, anon, authenticated;
create trigger consume_reservation after insert on public.movements for each row execute function public.tg_consume_reservation();

-- Закритий документ резерву не тримає.
create function public.tg_release_reservations() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if new.status in ('done', 'cancelled') and old.status not in ('done', 'cancelled') then
    delete from reservations where document_id = new.id;
  end if;
  return null;
end $$;
revoke all on function public.tg_release_reservations() from public, anon, authenticated;
create trigger release_reservations after update of status on public.documents for each row execute function public.tg_release_reservations();

-- ─────────────── Завершення відвантаження ───────────────

-- Рухи, які робить сервер (списання при завершенні документа), записуються від цього
-- «пристрою»: журнал лишається єдиним джерелом залишків, і в кожного руху є автор (завідувач).
insert into public.devices (id, name) values ('00000000-0000-4000-8000-000000000001', 'Сервер: завершення документів')
on conflict (id) do nothing;
create sequence public.server_device_seq;

-- Завершити відвантаження: списати з комірок зони відвантаження те, що відібрано за документом
-- і ще там лежить (не більше залишку комірки), і закрити документ (резерви знімає тригер).
-- Повертає {written_off: [{product_id, bin_id, qty}]}.
create function public.complete_shipment(p_document_id uuid) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_doc  public.documents;
  v_row  record;
  v_out  jsonb := '[]'::jsonb;
begin
  select * into v_doc from documents where id = p_document_id for update;
  if not found then
    raise exception 'document_not_found' using errcode = 'WM036', hint = 'Документ не знайдено';
  end if;
  if not public.can_manage_warehouse(v_doc.warehouse_id) then
    raise exception 'document_forbidden' using errcode = 'WM035', hint = 'Відвантаження завершує власник або завідувач складу';
  end if;
  if v_doc.type <> 'shipment' then
    raise exception 'not_a_shipment' using errcode = 'WM040', hint = 'Це не відвантаження';
  end if;
  if v_doc.status not in ('draft', 'open') then
    raise exception 'document_closed' using errcode = 'WM030', hint = 'Документ закрито: змінювати його не можна';
  end if;

  for v_row in
    with net as (
      select x.bin_id, x.product_id, sum(x.qty)::int as qty
      from (
        select m.to_bin_id as bin_id, m.product_id, m.qty_base as qty from movements m where m.document_id = v_doc.id and m.to_bin_id is not null
        union all
        select m.from_bin_id, m.product_id, -m.qty_base from movements m where m.document_id = v_doc.id and m.from_bin_id is not null
      ) x
      join bins b on b.id = x.bin_id
      join zones z on z.id = b.zone_id and z.type = 'shipping'
      group by x.bin_id, x.product_id
    )
    select n.bin_id, n.product_id, least(n.qty, coalesce(s.qty, 0)) as qty
    from net n left join stock_balances s on s.bin_id = n.bin_id and s.product_id = n.product_id
    where least(n.qty, coalesce(s.qty, 0)) > 0
    order by public.bin_route_key(n.bin_id), n.product_id
  loop
    insert into movements (id, product_id, from_bin_id, to_bin_id, from_warehouse_id, to_warehouse_id, qty_base, document_id, reason,
                           user_id, pushed_by, device_id, device_seq, created_at_device)
    values (gen_random_uuid(), v_row.product_id, v_row.bin_id, null, v_doc.warehouse_id, null, v_row.qty, v_doc.id, 'shipment_complete',
            auth.uid(), auth.uid(), '00000000-0000-4000-8000-000000000001', nextval('public.server_device_seq'), now());
    v_out := v_out || jsonb_build_object('product_id', v_row.product_id, 'bin_id', v_row.bin_id, 'qty', v_row.qty);
  end loop;

  update documents set status = 'done' where id = v_doc.id;
  return jsonb_build_object('written_off', v_out);
end $$;
revoke all on function public.complete_shipment(uuid) from public, anon;
grant execute on function public.complete_shipment(uuid) to authenticated, service_role;
