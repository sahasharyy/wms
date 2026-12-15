-- Переміщення між складами через зону «В дорозі» складу-отримувача (ТЗ, «Переміщення»).
--
-- Документ inter_transfer: warehouse_id — відправник, counterpart_warehouse_id — отримувач.
-- Відправник рухає товар у комірку «В дорозі» отримувача (push_batch уже дозволяє лише так і лише
-- за таким документом), отримувач — із неї у свою зону приймання. Обидва кроки — рухи з id
-- документа; transfer_progress рахує «відправлено» і «прийнято», різниця — товар у дорозі.
-- Помилка WM043 — склад-отримувач не вказано або він той самий.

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
  v_counterpart uuid;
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
    v_type := case coalesce(p ->> 'type', 'receipt')
      when 'receipt' then 'receipt'::document_type
      when 'shipment' then 'shipment'::document_type
      when 'inter_transfer' then 'inter_transfer'::document_type
    end;
    if v_type is null then
      raise exception 'document_bad_payload' using errcode = 'WM034', hint = 'З адмінки створюються документи приймання, відвантаження і переміщення між складами';
    end if;
    if v_type = 'inter_transfer' then
      begin
        v_counterpart := nullif(p ->> 'counterpart_warehouse_id', '')::uuid;
      exception when invalid_text_representation then
        v_counterpart := null;
      end;
      if v_counterpart is null or v_counterpart = (p ->> 'warehouse_id')::uuid
         or not exists (select 1 from warehouses where id = v_counterpart and is_active) then
        raise exception 'transfer_counterpart_invalid' using errcode = 'WM043', hint = 'Оберіть склад-отримувач, відмінний від складу-відправника';
      end if;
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
    if v_type in ('shipment', 'inter_transfer') and (v_qty is null or v_qty = 0) then
      raise exception 'shipment_qty_required' using errcode = 'WM042', hint = 'Кожна позиція має кількість більше нуля';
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
    insert into documents (type, warehouse_id, counterpart_warehouse_id, status, number, note, external_ref)
    values (v_type, (p ->> 'warehouse_id')::uuid, v_counterpart,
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

-- Відправлено / прийнято за документами міжскладського переміщення.
create view public.transfer_progress with (security_invoker = true) as
with effective as (
  select
    m.document_id, m.product_id,
    case when m.reverses_movement_id is null then m.qty_base else -m.qty_base end as qty,
    case when m.reverses_movement_id is null then m.from_bin_id else o.from_bin_id end as from_bin_id,
    case when m.reverses_movement_id is null then m.to_bin_id else o.to_bin_id end as to_bin_id
  from movements m
  left join movements o on o.id = m.reverses_movement_id
  where coalesce(m.document_id, o.document_id) is not null
),
moved as (
  select e.document_id, e.product_id,
    sum(case when tz.type = 'transit' and (fz.type is distinct from 'transit') then e.qty else 0 end)::int as dispatched,
    sum(case when fz.type = 'transit' and (tz.type is distinct from 'transit') then e.qty else 0 end)::int as received
  from effective e
  join documents d on d.id = e.document_id and d.type = 'inter_transfer'
  left join bins fb on fb.id = e.from_bin_id left join zones fz on fz.id = fb.zone_id
  left join bins tb on tb.id = e.to_bin_id left join zones tz on tz.id = tb.zone_id
  group by e.document_id, e.product_id
),
planned as (
  select l.document_id, l.product_id, sum(l.qty_expected)::int as qty_expected
  from document_lines l join documents d on d.id = l.document_id and d.type = 'inter_transfer'
  group by l.document_id, l.product_id
)
select
  coalesce(p.document_id, m.document_id) as document_id,
  coalesce(p.product_id, m.product_id) as product_id,
  p.qty_expected,
  coalesce(m.dispatched, 0) as dispatched,
  coalesce(m.received, 0) as received
from planned p
full join moved m on m.document_id = p.document_id and m.product_id = p.product_id;
grant select on public.transfer_progress to authenticated, service_role;
