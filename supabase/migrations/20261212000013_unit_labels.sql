-- Унікальні наклейки товару (ТЗ доповнено 12.12.2026, вимога власника).
--
-- Товар має тип зберігання: поштучно (кожна штука — своя наклейка) або в коробці (наклейка на коробку).
-- Завідувач друкує стільки наклейок, скільки потрібно (create_unit_labels); кожна має власну мітку.
-- QR наклейки: U:<мітка товару>/<мітка наклейки> — телефон знає товар навіть офлайн.
-- На полиці товар з'являється лише після першого сканування з телефона: рух ззовні з unit_code
-- (у зону приймання або одразу на полицю зберігання). Кількість у коробці вводиться при першому
-- скануванні. Далі наклейка рухається цілою: переміщення — з тієї комірки, де вона лежить,
-- вивантаження — списання з будь-якої комірки, крім «В дорозі». Повторне перше сканування
-- тієї самої наклейки сервер відхиляє (unit_already_received).

alter table public.products
  add column storage_type text not null default 'piece' check (storage_type in ('piece', 'box'));

create table public.unit_labels (
  id                uuid primary key default gen_random_uuid(),
  product_id        uuid not null references public.products (id),
  label             text not null unique default public.gen_label() check (label ~ '^[0-9A-HJKMNP-TV-Z]{8}$'),
  kind              text not null check (kind in ('piece', 'box')),
  qty               int check (qty > 0),
  status            text not null default 'printed' check (status in ('printed', 'in_stock', 'shipped')),
  warehouse_id      uuid references public.warehouses (id),
  bin_id            uuid references public.bins (id),
  prev_warehouse_id uuid references public.warehouses (id),
  created_by        uuid references public.profiles (user_id) default auth.uid(),
  created_at        timestamptz not null default now(),
  received_at       timestamptz,
  shipped_at        timestamptz,
  sync_seq          bigint not null,
  check ((status = 'in_stock') = (bin_id is not null and warehouse_id is not null and qty is not null))
);
create index unit_labels_product_idx on public.unit_labels (product_id, status);
create index unit_labels_wh_idx on public.unit_labels (warehouse_id, sync_seq);
create index unit_labels_prev_wh_idx on public.unit_labels (prev_warehouse_id, sync_seq);
create trigger sync_seq before insert or update on public.unit_labels for each row execute function public.tg_set_sync_seq();

grant select on public.unit_labels to authenticated, service_role;
alter table public.unit_labels enable row level security;
create policy unit_labels_read on public.unit_labels for select to authenticated
  using (public.is_any_manager()
         or (warehouse_id is not null and public.can_read_warehouse(warehouse_id))
         or (prev_warehouse_id is not null and public.can_read_warehouse(prev_warehouse_id)));

alter table public.movements add column unit_label_id uuid references public.unit_labels (id);
create index movements_unit_idx on public.movements (unit_label_id) where unit_label_id is not null;

-- Друк: нові наклейки товару (тип — з картки товару). Завідувачі й власник.
create function public.create_unit_labels(p_product_id uuid, p_count int) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_product products%rowtype;
  v_out jsonb;
begin
  if not public.is_any_manager() then
    raise exception 'labels_forbidden' using errcode = 'WM050', hint = 'Наклейки друкує власник або завідувач складу';
  end if;
  select * into v_product from products where id = p_product_id;
  if not found or not v_product.is_active then
    raise exception 'product_not_found' using errcode = 'WM051', hint = 'Товар не знайдено або його вимкнено';
  end if;
  if p_count is null or p_count < 1 or p_count > 1000 then
    raise exception 'labels_count' using errcode = 'WM052', hint = 'За раз — від 1 до 1000 наклейок';
  end if;
  with ins as (
    insert into unit_labels (product_id, kind)
    select v_product.id, v_product.storage_type from generate_series(1, p_count)
    returning id, label
  )
  select jsonb_agg(jsonb_build_object('id', id, 'label', label)) into v_out from ins;
  return jsonb_build_object('product_label', v_product.label, 'kind', v_product.storage_type, 'labels', v_out);
end $$;
revoke all on function public.create_unit_labels(uuid, int) from public, anon;
grant execute on function public.create_unit_labels(uuid, int) to authenticated, service_role;

-- ─────────────── Прийом руху з телефона: правила наклейок ───────────────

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
      -- Перше сканування: наклейку надруковано, на склад ще не надходила.
      if v_unit.status <> 'printed' then perform _reject('unit_already_received'); end if;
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

-- ─────────────── Синхронізація: наклейки на телефони ───────────────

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
    -- Наклейки на цьому складі й ті, що його щойно залишили (вивантажено або переміщено на інший склад).
    select 'unit_labels', u.sync_seq, to_jsonb(u)
      from unit_labels u where u.sync_seq > p_since and (u.warehouse_id = p_warehouse_id or u.prev_warehouse_id = p_warehouse_id)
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
