-- WMS: початкова схема (ТЗ 1.1, етап 1 «Фундамент»).
-- Журнал рухів — джерело правди; залишки й виконання документів похідні від нього.
-- Телефони пишуть лише через push_batch, читають через pull_changes.

-- ───────────────────────── Типи ─────────────────────────

create type public.global_role as enum ('sales_manager', 'owner');
create type public.warehouse_role as enum ('storekeeper', 'warehouse_manager');
create type public.zone_type as enum ('storage', 'receiving', 'shipping', 'defect', 'transit');
create type public.document_type as enum ('receipt', 'shipment', 'transfer', 'inter_transfer', 'inventory', 'adjustment');
create type public.document_status as enum ('draft', 'open', 'done', 'cancelled');
create type public.discrepancy_cause as enum ('negative_balance', 'short_pick', 'inventory');
create type public.discrepancy_status as enum ('open', 'recount', 'approved', 'rejected');

-- ─────────────── Послідовність синхронізації ───────────────
-- Один лічильник на всі зміни, які забирають телефони. Advisory-lock до кінця
-- транзакції гарантує, що номери видно в порядку фіксації: клієнт, який бачить
-- номер N, уже бачить усі номери менші за N, тож курсор нічого не пропускає.

create sequence public.sync_seq;

create function public.next_sync_seq() returns bigint
language plpgsql set search_path = public, pg_temp as $$
begin
  perform pg_advisory_xact_lock(7001);
  return nextval('public.sync_seq');
end $$;

create function public.tg_set_sync_seq() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  new.sync_seq := public.next_sync_seq();
  return new;
end $$;

create function public.tg_touch_updated_at() returns trigger
language plpgsql as $$
begin
  new.updated_at := now();
  return new;
end $$;

-- Мітка для QR: 8 символів Crockford Base32 (без I, L, O, U), незмінна.
create function public.gen_label() returns text
language sql volatile as $$
  select string_agg(substr('0123456789ABCDEFGHJKMNPQRSTVWXYZ', 1 + floor(random() * 32)::int, 1), '')
  from generate_series(1, 8)
$$;

-- ───────────────────────── Користувачі ─────────────────────────

create table public.profiles (
  user_id     uuid primary key references auth.users (id) on delete cascade,
  full_name   text not null default '',
  global_role public.global_role,
  is_active   boolean not null default true,
  created_at  timestamptz not null default now()
);

-- ───────────────────────── Склади і лейаут ─────────────────────────

create table public.warehouses (
  id              uuid primary key default gen_random_uuid(),
  code            text not null unique check (code ~ '^[A-Z0-9]{1,6}$'),
  name            text not null,
  address         text not null default '',
  layout_width_m  numeric(8, 2) not null default 50 check (layout_width_m > 0),
  layout_height_m numeric(8, 2) not null default 30 check (layout_height_m > 0),
  external_id     text unique,
  is_active       boolean not null default true,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  sync_seq        bigint not null
);

create table public.user_warehouses (
  user_id      uuid not null references public.profiles (user_id) on delete cascade,
  warehouse_id uuid not null references public.warehouses (id),
  role         public.warehouse_role not null,
  primary key (user_id, warehouse_id)
);

create table public.zones (
  id           uuid primary key default gen_random_uuid(),
  warehouse_id uuid not null references public.warehouses (id),
  code         text not null,
  name         text not null,
  type         public.zone_type not null,
  x            numeric(8, 2) not null default 0,
  y            numeric(8, 2) not null default 0,
  width        numeric(8, 2) not null default 0,
  height       numeric(8, 2) not null default 0,
  deleted_at   timestamptz,
  sync_seq     bigint not null,
  unique (id, warehouse_id)
);
create unique index zones_code_uq on public.zones (warehouse_id, code) where deleted_at is null;

create table public.racks (
  id             uuid primary key default gen_random_uuid(),
  warehouse_id   uuid not null,
  zone_id        uuid not null,
  code           text not null,
  label          text not null unique default public.gen_label() check (label ~ '^[0-9A-HJKMNP-TV-Z]{8}$'),
  x              numeric(8, 2) not null default 0,
  y              numeric(8, 2) not null default 0,
  rotation       smallint not null default 0 check (rotation in (0, 90, 180, 270)),
  width          numeric(8, 2) not null default 1 check (width > 0),
  depth          numeric(8, 2) not null default 1 check (depth > 0),
  levels_count   int not null check (levels_count > 0),
  bins_per_level int not null check (bins_per_level > 0),
  deleted_at     timestamptz,
  sync_seq       bigint not null,
  foreign key (zone_id, warehouse_id) references public.zones (id, warehouse_id),
  unique (id, zone_id)
);
create unique index racks_code_uq on public.racks (warehouse_id, code) where deleted_at is null;

-- Комірка належить зоні; стелаж є лише в зонах зберігання.
create table public.bins (
  id           uuid primary key default gen_random_uuid(),
  warehouse_id uuid not null,
  zone_id      uuid not null,
  rack_id      uuid,
  level        int,
  position     int,
  code         text not null,
  label        text not null unique default public.gen_label() check (label ~ '^[0-9A-HJKMNP-TV-Z]{8}$'),
  is_active    boolean not null default true,
  sync_seq     bigint not null,
  foreign key (zone_id, warehouse_id) references public.zones (id, warehouse_id),
  foreign key (rack_id, zone_id) references public.racks (id, zone_id),
  check (rack_id is null or (level is not null and position is not null)),
  unique (warehouse_id, code)
);

-- ───────────────────────── Товари ─────────────────────────

create table public.products (
  id          uuid primary key default gen_random_uuid(),
  sku         text not null unique,
  name        text not null,
  base_unit   text not null default 'шт',
  label       text not null unique default public.gen_label() check (label ~ '^[0-9A-HJKMNP-TV-Z]{8}$'),
  external_id text unique,
  is_active   boolean not null default true,
  sync_seq    bigint not null
);

-- Коефіцієнт не змінюється: інша кількість у коробці = нова упаковка з новою міткою.
create table public.pack_units (
  id         uuid primary key default gen_random_uuid(),
  product_id uuid not null references public.products (id),
  name       text not null,
  factor     int not null check (factor > 0),
  label      text not null unique default public.gen_label() check (label ~ '^[0-9A-HJKMNP-TV-Z]{8}$'),
  is_active  boolean not null default true,
  sync_seq   bigint not null
);

create function public.tg_pack_unit_factor_immutable() returns trigger
language plpgsql as $$
begin
  if new.factor <> old.factor or new.product_id <> old.product_id then
    raise exception 'pack_unit_factor_immutable' using errcode = 'WM001',
      hint = 'Створіть нову упаковку з новою міткою, а стару деактивуйте';
  end if;
  return new;
end $$;

-- ───────────────────────── Пристрої ─────────────────────────

create table public.devices (
  id                 uuid primary key,
  name               text not null default '',
  last_seen_at       timestamptz,
  last_clock_skew_ms int
);

create table public.device_users (
  device_id      uuid not null references public.devices (id),
  user_id        uuid not null references public.profiles (user_id),
  first_login_at timestamptz not null default now(),
  primary key (device_id, user_id)
);

-- ───────────────────────── Документи ─────────────────────────

create table public.documents (
  id                       uuid primary key default gen_random_uuid(),
  type                     public.document_type not null,
  warehouse_id             uuid not null references public.warehouses (id),
  counterpart_warehouse_id uuid references public.warehouses (id),
  status                   public.document_status not null default 'open',
  number                   text not null default '',
  note                     text not null default '',
  created_by               uuid references public.profiles (user_id) default auth.uid(),
  external_ref             text,
  created_at               timestamptz not null default now(),
  updated_at               timestamptz not null default now(),
  sync_seq                 bigint not null,
  check ((type = 'inter_transfer') = (counterpart_warehouse_id is not null)),
  check (counterpart_warehouse_id is distinct from warehouse_id)
);

-- Лише план. Факт обчислюється з журналу (view document_progress).
create table public.document_lines (
  id           uuid primary key default gen_random_uuid(),
  document_id  uuid not null references public.documents (id) on delete cascade,
  line_no      int not null default 0,
  product_id   uuid not null references public.products (id),
  bin_id       uuid references public.bins (id),
  qty_expected int check (qty_expected >= 0),
  sync_seq     bigint not null
);

create table public.reservations (
  id          uuid primary key default gen_random_uuid(),
  document_id uuid not null references public.documents (id) on delete cascade,
  product_id  uuid not null references public.products (id),
  bin_id      uuid not null references public.bins (id),
  qty         int not null check (qty > 0),
  created_at  timestamptz not null default now()
);

-- ───────────────────────── Журнал рухів ─────────────────────────

create table public.movements (
  id                   uuid primary key,
  product_id           uuid not null references public.products (id),
  from_bin_id          uuid references public.bins (id),
  to_bin_id            uuid references public.bins (id),
  from_warehouse_id    uuid references public.warehouses (id),
  to_warehouse_id      uuid references public.warehouses (id),
  qty_base             int not null check (qty_base > 0),
  document_id          uuid references public.documents (id),
  reason               text,
  reverses_movement_id uuid references public.movements (id),
  user_id              uuid not null references public.profiles (user_id),
  pushed_by            uuid not null references public.profiles (user_id),
  device_id            uuid not null references public.devices (id),
  device_seq           bigint not null check (device_seq > 0),
  created_at_device    timestamptz not null,
  received_at_server   timestamptz not null default now(),
  server_seq           bigint not null unique,
  unique (device_id, device_seq),
  check (from_bin_id is not null or to_bin_id is not null),
  check (from_bin_id is distinct from to_bin_id)
);
create index movements_from_idx on public.movements (from_bin_id, product_id);
create index movements_to_idx on public.movements (to_bin_id, product_id);
create index movements_document_idx on public.movements (document_id) where document_id is not null;

create function public.tg_movement_seq() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  new.server_seq := public.next_sync_seq();
  return new;
end $$;

create function public.tg_immutable() returns trigger
language plpgsql as $$
begin
  raise exception '% is append-only: correct mistakes with a reversing record', tg_table_name
    using errcode = 'WM002';
end $$;

-- Записи, які сервер не прийняв. Нічого не губиться: завідувач розбирає їх в адмінці.
create table public.rejected_records (
  id                 bigint generated always as identity primary key,
  device_id          uuid not null,
  record_id          text not null,
  kind               text not null,
  payload            jsonb not null,
  error              text not null,
  pushed_by          uuid not null,
  attempts           int not null default 1,
  received_at_server timestamptz not null default now(),
  unique (device_id, record_id)
);

-- ───────────────────────── Залишки ─────────────────────────

create table public.stock_balances (
  product_id   uuid not null references public.products (id),
  bin_id       uuid not null references public.bins (id),
  warehouse_id uuid not null references public.warehouses (id),
  qty          int not null,
  sync_seq     bigint not null,
  primary key (product_id, bin_id)
);
create index stock_balances_wh_idx on public.stock_balances (warehouse_id, sync_seq);

create table public.discrepancies (
  id           uuid primary key default gen_random_uuid(),
  warehouse_id uuid not null references public.warehouses (id),
  product_id   uuid not null references public.products (id),
  bin_id       uuid not null references public.bins (id),
  expected     int not null,
  actual       int,
  cause        public.discrepancy_cause not null,
  status       public.discrepancy_status not null default 'open',
  movement_id  uuid references public.movements (id),
  document_id  uuid references public.documents (id),
  created_at   timestamptz not null default now(),
  resolved_by  uuid references public.profiles (user_id),
  resolved_at  timestamptz
);
create unique index discrepancies_one_open_negative
  on public.discrepancies (product_id, bin_id)
  where cause = 'negative_balance' and status in ('open', 'recount');

create function public.tg_apply_movement() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_qty int;
begin
  if new.from_bin_id is not null then
    insert into stock_balances as s (product_id, bin_id, warehouse_id, qty)
    values (new.product_id, new.from_bin_id, new.from_warehouse_id, -new.qty_base)
    on conflict (product_id, bin_id) do update set qty = s.qty - new.qty_base
    returning qty into v_qty;

    -- Від'ємний залишок не відхиляємо: товар фізично вже переміщено.
    if v_qty < 0 then
      insert into discrepancies (warehouse_id, product_id, bin_id, expected, cause, movement_id, document_id)
      values (new.from_warehouse_id, new.product_id, new.from_bin_id, v_qty, 'negative_balance', new.id, new.document_id)
      on conflict (product_id, bin_id) where cause = 'negative_balance' and status in ('open', 'recount')
      do update set expected = excluded.expected;
    end if;
  end if;

  if new.to_bin_id is not null then
    insert into stock_balances as s (product_id, bin_id, warehouse_id, qty)
    values (new.product_id, new.to_bin_id, new.to_warehouse_id, new.qty_base)
    on conflict (product_id, bin_id) do update set qty = s.qty + new.qty_base;
  end if;
  return null;
end $$;

-- ───────────────────────── Інвентаризація ─────────────────────────

create table public.inventory_bin_counts (
  id                 uuid primary key,
  document_id        uuid not null references public.documents (id),
  bin_id             uuid not null references public.bins (id),
  warehouse_id       uuid not null references public.warehouses (id),
  user_id            uuid not null references public.profiles (user_id),
  pushed_by          uuid not null references public.profiles (user_id),
  device_id          uuid not null references public.devices (id),
  device_seq         bigint not null check (device_seq > 0),
  counted_at_device  timestamptz not null,
  received_at_server timestamptz not null default now(),
  server_seq         bigint not null unique,
  unique (device_id, device_seq)
);

create table public.inventory_count_lines (
  bin_count_id uuid not null references public.inventory_bin_counts (id),
  product_id   uuid not null references public.products (id),
  qty          int not null check (qty >= 0),
  primary key (bin_count_id, product_id)
);

-- ───────────────────────── Тригери ─────────────────────────

create trigger sync_seq before insert or update on public.warehouses for each row execute function public.tg_set_sync_seq();
create trigger sync_seq before insert or update on public.zones for each row execute function public.tg_set_sync_seq();
create trigger sync_seq before insert or update on public.racks for each row execute function public.tg_set_sync_seq();
create trigger sync_seq before insert or update on public.bins for each row execute function public.tg_set_sync_seq();
create trigger sync_seq before insert or update on public.products for each row execute function public.tg_set_sync_seq();
create trigger sync_seq before insert or update on public.pack_units for each row execute function public.tg_set_sync_seq();
create trigger sync_seq before insert or update on public.documents for each row execute function public.tg_set_sync_seq();
create trigger sync_seq before insert or update on public.document_lines for each row execute function public.tg_set_sync_seq();
create trigger sync_seq before insert or update on public.stock_balances for each row execute function public.tg_set_sync_seq();

create trigger touch before update on public.warehouses for each row execute function public.tg_touch_updated_at();
create trigger touch before update on public.documents for each row execute function public.tg_touch_updated_at();

create trigger factor_immutable before update on public.pack_units for each row execute function public.tg_pack_unit_factor_immutable();

create trigger server_seq before insert on public.movements for each row execute function public.tg_movement_seq();
create trigger server_seq before insert on public.inventory_bin_counts for each row execute function public.tg_movement_seq();
create trigger immutable before update or delete on public.movements for each row execute function public.tg_immutable();
create trigger immutable before update or delete on public.inventory_bin_counts for each row execute function public.tg_immutable();
create trigger immutable before update or delete on public.inventory_count_lines for each row execute function public.tg_immutable();
create trigger apply after insert on public.movements for each row execute function public.tg_apply_movement();

-- Службові зони з коміркою за замовчуванням створюються разом зі складом.
create function public.tg_create_service_zones() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_zone record;
  v_zone_id uuid;
begin
  for v_zone in
    select * from (values
      ('RCV', 'Приймання', 'receiving'::zone_type),
      ('SHP', 'Відвантаження', 'shipping'::zone_type),
      ('DEF', 'Брак', 'defect'::zone_type),
      ('TRN', 'В дорозі', 'transit'::zone_type)
    ) as z (code, name, type)
  loop
    insert into zones (warehouse_id, code, name, type)
    values (new.id, v_zone.code, v_zone.name, v_zone.type)
    returning id into v_zone_id;
    insert into bins (warehouse_id, zone_id, code) values (new.id, v_zone_id, v_zone.code);
  end loop;
  return null;
end $$;
create trigger service_zones after insert on public.warehouses for each row execute function public.tg_create_service_zones();

-- Лейаут не можна змінити так, щоб «загубити» товар.
create function public.bin_has_stock(p_bin_id uuid) returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select exists (select 1 from stock_balances where bin_id = p_bin_id and qty <> 0)
$$;

create function public.tg_protect_bin() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if tg_op = 'DELETE' then
    if public.bin_has_stock(old.id) then
      raise exception 'bin_has_stock' using errcode = 'WM001';
    end if;
    return old;
  end if;
  if old.is_active and not new.is_active and public.bin_has_stock(old.id) then
    raise exception 'bin_has_stock' using errcode = 'WM001';
  end if;
  if new.zone_id <> old.zone_id or new.warehouse_id <> old.warehouse_id then
    if public.bin_has_stock(old.id) then
      raise exception 'bin_has_stock' using errcode = 'WM001';
    end if;
  end if;
  if new.label <> old.label then
    raise exception 'label_immutable' using errcode = 'WM001';
  end if;
  return new;
end $$;
create trigger protect before update or delete on public.bins for each row execute function public.tg_protect_bin();

-- Видалення стелажа деактивує його комірки (і впирається в залишок).
create function public.tg_rack_soft_delete() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if old.deleted_at is null and new.deleted_at is not null then
    update bins set is_active = false where rack_id = new.id and is_active;
  end if;
  return null;
end $$;
create trigger soft_delete after update on public.racks for each row execute function public.tg_rack_soft_delete();

create function public.tg_label_immutable() returns trigger
language plpgsql as $$
begin
  if new.label <> old.label then
    raise exception 'label_immutable' using errcode = 'WM001';
  end if;
  return new;
end $$;
create trigger label_immutable before update on public.racks for each row execute function public.tg_label_immutable();
create trigger label_immutable before update on public.products for each row execute function public.tg_label_immutable();
create trigger label_immutable before update on public.pack_units for each row execute function public.tg_label_immutable();

-- ───────────────────────── Права ─────────────────────────

create function public.has_warehouse_role(p_user uuid, p_warehouse uuid, p_min_role public.warehouse_role default 'storekeeper')
returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select exists (
    select 1
    from user_warehouses uw
    join profiles p on p.user_id = uw.user_id and p.is_active
    where uw.user_id = p_user
      and uw.warehouse_id = p_warehouse
      and (p_min_role = 'storekeeper' or uw.role = 'warehouse_manager')
  )
$$;

create function public.my_global_role() returns public.global_role
language sql stable security definer set search_path = public, pg_temp as $$
  select global_role from profiles where user_id = auth.uid() and is_active
$$;

create function public.is_owner() returns boolean
language sql stable as $$ select public.my_global_role() is not distinct from 'owner' $$;

create function public.can_read_warehouse(p_warehouse uuid) returns boolean
language sql stable as $$
  select public.my_global_role() is not null or public.has_warehouse_role(auth.uid(), p_warehouse)
$$;

create function public.can_manage_warehouse(p_warehouse uuid) returns boolean
language sql stable as $$
  select public.is_owner() or public.has_warehouse_role(auth.uid(), p_warehouse, 'warehouse_manager')
$$;

create function public.is_any_manager() returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select public.is_owner() or exists (
    select 1 from user_warehouses where user_id = auth.uid() and role = 'warehouse_manager'
  )
$$;

-- ─────────────── Синхронізація: прийом записів з телефона ───────────────

create function public._reject(p_code text) returns void
language plpgsql as $$
begin
  raise exception '%', p_code using errcode = 'WM001';
end $$;

create function public._accept_movement(m jsonb, p_device uuid, p_pusher uuid) returns jsonb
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

  -- Прихід ззовні — у зону приймання; інакше лише коригування від завідувача.
  if v_from is null and v_to_type <> 'receiving'
     and not (v_is_adjustment and has_warehouse_role(v_user, v_to_wh, 'warehouse_manager')) then
    perform _reject('external_receipt_not_in_receiving');
  end if;
  -- Списання — із зони відвантаження; інакше лише коригування від завідувача.
  if v_to is null and v_from_type <> 'shipping'
     and not (v_is_adjustment and has_warehouse_role(v_user, v_from_wh, 'warehouse_manager')) then
    perform _reject('writeoff_not_from_shipping');
  end if;

  insert into movements (
    id, product_id, from_bin_id, to_bin_id, from_warehouse_id, to_warehouse_id, qty_base,
    document_id, reason, reverses_movement_id, user_id, pushed_by, device_id, device_seq, created_at_device
  ) values (
    v_id, v_product, v_from, v_to, v_from_wh, v_to_wh, v_qty,
    v_doc, m ->> 'reason', v_rev, v_user, p_pusher, p_device, v_seq, (m ->> 'created_at_device')::timestamptz
  ) returning server_seq into v_server_seq;

  return jsonb_build_object('id', v_id, 'status', 'accepted', 'server_seq', v_server_seq);
end $$;

create function public._accept_bin_count(c jsonb, p_device uuid, p_pusher uuid) returns jsonb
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

  insert into inventory_bin_counts (id, document_id, bin_id, warehouse_id, user_id, pushed_by, device_id, device_seq, counted_at_device)
  values (v_id, v_doc, v_bin, v_wh, v_user, p_pusher, p_device, v_seq, (c ->> 'counted_at_device')::timestamptz)
  returning server_seq into v_server_seq;

  for v_line in select value from jsonb_array_elements(coalesce(c -> 'lines', '[]'::jsonb)) loop
    insert into inventory_count_lines (bin_count_id, product_id, qty)
    values (v_id, (v_line ->> 'product_id')::uuid, (v_line ->> 'qty')::int);
  end loop;

  return jsonb_build_object('id', v_id, 'status', 'accepted', 'server_seq', v_server_seq);
end $$;

-- Пакет із телефона: рухи й перерахунки в порядку device_seq.
-- Кожен запис — окрема підтранзакція: помилка даних відхиляє лише його.
-- Тимчасові збої (не помилки даних) валять увесь пакет, і телефон повторить.
create function public.push_batch(p_batch jsonb) returns jsonb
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
      then round(extract(epoch from ((p_batch ->> 'device_clock')::timestamptz - now())) * 1000)::int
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

-- ─────────────── Синхронізація: зміни для телефона ───────────────
-- Зміни свого складу від курсора, у порядку sync_seq, сторінками.
-- Склади й комірки «В дорозі» інших складів потрібні для міжскладських переміщень.

create function public.pull_changes(p_warehouse_id uuid, p_since bigint default 0, p_limit int default 2000)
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

-- ─────────────── Похідні дані ───────────────

-- Виконання документів із журналу. Зворотний рух віднімає те, що скасовує.
create view public.document_progress with (security_invoker = true) as
with effective as (
  select
    m.document_id,
    m.product_id,
    case when m.reverses_movement_id is null then m.qty_base else -m.qty_base end as qty,
    case when m.reverses_movement_id is null then m.from_bin_id else o.from_bin_id end as from_bin_id,
    case when m.reverses_movement_id is null then m.to_bin_id else o.to_bin_id end as to_bin_id
  from movements m
  left join movements o on o.id = m.reverses_movement_id
  where m.document_id is not null
),
counted as (
  select e.document_id, e.product_id, sum(e.qty)::int as qty_done
  from effective e
  join documents d on d.id = e.document_id
  left join bins tb on tb.id = e.to_bin_id
  left join zones tz on tz.id = tb.zone_id
  where case d.type
    when 'receipt'        then e.from_bin_id is null
    when 'shipment'       then tz.type = 'shipping'
    when 'transfer'       then e.to_bin_id is not null
    when 'inter_transfer' then tz.type = 'transit'
    when 'adjustment'     then true
    else false
  end
  group by e.document_id, e.product_id
),
planned as (
  select document_id, product_id, sum(qty_expected)::int as qty_expected
  from document_lines group by document_id, product_id
)
select
  coalesce(p.document_id, c.document_id) as document_id,
  coalesce(p.product_id, c.product_id) as product_id,
  p.qty_expected,
  coalesce(c.qty_done, 0) as qty_done
from planned p
full join counted c on c.document_id = p.document_id and c.product_id = p.product_id;

create view public.stock_available with (security_invoker = true) as
select
  s.product_id, s.bin_id, s.warehouse_id, s.qty,
  coalesce(r.reserved, 0) as reserved,
  s.qty - coalesce(r.reserved, 0) as available
from stock_balances s
left join (
  select r.product_id, r.bin_id, sum(r.qty)::int as reserved
  from reservations r join documents d on d.id = r.document_id
  where d.status in ('draft', 'open')
  group by r.product_id, r.bin_id
) r on r.product_id = s.product_id and r.bin_id = s.bin_id;

-- Розбіжності інвентаризації. Очікувана кількість — на момент перерахунку комірки:
-- рухи свого пристрою з меншим device_seq і рухи інших пристроїв, створені не пізніше.
create function public.inventory_diff(p_document_id uuid)
returns table (bin_id uuid, product_id uuid, expected int, counted int, diff int, bin_count_id uuid)
language sql stable as $$
  with latest as (
    select distinct on (c.bin_id) c.*
    from inventory_bin_counts c
    where c.document_id = p_document_id
    order by c.bin_id, c.counted_at_device desc, c.server_seq desc
  ),
  deltas as (
    select l.id as bin_count_id, l.bin_id, m.product_id,
           case when m.to_bin_id = l.bin_id then m.qty_base else -m.qty_base end as qty
    from latest l
    join movements m on (m.to_bin_id = l.bin_id or m.from_bin_id = l.bin_id)
    where (m.device_id = l.device_id and m.device_seq < l.device_seq)
       or (m.device_id <> l.device_id and m.created_at_device <= l.counted_at_device)
  ),
  expected as (
    select bin_count_id, bin_id, product_id, sum(qty)::int as qty
    from deltas group by bin_count_id, bin_id, product_id
  ),
  counted as (
    select l.id as bin_count_id, l.bin_id, cl.product_id, cl.qty
    from latest l join inventory_count_lines cl on cl.bin_count_id = l.id
  )
  select
    coalesce(e.bin_id, c.bin_id),
    coalesce(e.product_id, c.product_id),
    coalesce(e.qty, 0),
    coalesce(c.qty, 0),
    coalesce(c.qty, 0) - coalesce(e.qty, 0),
    coalesce(e.bin_count_id, c.bin_count_id)
  from expected e
  full join counted c on c.bin_count_id = e.bin_count_id and c.product_id = e.product_id
  where coalesce(e.qty, 0) <> 0 or c.product_id is not null
$$;

-- Перевірка: збережені залишки дорівнюють сумі журналу. Для нічної перевірки і тестів.
create function public.stock_balance_mismatches()
returns table (product_id uuid, bin_id uuid, stored int, computed int)
language sql stable as $$
  with computed as (
    select x.product_id, x.bin_id, sum(x.q)::int as qty
    from (
      select m.product_id, m.to_bin_id as bin_id, m.qty_base as q from movements m where m.to_bin_id is not null
      union all
      select m.product_id, m.from_bin_id, -m.qty_base from movements m where m.from_bin_id is not null
    ) x
    group by x.product_id, x.bin_id
  )
  select product_id, bin_id, s.qty, c.qty
  from stock_balances s
  full join computed c using (product_id, bin_id)
  where s.qty is distinct from c.qty
$$;

-- ───────────────────────── RLS і доступ ─────────────────────────

alter table public.profiles              enable row level security;
alter table public.warehouses            enable row level security;
alter table public.user_warehouses       enable row level security;
alter table public.zones                 enable row level security;
alter table public.racks                 enable row level security;
alter table public.bins                  enable row level security;
alter table public.products              enable row level security;
alter table public.pack_units            enable row level security;
alter table public.devices               enable row level security;
alter table public.device_users          enable row level security;
alter table public.documents             enable row level security;
alter table public.document_lines        enable row level security;
alter table public.reservations          enable row level security;
alter table public.movements             enable row level security;
alter table public.rejected_records      enable row level security;
alter table public.stock_balances        enable row level security;
alter table public.discrepancies         enable row level security;
alter table public.inventory_bin_counts  enable row level security;
alter table public.inventory_count_lines enable row level security;

create policy profiles_read on public.profiles for select to authenticated
  using (user_id = auth.uid() or public.is_owner() or public.is_any_manager());
create policy profiles_write on public.profiles for all to authenticated
  using (public.is_owner()) with check (public.is_owner());

create policy warehouses_read on public.warehouses for select to authenticated using (true);
create policy warehouses_write on public.warehouses for all to authenticated
  using (public.is_owner()) with check (public.is_owner());

create policy user_warehouses_read on public.user_warehouses for select to authenticated
  using (user_id = auth.uid() or public.can_manage_warehouse(warehouse_id));
create policy user_warehouses_write on public.user_warehouses for all to authenticated
  using (public.is_owner()) with check (public.is_owner());

create policy zones_read on public.zones for select to authenticated using (public.can_read_warehouse(warehouse_id));
create policy zones_write on public.zones for all to authenticated
  using (public.can_manage_warehouse(warehouse_id)) with check (public.can_manage_warehouse(warehouse_id));
create policy racks_read on public.racks for select to authenticated using (public.can_read_warehouse(warehouse_id));
create policy racks_write on public.racks for all to authenticated
  using (public.can_manage_warehouse(warehouse_id)) with check (public.can_manage_warehouse(warehouse_id));
create policy bins_read on public.bins for select to authenticated using (public.can_read_warehouse(warehouse_id));
create policy bins_write on public.bins for all to authenticated
  using (public.can_manage_warehouse(warehouse_id)) with check (public.can_manage_warehouse(warehouse_id));

create policy products_read on public.products for select to authenticated using (true);
create policy products_write on public.products for all to authenticated
  using (public.is_any_manager()) with check (public.is_any_manager());
create policy pack_units_read on public.pack_units for select to authenticated using (true);
create policy pack_units_write on public.pack_units for all to authenticated
  using (public.is_any_manager()) with check (public.is_any_manager());

create policy devices_read on public.devices for select to authenticated using (public.is_any_manager());
create policy device_users_read on public.device_users for select to authenticated
  using (user_id = auth.uid() or public.is_any_manager());

create policy documents_read on public.documents for select to authenticated
  using (public.can_read_warehouse(warehouse_id) or public.can_read_warehouse(counterpart_warehouse_id));
create policy documents_insert on public.documents for insert to authenticated
  with check (
    public.can_manage_warehouse(warehouse_id)
    or (type = 'shipment' and public.my_global_role() = 'sales_manager')
  );
create policy documents_update on public.documents for update to authenticated
  using (public.can_manage_warehouse(warehouse_id))
  with check (public.can_manage_warehouse(warehouse_id));

create policy document_lines_read on public.document_lines for select to authenticated
  using (exists (select 1 from public.documents d where d.id = document_id));
create policy document_lines_write on public.document_lines for all to authenticated
  using (exists (select 1 from public.documents d where d.id = document_id and public.can_manage_warehouse(d.warehouse_id)))
  with check (exists (
    select 1 from public.documents d where d.id = document_id
      and (public.can_manage_warehouse(d.warehouse_id)
           or (d.type = 'shipment' and d.created_by = auth.uid() and public.my_global_role() = 'sales_manager'))
  ));

create policy reservations_read on public.reservations for select to authenticated
  using (exists (select 1 from public.documents d where d.id = document_id));

create policy movements_read on public.movements for select to authenticated
  using (public.can_read_warehouse(from_warehouse_id) or public.can_read_warehouse(to_warehouse_id));
create policy rejected_read on public.rejected_records for select to authenticated
  using (pushed_by = auth.uid() or public.is_any_manager());
create policy stock_read on public.stock_balances for select to authenticated
  using (public.can_read_warehouse(warehouse_id));
create policy discrepancies_read on public.discrepancies for select to authenticated
  using (public.can_read_warehouse(warehouse_id));
create policy discrepancies_resolve on public.discrepancies for update to authenticated
  using (public.can_manage_warehouse(warehouse_id)) with check (public.can_manage_warehouse(warehouse_id));
create policy counts_read on public.inventory_bin_counts for select to authenticated
  using (public.can_read_warehouse(warehouse_id));
create policy count_lines_read on public.inventory_count_lines for select to authenticated
  using (exists (select 1 from public.inventory_bin_counts c where c.id = bin_count_id));

-- Запис у журнал, залишки й перерахунки — лише через push_batch.
revoke all on all tables in schema public from anon, authenticated;
revoke all on all functions in schema public from public, anon, authenticated;
revoke all on all sequences in schema public from anon, authenticated;

grant usage on schema public to authenticated;
grant select on all tables in schema public to authenticated;
grant insert, update, delete on
  public.profiles, public.warehouses, public.user_warehouses, public.zones, public.racks, public.bins,
  public.products, public.pack_units, public.document_lines
to authenticated;
grant insert, update on public.documents to authenticated;
grant update (status, actual, resolved_by, resolved_at) on public.discrepancies to authenticated;

grant execute on function
  public.push_batch(jsonb),
  public.pull_changes(uuid, bigint, int),
  public.inventory_diff(uuid),
  public.stock_balance_mismatches(),
  public.gen_label(),
  public.has_warehouse_role(uuid, uuid, public.warehouse_role),
  public.my_global_role(),
  public.is_owner(),
  public.is_any_manager(),
  public.can_read_warehouse(uuid),
  public.can_manage_warehouse(uuid),
  public.bin_has_stock(uuid)
to authenticated;
