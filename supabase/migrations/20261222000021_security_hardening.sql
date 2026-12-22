-- Аудит безпеки 22.12.2026. Кожен пункт відтворено спробою обходу — tests/db/security.test.ts.
--
-- 1. push_batch перевіряв права лише автора операції, а автором міг бути будь-хто, хто колись входив
--    на тому самому телефоні. Приєднатися до чужого телефона можна, просто надіславши пакет із його
--    device_id (він видний у журналі), тож комірник міг провести коригування від імені завідувача,
--    зокрема на складі без доступу. Тепер права потрібні обом: автору й тому, хто відправляє.
-- 2. is_any_manager() не зважав на вимкнений профіль: завідувач із ще чинним токеном міняв довідник.
-- 3. documents: стан, автора й час створення можна було задати прямим запитом повз save_document.
-- 4. discrepancies: пряма зміна обходила resolve_discrepancies (і коригування), з довільним автором рішення.
-- 5. Телефон із годинником, збитим більш як на 24 доби, не міг відправити нічого (integer out of range);
--    перерахунок «з майбутнього» назавжди перекривав пізніші.
--
-- Помилки: WM046 — відвантаження закривають зміною стану, а не через complete_shipment.

-- ─────────────── Права автора й відправника ───────────────

create function public._author_and_pusher_role(p_author uuid, p_pusher uuid, p_warehouse uuid, p_min_role public.warehouse_role default 'storekeeper')
returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select public.has_warehouse_role(p_author, p_warehouse, p_min_role)
     and (p_pusher = p_author or public.has_warehouse_role(p_pusher, p_warehouse, p_min_role));
$$;
revoke all on function public._author_and_pusher_role(uuid, uuid, uuid, public.warehouse_role) from public, anon, authenticated;

-- Час телефона, який випереджає сервер більш ніж на 5 хвилин (поріг попередження в застосунку), — помилка годинника:
-- операція не могла статися пізніше, ніж її отримано.
create function public._device_time(p_at timestamptz) returns timestamptz
language sql stable set search_path = public, pg_temp as $$
  select case when p_at > now() + interval '5 minutes' then now() else p_at end;
$$;
revoke all on function public._device_time(timestamptz) from public, anon, authenticated;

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

  if v_rev is not null then
    select * into v_old from movements where id = v_rev;
    if not found then perform _reject('reversed_movement_not_found'); end if;
    -- Сторно — той самий товар у зворотному напрямку, не більше, ніж було: інакше воно спотворює факт документа.
    if v_old.product_id <> v_product or v_old.from_bin_id is distinct from v_to or v_old.to_bin_id is distinct from v_from
       or v_qty > v_old.qty_base then
      perform _reject('reversal_mismatch');
    end if;
  end if;

  -- Права: автор і той, хто відправляє, мають роль на складі джерела.
  if v_from is not null and not _author_and_pusher_role(v_user, p_pusher, v_from_wh) then
    perform _reject('no_access');
  end if;

  -- Між складами — лише у «В дорозі» отримувача за документом міжскладського переміщення.
  if v_from is not null and v_to is not null and v_from_wh <> v_to_wh then
    v_is_transit_dispatch := v_to_type = 'transit'
      and coalesce(v_doc_row.type = 'inter_transfer', false)
      and v_doc_row.warehouse_id = v_from_wh
      and v_doc_row.counterpart_warehouse_id = v_to_wh;
    if not v_is_transit_dispatch then perform _reject('cross_warehouse_requires_transfer'); end if;
  elsif v_to is not null and not _author_and_pusher_role(v_user, p_pusher, v_to_wh) then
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
     and not (v_is_adjustment and _author_and_pusher_role(v_user, p_pusher, v_to_wh, 'warehouse_manager')) then
    perform _reject('external_receipt_not_in_receiving');
  end if;
  -- Списання — із зони відвантаження (вивантаження наклейки — з будь-якої комірки); інакше лише коригування від завідувача.
  if v_to is null and v_from_type <> 'shipping' and v_unit_code is null
     and not (v_is_adjustment and _author_and_pusher_role(v_user, p_pusher, v_from_wh, 'warehouse_manager')) then
    perform _reject('writeoff_not_from_shipping');
  end if;

  insert into movements (
    id, product_id, from_bin_id, to_bin_id, from_warehouse_id, to_warehouse_id, qty_base,
    document_id, reason, reverses_movement_id, user_id, pushed_by, device_id, device_seq, created_at_device, unit_label_id
  ) values (
    v_id, v_product, v_from, v_to, v_from_wh, v_to_wh, v_qty,
    v_doc, m ->> 'reason', v_rev, v_user, p_pusher, p_device, v_seq, _device_time((m ->> 'created_at_device')::timestamptz), v_unit.id
  ) returning server_seq into v_server_seq;

  return jsonb_build_object('id', v_id, 'status', 'accepted', 'server_seq', v_server_seq);
end $$;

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
  if not _author_and_pusher_role(v_user, p_pusher, v_wh) then perform _reject('no_access'); end if;

  insert into inventory_bin_counts (id, document_id, bin_id, warehouse_id, user_id, pushed_by, device_id, device_seq, counted_at_device, unit_codes)
  values (v_id, v_doc, v_bin, v_wh, v_user, p_pusher, p_device, v_seq, _device_time((c ->> 'counted_at_device')::timestamptz),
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

create or replace function public.push_batch(p_batch jsonb) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_pusher  uuid := auth.uid();
  v_device  uuid;
  v_results jsonb := '[]'::jsonb;
  v_rec     record;
  v_res     jsonb;
  v_state   text;
  v_msg     text;
begin
  if v_pusher is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  if not exists (select 1 from profiles where user_id = v_pusher and is_active) then
    raise exception 'user_inactive' using errcode = '42501';
  end if;
  v_device := (p_batch ->> 'device_id')::uuid;
  if v_device is null then
    raise exception 'device_id_required' using errcode = '22023';
  end if;

  insert into devices (id, name, last_seen_at, last_clock_skew_ms)
  values (
    v_device,
    coalesce(p_batch ->> 'device_name', ''),
    now(),
    case when p_batch ? 'device_clock'
      -- Межі int — близько 24 діб: годинник, скинутий на 1970 рік, не має зупиняти відправлення черги.
      then greatest(-2147483647, least(2147483647, round(extract(epoch from ((p_batch ->> 'device_clock')::timestamptz - now())) * 1000)))::int
    end
  )
  on conflict (id) do update set
    last_seen_at = excluded.last_seen_at,
    last_clock_skew_ms = coalesce(excluded.last_clock_skew_ms, devices.last_clock_skew_ms),
    name = case when excluded.name <> '' then excluded.name else devices.name end;
  insert into device_users (device_id, user_id) values (v_device, v_pusher) on conflict do nothing;

  for v_rec in
    select 'movement' as kind, value as item, (value ->> 'device_seq')::bigint as seq
      from jsonb_array_elements(coalesce(p_batch -> 'movements', '[]'::jsonb))
    union all
    select 'bin_count', value, (value ->> 'device_seq')::bigint
      from jsonb_array_elements(coalesce(p_batch -> 'bin_counts', '[]'::jsonb))
    order by seq nulls first
  loop
    begin
      if v_rec.kind = 'movement' then
        v_res := _accept_movement(v_rec.item, v_device, v_pusher);
      else
        v_res := _accept_bin_count(v_rec.item, v_device, v_pusher);
      end if;
    exception when others then
      get stacked diagnostics v_state = returned_sqlstate, v_msg = message_text;
      if not (v_state like 'WM%' or v_state like '22%' or v_state like '23%') then
        raise;
      end if;
      if v_state not like 'WM%' then
        v_msg := 'invalid_data: ' || v_msg;
      end if;
      insert into rejected_records (device_id, record_id, kind, payload, error, pushed_by)
      values (v_device, coalesce(v_rec.item ->> 'id', ''), v_rec.kind, v_rec.item, v_msg, v_pusher)
      on conflict (device_id, record_id) do update set
        error = excluded.error,
        attempts = rejected_records.attempts + 1,
        received_at_server = now();
      v_res := jsonb_build_object('id', v_rec.item ->> 'id', 'status', 'rejected', 'error', v_msg);
    end;
    v_results := v_results || jsonb_build_array(v_res);
  end loop;

  return jsonb_build_object('server_time', now(), 'results', v_results);
end $$;

-- ─────────────── Вимкнений завідувач ───────────────

create or replace function public.is_any_manager() returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select public.is_owner() or exists (
    select 1
    from user_warehouses uw
    join profiles p on p.user_id = uw.user_id and p.is_active
    where uw.user_id = auth.uid() and uw.role = 'warehouse_manager'
  )
$$;

-- ─────────────── Документи й розбіжності: лише передбачені колонки ───────────────

revoke insert, update on public.documents from authenticated;
grant insert (type, warehouse_id, counterpart_warehouse_id, status, number, note, external_ref, scope_zone_id, scope_rack_id)
  on public.documents to authenticated;
grant update (status, number, note, external_ref) on public.documents to authenticated;

drop policy documents_insert on public.documents;
create policy documents_insert on public.documents for insert to authenticated
  with check (
    public.can_manage_warehouse(warehouse_id)
    or (type = 'shipment' and status = 'draft' and created_by = auth.uid() and public.my_global_role() = 'sales_manager')
  );

create or replace function public.tg_document_guard() returns trigger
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
  -- Функції security definer (complete_shipment) працюють від власника схеми, тож current_user тут — саме прямий запит.
  if new.type = 'shipment' and new.status = 'done' and old.status <> 'done' and current_user in ('authenticated', 'anon') then
    raise exception 'use_complete_shipment' using errcode = 'WM046', hint = 'Відвантаження завершується зі списанням, а не зміною стану';
  end if;
  new.number := trim(new.number);
  if new.number = '' then
    raise exception 'document_bad_payload' using errcode = 'WM034', hint = 'Номер документа не може бути порожнім';
  end if;
  return new;
end $$;

drop policy discrepancies_resolve on public.discrepancies;
revoke update (status, actual, resolved_by, resolved_at) on public.discrepancies from authenticated;
