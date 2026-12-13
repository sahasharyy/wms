-- Наклейки й інвентаризація (вимога власника 13.12.2026).
--
-- Перерахунок комірки з телефона несе unit_codes — наклейки, відскановані в комірці (null — жодної або
-- стара версія застосунку). Коли завідувач затверджує НЕСТАЧУ, наклейки цього товару в цій комірці стають
-- 'lost' (їх немає на складі, вивантажити чи перемістити їх не можна), якщо відомо, що їх не знайшли:
-- товару в комірці не залишилось зовсім, або наклейки цього товару сканували, а ці — ні. Якщо товар
-- рахували лише за етикеткою товару, без жодної наклейки, нічого не позначаємо — невідомо, яких коробок
-- бракує. Надлишок нічого не позначає. Наклейку, пораховану в іншій комірці того ж перерахунку, не губимо.
-- Знайдену втрачену наклейку приймають звичайним першим скануванням («Прийняття») з новою кількістю.

alter table public.unit_labels drop constraint unit_labels_status_check;
alter table public.unit_labels add constraint unit_labels_status_check check (status in ('printed', 'in_stock', 'shipped', 'lost'));
alter table public.unit_labels add column lost_at timestamptz;

alter table public.inventory_bin_counts add column unit_codes text[];

create or replace function public._accept_bin_count(c jsonb, p_device uuid, p_pusher uuid) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_id   uuid   := (c ->> 'id')::uuid;
  v_user uuid   := coalesce((c ->> 'user_id')::uuid, p_pusher);
  v_doc  uuid   := (c ->> 'document_id')::uuid;
  v_bin  uuid   := (c ->> 'bin_id')::uuid;
  v_seq  bigint := (c ->> 'device_seq')::bigint;
  v_old  inventory_bin_counts%rowtype;
  v_wh   uuid;
  v_line jsonb;
  v_server_seq bigint;
begin
  if v_id is null then perform _reject('id_required'); end if;
  select * into v_old from inventory_bin_counts where id = v_id;
  if found then
    if v_old.device_id = p_device and v_old.device_seq = v_seq and v_old.bin_id = v_bin then
      return jsonb_build_object('id', v_id, 'status', 'duplicate', 'server_seq', v_old.server_seq);
    end if;
    perform _reject('id_conflict');
  end if;
  if v_user <> p_pusher and not exists (
    select 1 from device_users where device_id = p_device and user_id = v_user
  ) then
    perform _reject('user_not_on_device');
  end if;

  select warehouse_id into v_wh from bins where id = v_bin;
  if not found then perform _reject('bin_not_found'); end if;
  if not exists (select 1 from documents where id = v_doc and type = 'inventory' and warehouse_id = v_wh) then
    perform _reject('document_not_found');
  end if;
  if not has_warehouse_role(v_user, v_wh) then perform _reject('no_access'); end if;

  insert into inventory_bin_counts (id, document_id, bin_id, warehouse_id, user_id, pushed_by, device_id, device_seq, counted_at_device, unit_codes)
  values (v_id, v_doc, v_bin, v_wh, v_user, p_pusher, p_device, v_seq, (c ->> 'counted_at_device')::timestamptz,
          -- Старі версії застосунку списку наклейок не надсилають: null — «невідомо», нічого не позначаємо.
          case when jsonb_typeof(c -> 'unit_codes') = 'array'
               then array(select upper(trim(x)) from jsonb_array_elements_text(c -> 'unit_codes') x) end)
  returning server_seq into v_server_seq;

  for v_line in select value from jsonb_array_elements(coalesce(c -> 'lines', '[]'::jsonb)) loop
    insert into inventory_count_lines (bin_count_id, product_id, qty)
    values (v_id, (v_line ->> 'product_id')::uuid, (v_line ->> 'qty')::int);
  end loop;

  return jsonb_build_object('id', v_id, 'status', 'accepted', 'server_seq', v_server_seq);
end $$;

create or replace function public.resolve_discrepancies(p_ids uuid[], p_decision text, p_note text default '') returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_wh    uuid;
  v_count int;
  v_doc   public.documents;
  v_d     public.discrepancies;
  v_delta int;
  v_moves int := 0;
  v_codes text[];
  v_lost  int := 0;
  v_n     int;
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
    -- Нестача: наклейки цього товару в комірці, яких точно не знайшли (див. шапку), втрачені — зі складу
    -- їх більше не вивантажити (знайдену приймають знову, «Прийняття»).
    if v_d.cause = 'inventory' and v_d.document_id is not null and v_delta < 0 then
      select c.unit_codes into v_codes from inventory_bin_counts c
      where c.document_id = v_d.document_id and c.bin_id = v_d.bin_id
      order by c.counted_at_device desc, c.server_seq desc limit 1;
      if coalesce(v_d.actual, 0) = 0
         or exists (select 1 from unit_labels s where s.product_id = v_d.product_id and s.label = any (coalesce(v_codes, '{}'))) then
        update unit_labels set status = 'lost', bin_id = null, warehouse_id = null, prev_warehouse_id = v_wh, lost_at = now()
        where product_id = v_d.product_id and bin_id = v_d.bin_id and status = 'in_stock' and not (label = any (coalesce(v_codes, '{}')))
          -- Наклейку, пораховану в іншій комірці цього ж перерахунку, не губимо: її просто поклали не туди.
          and not exists (select 1 from inventory_bin_counts o
                          where o.document_id = v_d.document_id and o.bin_id <> v_d.bin_id
                            and o.unit_codes @> array[unit_labels.label]);
        get diagnostics v_n = row_count;
        v_lost := v_lost + v_n;
      end if;
    end if;
  end loop;
  -- Від'ємний залишок, закритий коригуванням, не має породжувати нову розбіжність від того ж руху.
  update discrepancies set status = 'approved', resolved_by = auth.uid(), resolved_at = now() where id = any (p_ids);
  return jsonb_build_object('status', 'approve', 'document_id', v_doc.id, 'number', v_doc.number, 'movements', v_moves, 'lost_units', v_lost);
end $$;

create or replace function public._accept_movement(m jsonb, p_device uuid, p_pusher uuid) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_id      uuid    := (m ->> 'id')::uuid;
  v_user    uuid    := coalesce((m ->> 'user_id')::uuid, p_pusher);
  v_product uuid    := (m ->> 'product_id')::uuid;
  v_from    uuid    := (m ->> 'from_bin_id')::uuid;
  v_to      uuid    := (m ->> 'to_bin_id')::uuid;
  v_qty     int     := (m ->> 'qty_base')::int;
  v_doc     uuid    := (m ->> 'document_id')::uuid;
  v_seq     bigint  := (m ->> 'device_seq')::bigint;
  v_rev     uuid    := (m ->> 'reverses_movement_id')::uuid;
  v_old     movements%rowtype;
  v_doc_row documents%rowtype;
  v_from_wh uuid;  v_from_type zone_type;
  v_to_wh   uuid;  v_to_type   zone_type;
  v_is_adjustment boolean := false;
  v_is_transit_dispatch boolean := false;
  v_server_seq bigint;
  v_unit_code text := nullif(trim(coalesce(m ->> 'unit_code', '')), '');
  v_unit     unit_labels%rowtype;
begin
  if v_id is null then perform _reject('id_required'); end if;

  -- Ідемпотентність: той самий UUID з тим самим вмістом = вже прийнято.
  select * into v_old from movements where id = v_id;
  if found then
    if v_old.product_id = v_product
       and v_old.from_bin_id is not distinct from v_from
       and v_old.to_bin_id is not distinct from v_to
       and v_old.qty_base = v_qty
       and v_old.device_id = p_device
       and v_old.device_seq = v_seq then
      return jsonb_build_object('id', v_id, 'status', 'duplicate', 'server_seq', v_old.server_seq);
    end if;
    perform _reject('id_conflict');
  end if;
  if exists (select 1 from movements where device_id = p_device and device_seq = v_seq) then
    perform _reject('device_seq_conflict');
  end if;

  -- Автор: той, хто увійшов, або користувач, який раніше входив на цьому пристрої.
  if v_user <> p_pusher and not exists (
    select 1 from device_users where device_id = p_device and user_id = v_user
  ) then
    perform _reject('user_not_on_device');
  end if;

  if v_qty is null or v_qty <= 0 then perform _reject('qty_invalid'); end if;
  if not exists (select 1 from products where id = v_product) then perform _reject('product_not_found'); end if;
  if v_from is null and v_to is null then perform _reject('no_bins'); end if;

  if v_from is not null then
    select b.warehouse_id, z.type into v_from_wh, v_from_type
    from bins b join zones z on z.id = b.zone_id where b.id = v_from;
    if not found then perform _reject('bin_not_found'); end if;
  end if;
  if v_to is not null then
    select b.warehouse_id, z.type into v_to_wh, v_to_type
    from bins b join zones z on z.id = b.zone_id where b.id = v_to;
    if not found then perform _reject('bin_not_found'); end if;
  end if;

  if v_doc is not null then
    select * into v_doc_row from documents where id = v_doc;
    if not found then perform _reject('document_not_found'); end if;
    if v_doc_row.warehouse_id is distinct from coalesce(v_from_wh, v_to_wh)
       and v_doc_row.counterpart_warehouse_id is distinct from coalesce(v_to_wh, v_from_wh) then
      perform _reject('document_warehouse_mismatch');
    end if;
    v_is_adjustment := v_doc_row.type = 'adjustment';
  end if;

  if v_rev is not null and not exists (select 1 from movements where id = v_rev) then
    perform _reject('reversed_movement_not_found');
  end if;

  -- Права: автор має роль на складі джерела.
  if v_from is not null and not has_warehouse_role(v_user, v_from_wh) then
    perform _reject('no_access');
  end if;

  -- Між складами — лише у «В дорозі» отримувача за документом міжскладського переміщення.
  if v_from is not null and v_to is not null and v_from_wh <> v_to_wh then
    v_is_transit_dispatch := v_to_type = 'transit'
      and coalesce(v_doc_row.type = 'inter_transfer', false)
      and v_doc_row.warehouse_id = v_from_wh
      and v_doc_row.counterpart_warehouse_id = v_to_wh;
    if not v_is_transit_dispatch then perform _reject('cross_warehouse_requires_transfer'); end if;
  elsif v_to is not null and not has_warehouse_role(v_user, v_to_wh) then
    perform _reject('no_access');
  end if;

  -- Наклейка одиниці (штука чи коробка): її стан веде сервер, правила — тут.
  if v_unit_code is not null then
    select * into v_unit from unit_labels where label = upper(v_unit_code) for update;
    if not found then perform _reject('unit_not_found'); end if;
    if v_unit.product_id <> v_product then perform _reject('unit_product_mismatch'); end if;
    if v_from is null then
      -- Перше сканування (наклейку надруковано, на склад ще не надходила) або повернення вивантаженої:
      -- повернення — лише явно (reason = 'unit_returned'), щоб випадкове «прийняття» не воскрешало вивантажене.
      if m ->> 'reason' = 'unit_returned' then
        if v_unit.status <> 'shipped' then perform _reject('unit_not_shipped'); end if;
      elsif v_unit.status not in ('printed', 'lost') then
        -- Надрукована (перше сканування) або втрачена на інвентаризації й знайдена — приймається.
        perform _reject('unit_already_received');
      end if;
      if v_to_type not in ('receiving', 'storage') then perform _reject('unit_receipt_zone'); end if;
      if v_unit.kind = 'piece' and v_qty <> 1 then perform _reject('unit_qty_mismatch'); end if;
      update unit_labels set status = 'in_stock', qty = v_qty, warehouse_id = v_to_wh, bin_id = v_to,
                             prev_warehouse_id = null, received_at = now()
        where id = v_unit.id;
    else
      if v_unit.status <> 'in_stock' or v_unit.bin_id is distinct from v_from then perform _reject('unit_not_in_bin'); end if;
      if v_qty <> v_unit.qty then perform _reject('unit_qty_mismatch'); end if;
      if v_to is null then
        if v_from_type = 'transit' then perform _reject('unit_ship_from_transit'); end if;
        update unit_labels set status = 'shipped', bin_id = null, warehouse_id = null, prev_warehouse_id = v_from_wh,
                               shipped_at = now()
          where id = v_unit.id;
      else
        update unit_labels set bin_id = v_to, warehouse_id = v_to_wh,
                               prev_warehouse_id = case when v_to_wh <> v_from_wh then v_from_wh else prev_warehouse_id end
          where id = v_unit.id;
      end if;
    end if;
  end if;

  -- Прихід ззовні — у зону приймання (наклейка — також у зону зберігання); інакше лише коригування від завідувача.
  if v_from is null and v_to_type <> 'receiving' and v_unit_code is null
     and not (v_is_adjustment and has_warehouse_role(v_user, v_to_wh, 'warehouse_manager')) then
    perform _reject('external_receipt_not_in_receiving');
  end if;
  -- Списання — із зони відвантаження (вивантаження наклейки — з будь-якої комірки); інакше лише коригування від завідувача.
  if v_to is null and v_from_type <> 'shipping' and v_unit_code is null
     and not (v_is_adjustment and has_warehouse_role(v_user, v_from_wh, 'warehouse_manager')) then
    perform _reject('writeoff_not_from_shipping');
  end if;

  insert into movements (
    id, product_id, from_bin_id, to_bin_id, from_warehouse_id, to_warehouse_id, qty_base,
    document_id, reason, reverses_movement_id, user_id, pushed_by, device_id, device_seq, created_at_device, unit_label_id
  ) values (
    v_id, v_product, v_from, v_to, v_from_wh, v_to_wh, v_qty,
    v_doc, m ->> 'reason', v_rev, v_user, p_pusher, p_device, v_seq, (m ->> 'created_at_device')::timestamptz, v_unit.id
  ) returning server_seq into v_server_seq;

  return jsonb_build_object('id', v_id, 'status', 'accepted', 'server_seq', v_server_seq);
end $$;
