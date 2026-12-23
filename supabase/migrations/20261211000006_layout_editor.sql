-- Редактор лейауту (етап 2): шаблон кодів комірок, атомарне збереження стелажів разом із комірками,
-- захист зон.

-- ─────────── Коди комірок ───────────

-- Код комірки унікальний лише серед активних комірок складу. Інакше деактивована комірка
-- видаленого стелажа назавжди «займала б» свій код, і новий стелаж A-04 не можна було б створити.
-- Мітка (QR) як і раніше унікальна для всіх комірок і не змінюється.
alter table public.bins drop constraint bins_warehouse_id_code_key;
create unique index bins_code_active_uq on public.bins (warehouse_id, code) where is_active;
create unique index bins_rack_cell_uq on public.bins (rack_id, level, position) where rack_id is not null;

-- Стелаж може переїхати в іншу зону зберігання: зона його комірок іде за ним
-- (tg_protect_bin не пускає, якщо в комірках є товар).
alter table public.bins drop constraint bins_rack_id_zone_id_fkey;
alter table public.bins add constraint bins_rack_id_zone_id_fkey
  foreign key (rack_id, zone_id) references public.racks (id, zone_id) on update cascade;

-- Шаблон: {rack}, {level}, {pos}; {level:2} / {pos:2} — з нулями до двох знаків. Змінює лише
-- людиночитні коди: мітки й надруковані QR лишаються дійсними.
alter table public.racks add column bin_code_pattern text not null default '{rack}-{level}-{pos}'
  check (length(bin_code_pattern) between 1 and 40
         and bin_code_pattern ~ '\{level(:\d)?\}' and bin_code_pattern ~ '\{pos(:\d)?\}');

-- Та сама функція є в ядрі TypeScript (packages/core/src/layout.ts, binCode) для попереднього перегляду.
create function public.bin_code(p_pattern text, p_rack text, p_level int, p_pos int) returns text
language plpgsql immutable set search_path = public, pg_temp as $$
declare
  v text := p_pattern;
  m text[];
begin
  v := replace(v, '{rack}', p_rack);
  for m in select regexp_matches(v, '\{level(?::(\d))?\}', 'g') loop
    v := replace(v, '{level' || coalesce(':' || m[1], '') || '}', lpad(p_level::text, greatest(length(p_level::text), coalesce(m[1]::int, 1)), '0'));
  end loop;
  for m in select regexp_matches(v, '\{pos(?::(\d))?\}', 'g') loop
    v := replace(v, '{pos' || coalesce(':' || m[1], '') || '}', lpad(p_pos::text, greatest(length(p_pos::text), coalesce(m[1]::int, 1)), '0'));
  end loop;
  return v;
end $$;

-- ─────────── Збереження стелажів ───────────
--
-- p_racks: масив {id?, warehouse_id, zone_id, code, x, y, rotation, width, depth, levels_count,
--                 bins_per_level, bin_code_pattern?, disabled?: [{level, position}]}
-- Новий стелаж створюється з усіма комірками; наявний оновлюється, а комірки приводяться до сітки:
--   * комірка (рівень, позиція) існує — зберігає мітку, отримує код за шаблоном;
--   * нова клітинка сітки — нова комірка з новою міткою;
--   * клітинка поза сіткою або вимкнена — комірка деактивується (не видаляється);
--   * disabled відсутній — вимкнені лишаються вимкненими, нові клітинки активні.
-- Усе або нічого: якщо хоч одна комірка з товаром мала б зникнути, нічого не змінюється.
-- x, y — лівий верхній кут стелажа на плані (м); rotation 0/90/180/270 — куди дивиться фронт,
-- при 90/270 стелаж на плані займає depth × width.
create function public.save_racks(p_racks jsonb) returns jsonb
language plpgsql security invoker set search_path = public, pg_temp as $$
declare
  v           jsonb;
  v_rack      public.racks;
  v_old       public.racks;
  v_zone      public.zones;
  v_wh        public.warehouses;
  v_id        uuid;
  v_levels    int;
  v_per       int;
  v_rot       int;
  v_w         numeric;
  v_d         numeric;
  v_fw        numeric;
  v_fd        numeric;
  v_disabled  jsonb;
  v_lvl       int;
  v_pos       int;
  v_bin       public.bins;
  v_active    boolean;
  v_code      text;
  v_out       jsonb := '[]'::jsonb;
begin
  if jsonb_typeof(p_racks) is distinct from 'array' or jsonb_array_length(p_racks) = 0 then
    raise exception 'layout_bad_payload' using errcode = 'WM020', hint = 'Очікується непорожній масив стелажів';
  end if;
  if jsonb_array_length(p_racks) > 200 then
    raise exception 'layout_bad_payload' using errcode = 'WM020', hint = 'Не більше 200 стелажів за раз';
  end if;

  for v in select * from jsonb_array_elements(p_racks) loop
    v_id := nullif(v ->> 'id', '')::uuid;
    v_levels := (v ->> 'levels_count')::int;
    v_per := (v ->> 'bins_per_level')::int;
    v_rot := coalesce((v ->> 'rotation')::int, 0);
    v_w := (v ->> 'width')::numeric;
    v_d := (v ->> 'depth')::numeric;
    if v_levels not between 1 and 30 or v_per not between 1 and 60 then
      raise exception 'rack_grid_out_of_range' using errcode = 'WM021', hint = 'Рівнів 1–30, позицій на рівні 1–60';
    end if;

    select * into v_zone from zones where id = (v ->> 'zone_id')::uuid and deleted_at is null;
    if not found or v_zone.warehouse_id <> (v ->> 'warehouse_id')::uuid then
      raise exception 'rack_zone_invalid' using errcode = 'WM022', hint = 'Зона стелажа не знайдена на цьому складі';
    end if;
    if v_zone.type <> 'storage' then
      raise exception 'rack_zone_invalid' using errcode = 'WM022', hint = 'Стелажі ставляться лише в зони зберігання';
    end if;
    -- Стелаж має вміщатися в приміщення (допуск 1 см на округлення під час перетягування).
    select * into v_wh from warehouses where id = v_zone.warehouse_id;
    v_fw := case when v_rot in (90, 270) then v_d else v_w end;
    v_fd := case when v_rot in (90, 270) then v_w else v_d end;
    if (v ->> 'x')::numeric < -0.01 or (v ->> 'y')::numeric < -0.01
       or (v ->> 'x')::numeric + v_fw > v_wh.layout_width_m + 0.01
       or (v ->> 'y')::numeric + v_fd > v_wh.layout_height_m + 0.01 then
      raise exception 'rack_outside_warehouse' using errcode = 'WM023',
        hint = format('Стелаж %s виходить за межі приміщення', v ->> 'code');
    end if;

    begin
      if v_id is null then
        insert into racks (warehouse_id, zone_id, code, x, y, rotation, width, depth, levels_count, bins_per_level, bin_code_pattern)
        values (v_zone.warehouse_id, v_zone.id, btrim(v ->> 'code'), (v ->> 'x')::numeric, (v ->> 'y')::numeric, v_rot, v_w, v_d,
                v_levels, v_per, coalesce(nullif(v ->> 'bin_code_pattern', ''), '{rack}-{level}-{pos}'))
        returning * into v_rack;
      else
        select * into v_old from racks where id = v_id and deleted_at is null;
        if not found then
          raise exception 'rack_not_found' using errcode = 'WM024', hint = 'Стелаж не знайдено (можливо, його видалили)';
        end if;
        if v_old.warehouse_id <> v_zone.warehouse_id then
          raise exception 'rack_zone_invalid' using errcode = 'WM022', hint = 'Стелаж не переноситься між складами';
        end if;
        update racks set zone_id = v_zone.id, code = btrim(v ->> 'code'), x = (v ->> 'x')::numeric, y = (v ->> 'y')::numeric,
                         rotation = v_rot, width = v_w, depth = v_d, levels_count = v_levels, bins_per_level = v_per,
                         bin_code_pattern = coalesce(nullif(v ->> 'bin_code_pattern', ''), bin_code_pattern)
         where id = v_id
        returning * into v_rack;
      end if;
    exception
      when unique_violation then
        raise exception 'rack_code_taken' using errcode = 'WM025', hint = format('Стелаж з кодом %s уже є на складі', v ->> 'code');
      when sqlstate 'WM001' then
        raise exception 'bin_has_stock' using errcode = 'WM026',
          hint = format('Стелаж %s з товаром не можна перенести в іншу зону: спершу перемістіть товар', v ->> 'code');
    end;

    v_disabled := v -> 'disabled';
    -- Прохід 1: якщо коди змінюються (новий код стелажа чи шаблон), спершу тимчасові коди, щоб
    -- перейменування не стикалося саме з собою в унікальному індексі. Інакше комірки не чіпаємо,
    -- щоб перетягування стелажа не змушувало телефони перечитувати всі його комірки.
    if exists (select 1 from bins where rack_id = v_rack.id and is_active
                and code <> public.bin_code(v_rack.bin_code_pattern, v_rack.code, level, position)) then
      update bins set code = '~' || id::text where rack_id = v_rack.id and is_active;
    end if;

    -- Прохід 2: сітка рівні × позиції.
    for v_lvl in 1..v_levels loop
      for v_pos in 1..v_per loop
        v_code := public.bin_code(v_rack.bin_code_pattern, v_rack.code, v_lvl, v_pos);
        select * into v_bin from bins where rack_id = v_rack.id and level = v_lvl and position = v_pos;
        if jsonb_typeof(v_disabled) = 'array' then
          v_active := not exists (select 1 from jsonb_array_elements(v_disabled) d
                                   where (d ->> 'level')::int = v_lvl and (d ->> 'position')::int = v_pos);
        else
          v_active := coalesce(v_bin.is_active, true);
        end if;
        begin
          if v_bin.id is null then
            if v_active then
              insert into bins (warehouse_id, zone_id, rack_id, level, position, code)
              values (v_rack.warehouse_id, v_rack.zone_id, v_rack.id, v_lvl, v_pos, v_code);
            else
              insert into bins (warehouse_id, zone_id, rack_id, level, position, code, is_active)
              values (v_rack.warehouse_id, v_rack.zone_id, v_rack.id, v_lvl, v_pos, v_code, false);
            end if;
          else
            update bins set code = v_code, is_active = v_active
             where id = v_bin.id and (code is distinct from v_code or is_active is distinct from v_active);
          end if;
        exception
          when unique_violation then
            raise exception 'bin_code_taken' using errcode = 'WM027',
              hint = format('Код комірки %s уже зайнятий іншою коміркою складу; змініть код стелажа або шаблон', v_code);
          when sqlstate 'WM001' then
            raise exception 'bin_has_stock' using errcode = 'WM026',
              hint = format('Комірка %s має залишок: її не можна вимкнути, поки товар не переміщено', coalesce(v_bin.code, v_code));
        end;
      end loop;
    end loop;

    -- Прохід 3: комірки поза сіткою деактивуються.
    for v_bin in select * from bins where rack_id = v_rack.id and is_active and (level > v_levels or position > v_per) loop
      begin
        update bins set is_active = false,
                        code = public.bin_code(v_rack.bin_code_pattern, v_rack.code, v_bin.level, v_bin.position)
         where id = v_bin.id;
      exception when sqlstate 'WM001' then
        raise exception 'bin_has_stock' using errcode = 'WM026',
          hint = format('Комірка %s має залишок: зменшити стелаж можна, коли товар переміщено',
                        public.bin_code(v_rack.bin_code_pattern, v_rack.code, v_bin.level, v_bin.position));
      end;
    end loop;

    v_out := v_out || jsonb_build_object(
      'id', v_rack.id, 'code', v_rack.code, 'label', v_rack.label,
      'bins_active', (select count(*) from bins where rack_id = v_rack.id and is_active),
      'bins_total', (select count(*) from bins where rack_id = v_rack.id)
    );
  end loop;
  return jsonb_build_object('racks', v_out);
end $$;

revoke all on function public.save_racks(jsonb) from public, anon;
grant execute on function public.save_racks(jsonb) to authenticated, service_role;
revoke all on function public.bin_code(text, text, int, int) from public, anon;
grant execute on function public.bin_code(text, text, int, int) to authenticated, service_role;

-- ─────────── Зони ───────────

-- Тип зони не змінюється (службова зона — частина логіки рухів); службову зону не видалити;
-- зону зберігання — лише порожню (без стелажів і активних комірок).
create function public.tg_protect_zone() returns trigger
language plpgsql set search_path = public, pg_temp as $$
begin
  if new.type <> old.type then
    raise exception 'zone_type_immutable' using errcode = 'WM028', hint = 'Тип зони не змінюється; створіть нову зону';
  end if;
  if old.deleted_at is null and new.deleted_at is not null then
    if old.type <> 'storage' then
      raise exception 'zone_not_deletable' using errcode = 'WM028', hint = 'Службову зону не можна видалити';
    end if;
    if exists (select 1 from racks where zone_id = old.id and deleted_at is null)
       or exists (select 1 from bins where zone_id = old.id and is_active) then
      raise exception 'zone_not_empty' using errcode = 'WM028', hint = 'У зоні є стелажі або комірки: спершу видаліть або перенесіть їх';
    end if;
  end if;
  return new;
end $$;
create trigger protect before update on public.zones for each row execute function public.tg_protect_zone();

-- Видалити рядок зони/стелажа фізично не можна: на них посилаються комірки і журнал рухів.
revoke delete on public.zones, public.racks, public.bins from authenticated;
