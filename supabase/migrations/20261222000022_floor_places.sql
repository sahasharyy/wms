-- Місця без стелажа: підлогові (палетні) місця в зоні зберігання.
--
-- Місце — звичайна комірка з rack_id = null, тож мітка, рухи, інвентаризація й відбір працюють без змін.
-- Нове лише розташування на плані: лівий верхній кут і розмір у метрах, як у зон і стелажів.

alter table public.bins
  add column x      numeric(8, 2),
  add column y      numeric(8, 2),
  add column width  numeric(8, 2) check (width > 0),
  add column height numeric(8, 2) check (height > 0),
  add constraint bins_place_geometry check (
    num_nonnulls(x, y, width, height) in (0, 4) and (rack_id is null or x is null)
  );

-- p_places: масив {id?, warehouse_id, zone_id, code, x, y, width, height}. Усе або нічого.
-- Прибрати місце — вимкнути комірку (is_active = false): історія рухів лишається, а товар у ній не дасть цього зробити.
create function public.save_floor_places(p_places jsonb) returns jsonb
language plpgsql security invoker set search_path = public, pg_temp as $$
declare
  v       jsonb;
  v_zone  public.zones;
  v_wh    public.warehouses;
  v_old   public.bins;
  v_bin   public.bins;
  v_id    uuid;
  v_code  text;
  v_x     numeric;
  v_y     numeric;
  v_w     numeric;
  v_h     numeric;
  v_out   jsonb := '[]'::jsonb;
begin
  if jsonb_typeof(p_places) is distinct from 'array' or jsonb_array_length(p_places) not between 1 and 200 then
    raise exception 'layout_bad_payload' using errcode = 'WM020', hint = 'Очікується від 1 до 200 місць';
  end if;

  for v in select * from jsonb_array_elements(p_places) loop
    v_id := nullif(v ->> 'id', '')::uuid;
    v_code := btrim(coalesce(v ->> 'code', ''));
    v_x := (v ->> 'x')::numeric;
    v_y := (v ->> 'y')::numeric;
    v_w := (v ->> 'width')::numeric;
    v_h := (v ->> 'height')::numeric;
    if length(v_code) not between 1 and 40 then
      raise exception 'place_code_invalid' using errcode = 'WM020', hint = 'Код місця: від 1 до 40 символів';
    end if;
    if v_x is null or v_y is null or coalesce(v_w, 0) < 0.01 or coalesce(v_h, 0) < 0.01 then
      raise exception 'layout_bad_payload' using errcode = 'WM020',
        hint = format('Місце %s: вкажіть розташування; ширина й глибина мають бути більше нуля', v_code);
    end if;

    select * into v_zone from zones where id = (v ->> 'zone_id')::uuid and deleted_at is null;
    if not found or v_zone.warehouse_id is distinct from (v ->> 'warehouse_id')::uuid or v_zone.type <> 'storage' then
      raise exception 'place_zone_invalid' using errcode = 'WM022', hint = 'Місця без стелажа додаються лише в зони зберігання цього складу';
    end if;
    -- Допуск 1 см на округлення під час перетягування, як у save_racks.
    select * into v_wh from warehouses where id = v_zone.warehouse_id;
    if v_x < -0.01 or v_y < -0.01 or v_x + v_w > v_wh.layout_width_m + 0.01 or v_y + v_h > v_wh.layout_height_m + 0.01 then
      raise exception 'place_outside_warehouse' using errcode = 'WM023', hint = format('Місце %s виходить за межі приміщення', v_code);
    end if;

    begin
      if v_id is null then
        insert into bins (warehouse_id, zone_id, code, x, y, width, height)
        values (v_zone.warehouse_id, v_zone.id, v_code, v_x, v_y, v_w, v_h)
        returning * into v_bin;
      else
        -- Комірки стелажів і службових зон (RCV, SHP…) цією функцією не змінюються.
        select b.* into v_old from bins b join zones z on z.id = b.zone_id
         where b.id = v_id and b.is_active and b.rack_id is null and z.type = 'storage' and b.warehouse_id = v_zone.warehouse_id;
        if not found then
          raise exception 'place_not_found' using errcode = 'WM024', hint = 'Місце не знайдено (можливо, його видалили)';
        end if;
        update bins set zone_id = v_zone.id, code = v_code, x = v_x, y = v_y, width = v_w, height = v_h
         where id = v_id
        returning * into v_bin;
        if not found then
          raise exception 'place_forbidden' using errcode = '42501', hint = 'Недостатньо прав, щоб змінювати план цього складу';
        end if;
      end if;
    exception
      when unique_violation then
        raise exception 'bin_code_taken' using errcode = 'WM027', hint = format('Код %s уже зайнятий іншою коміркою складу', v_code);
      when sqlstate 'WM001' then
        raise exception 'bin_has_stock' using errcode = 'WM026',
          hint = format('Місце %s з товаром не можна перенести в іншу зону: спершу перемістіть товар', v_code);
    end;

    v_out := v_out || jsonb_build_object('id', v_bin.id, 'code', v_bin.code, 'label', v_bin.label);
  end loop;
  return jsonb_build_object('places', v_out);
end $$;

revoke all on function public.save_floor_places(jsonb) from public, anon;
grant execute on function public.save_floor_places(jsonb) to authenticated, service_role;
