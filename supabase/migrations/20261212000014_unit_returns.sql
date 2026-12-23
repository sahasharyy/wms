-- Повернення вивантаженого товару за наклейкою (вимога власника 12.12.2026).
--
-- Вивантажена наклейка (status = 'shipped') повертається на склад рухом ззовні з reason = 'unit_returned'
-- у зону приймання або зберігання будь-якого складу, де в автора є роль. Кількість у коробці
-- перераховують заново (повернутися могло менше); штука — завжди 1. Без цієї причини повторне
-- надходження вивантаженої наклейки, як і раніше, відхиляється (unit_already_received),
-- а повернення наклейки, яка не вивантажена, — unit_not_shipped.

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
      elsif v_unit.status <> 'printed' then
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
