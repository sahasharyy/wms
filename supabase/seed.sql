-- Тестові дані для етапу 1: один склад, дві зони зберігання, кілька товарів з упаковками.
-- Supabase CLI виконує цей файл після міграцій на `supabase db reset`; на hosted-проєкті —
-- вставити в SQL Editor. Повторний запуск нічого не дублює.
-- Користувачів створює scripts/create-test-users.mjs (Admin API, email підтверджено одразу).

do $$
declare
  v_wh   uuid;
  v_zone uuid;
  v_rack uuid;
  v_prod uuid;
  r      record;
  lvl    int;
  pos    int;
begin
  if exists (select 1 from public.warehouses where code = 'K1') then
    raise notice 'seed: склад K1 уже є, пропускаю';
    return;
  end if;

  insert into public.warehouses (code, name, address, layout_width_m, layout_height_m)
  values ('K1', 'Склад Київ', 'тестовий', 40, 20)
  returning id into v_wh;
  -- Службові зони RCV / SHP / DEF / TRN створює тригер.

  for r in
    select * from (values
      ('A', 'Зона A', 'A-01', 3, 4, 2::numeric, 2::numeric),
      ('A', 'Зона A', 'A-02', 3, 4, 2::numeric, 5::numeric),
      ('B', 'Зона B', 'B-01', 2, 3, 12::numeric, 2::numeric)
    ) as t (zone_code, zone_name, rack_code, levels, per_level, x, y)
  loop
    select id into v_zone from public.zones where warehouse_id = v_wh and code = r.zone_code and deleted_at is null;
    if v_zone is null then
      insert into public.zones (warehouse_id, code, name, type, x, y, width, height)
      values (v_wh, r.zone_code, r.zone_name, 'storage', r.x - 1, r.y - 1, 10, 8)
      returning id into v_zone;
    end if;
    insert into public.racks (warehouse_id, zone_id, code, x, y, width, depth, levels_count, bins_per_level)
    values (v_wh, v_zone, r.rack_code, r.x, r.y, r.per_level, 1, r.levels, r.per_level)
    returning id into v_rack;
    for lvl in 1..r.levels loop
      for pos in 1..r.per_level loop
        insert into public.bins (warehouse_id, zone_id, rack_id, level, position, code)
        values (v_wh, v_zone, v_rack, lvl, pos, format('%s-%s-%s', r.rack_code, lvl, pos));
      end loop;
    end loop;
    v_zone := null;
  end loop;

  for r in
    select * from (values
      ('BLT-M8x40',  'Болт М8×40 DIN 933',          'шт',  'Коробка', 100),
      ('NUT-M8',     'Гайка М8 DIN 934',            'шт',  'Коробка', 200),
      ('WSH-8',      'Шайба 8 DIN 125',             'шт',  'Пакет',   500),
      ('SCR-4x50',   'Саморіз 4×50 по дереву',      'шт',  'Коробка', 250),
      ('GLV-WORK',   'Рукавиці робочі',             'пар', 'Пачка',   12),
      ('TAPE-50',    'Стрічка пакувальна 50 мм',    'шт',  'Коробка', 36),
      ('LAMP-E27',   'Лампа LED E27 10 Вт',         'шт',  null,      null),
      ('CBL-3x1.5',  'Кабель ВВГ 3×1,5 (бухта)',    'шт',  null,      null)
    ) as t (sku, name, unit, pack_name, pack_factor)
  loop
    insert into public.products (sku, name, base_unit)
    values (r.sku, r.name, r.unit)
    on conflict (sku) do nothing
    returning id into v_prod;
    if v_prod is not null and r.pack_name is not null then
      insert into public.pack_units (product_id, name, factor) values (v_prod, r.pack_name, r.pack_factor);
    end if;
    v_prod := null;
  end loop;
end $$;
