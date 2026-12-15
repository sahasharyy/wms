-- Документи з веб-адмінки (етап 2: приймання з очікуваними позиціями і друком етикеток).
--
-- Номер документа видає база, коли його не задано: «ПР-K1-26-00001» — тип, склад, рік, порядковий
-- номер у межах складу, типу й року. Номер, заданий вручну (номер накладної постачальника тощо),
-- лишається як є; у межах складу номери не повторюються.
--
-- save_document зберігає документ разом із позиціями одним викликом: позиції ключуються товаром
-- (один рядок на товар), тож рядок наявного товару оновлюється на місці й зберігає свій id.
--
-- Закритий документ (done, cancelled) незмінний: ні статус, ні номер, ні позиції. Рухи за ним
-- push_batch приймає й далі — офлайн-телефон міг відсканувати товар до закриття, а журнал фіксує
-- фізичний факт; таке розходження видно в document_progress.

-- ─────────── Нумерація ───────────

create table public.document_counters (
  warehouse_id uuid not null references public.warehouses (id),
  type         public.document_type not null,
  year         int not null,
  last         int not null default 0,
  primary key (warehouse_id, type, year)
);
-- Лічильник змінює лише тригер (security definer); користувачам таблиця недоступна.
alter table public.document_counters enable row level security;
revoke all on public.document_counters from anon, authenticated;
grant select on public.document_counters to service_role;

create function public.document_prefix(p_type public.document_type) returns text
language sql immutable set search_path = public, pg_temp as $$
  select case p_type
    when 'receipt' then 'ПР'
    when 'shipment' then 'ВД'
    when 'transfer' then 'ПМ'
    when 'inter_transfer' then 'МП'
    when 'inventory' then 'ІН'
    when 'adjustment' then 'КГ'
  end
$$;

create function public.tg_document_number() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_code text;
  v_year int := extract(year from now() at time zone 'Europe/Kyiv')::int;
  v_n    int;
  v_num  text;
begin
  new.number := trim(coalesce(new.number, ''));
  if new.number <> '' then return new; end if;
  select code into v_code from warehouses where id = new.warehouse_id;
  -- Номер, уже зайнятий вручну, пропускається.
  loop
    insert into document_counters as c (warehouse_id, type, year, last)
    values (new.warehouse_id, new.type, v_year, 1)
    on conflict (warehouse_id, type, year) do update set last = c.last + 1
    returning last into v_n;
    v_num := document_prefix(new.type) || '-' || v_code || '-' || lpad((v_year % 100)::text, 2, '0') || '-' || lpad(v_n::text, 5, '0');
    exit when not exists (select 1 from documents where warehouse_id = new.warehouse_id and number = v_num);
  end loop;
  new.number := v_num;
  return new;
end $$;

revoke all on function public.tg_document_number() from public, anon, authenticated;

create trigger document_number before insert on public.documents
  for each row execute function public.tg_document_number();

create unique index documents_number_uq on public.documents (warehouse_id, number) where number <> '';

-- ─────────── Незмінність ───────────

create function public.tg_document_guard() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if new.type <> old.type or new.warehouse_id <> old.warehouse_id
     or new.counterpart_warehouse_id is distinct from old.counterpart_warehouse_id then
    raise exception 'document_immutable' using errcode = 'WM031', hint = 'Тип і склад документа не змінюються';
  end if;
  if old.status in ('done', 'cancelled')
     and (new.status <> old.status or new.number <> old.number or new.note <> old.note
          or new.external_ref is distinct from old.external_ref) then
    raise exception 'document_closed' using errcode = 'WM030', hint = 'Документ закрито: змінювати його не можна';
  end if;
  new.number := trim(new.number);
  if new.number = '' then
    raise exception 'document_bad_payload' using errcode = 'WM034', hint = 'Номер документа не може бути порожнім';
  end if;
  return new;
end $$;

create trigger guard before update on public.documents
  for each row execute function public.tg_document_guard();

create function public.tg_document_lines_guard() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_status public.document_status;
begin
  if tg_op = 'UPDATE' and new.document_id <> old.document_id then
    raise exception 'document_immutable' using errcode = 'WM031', hint = 'Позиція не переноситься в інший документ';
  end if;
  select status into v_status from documents where id = coalesce(new.document_id, old.document_id);
  -- Каскадне видалення разом із документом: документа вже немає, перевіряти нічого.
  if not found then return coalesce(new, old); end if;
  if v_status in ('done', 'cancelled') then
    raise exception 'document_closed' using errcode = 'WM030', hint = 'Документ закрито: позиції не змінюються';
  end if;
  return coalesce(new, old);
end $$;

revoke all on function public.tg_document_lines_guard() from public, anon, authenticated;

create trigger guard before insert or update or delete on public.document_lines
  for each row execute function public.tg_document_lines_guard();

-- ─────────── Збереження ───────────
--
-- p: {id?, warehouse_id (для нового), type? ('receipt'), number?, note?, external_ref?,
--     lines: [{product_id, qty_expected (ціле ≥ 0 або null — «всліпу»)}]}
-- Повертає {id, number, status}. Права — RLS документів (власник або завідувач складу).
create function public.save_document(p jsonb) returns jsonb
language plpgsql security invoker set search_path = public, pg_temp as $$
declare
  v_id    uuid;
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
    if v_pid = any (v_seen) then
      raise exception 'document_duplicate_product' using errcode = 'WM038', hint = 'Товар повторюється: одна позиція на товар';
    end if;
    if not exists (select 1 from products where id = v_pid and is_active) then
      raise exception 'document_product_invalid' using errcode = 'WM039', hint = 'Товар не знайдено або його деактивовано';
    end if;
    v_seen := v_seen || v_pid;
  end loop;

  if v_id is null then
    if coalesce(p ->> 'type', 'receipt') <> 'receipt' then
      raise exception 'document_bad_payload' using errcode = 'WM034', hint = 'З адмінки поки створюються лише документи приймання';
    end if;
    if not public.can_manage_warehouse((p ->> 'warehouse_id')::uuid) then
      raise exception 'document_forbidden' using errcode = 'WM035', hint = 'Документи складу створює власник або завідувач цього складу';
    end if;
    insert into documents (type, warehouse_id, number, note, external_ref)
    values ('receipt', (p ->> 'warehouse_id')::uuid, coalesce(p ->> 'number', ''), coalesce(p ->> 'note', ''),
            nullif(trim(coalesce(p ->> 'external_ref', '')), ''))
    returning * into v_doc;
  else
    select * into v_doc from documents where id = v_id;
    if not found then
      raise exception 'document_not_found' using errcode = 'WM036', hint = 'Документ не знайдено';
    end if;
    if not public.can_manage_warehouse(v_doc.warehouse_id) then
      raise exception 'document_forbidden' using errcode = 'WM035', hint = 'Документи складу змінює власник або завідувач цього складу';
    end if;
    if v_doc.status in ('done', 'cancelled') then
      raise exception 'document_closed' using errcode = 'WM030', hint = 'Документ закрито: змінювати його не можна';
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

revoke all on function public.save_document(jsonb) from public, anon;
grant execute on function public.save_document(jsonb) to authenticated, service_role;
revoke all on function public.document_prefix(public.document_type) from public, anon;
grant execute on function public.document_prefix(public.document_type) to authenticated, service_role;
