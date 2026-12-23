-- Тип зберігання «не вибрано» (запит власника 13.12.2026).
--
-- Товари з довідника постачальника заводяться без рішення, як їх маркувати: поштучно чи коробкою.
-- storage_type тепер може бути null (не вибрано); новий товар — без типу, доки його не вибере завідувач.
-- Унікальні наклейки друкуються лише для товару з вибраним типом. Звичайні операції (етикетка товару,
-- упаковки) від типу не залежать. Наявні товари зберігають свій тип.
--
-- Імпорт: новий товар зі «Старим артикулом» у файлі одразу отримує його серед попередніх.

alter table public.products alter column storage_type drop default;
alter table public.products alter column storage_type drop not null;

create or replace function public.create_unit_labels(p_product_id uuid, p_count int) returns jsonb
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
  if v_product.storage_type is null then
    raise exception 'storage_type_unset' using errcode = 'WM062',
      hint = 'Спершу виберіть у картці товару тип зберігання: поштучно чи в коробці';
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

create or replace function public.import_products(p_rows jsonb, p_dry_run boolean default true) returns jsonb
language plpgsql security invoker set search_path = public, pg_temp as $$
declare
  v_row       jsonb;
  v_pack      jsonb;
  v_line      int;
  v_sku       text;
  v_old_sku   text;
  v_via_old   boolean;
  v_name      text;
  v_unit      text;
  v_ext       text;
  v_product   public.products;
  v_existing  public.pack_units;
  v_pack_name text;
  v_factor    int;
  v_status    text;
  v_changes   text[];
  v_errors    text[];
  v_packs_out jsonb;
  v_results   jsonb := '[]'::jsonb;
  v_seen      text[] := '{}';
  v_summary   jsonb;
  c_created int := 0; c_updated int := 0; c_unchanged int := 0; c_failed int := 0;
  c_pack_new int := 0; c_pack_replaced int := 0;
begin
  if not public.is_any_manager() then
    raise exception 'import_forbidden' using errcode = 'WM011',
      hint = 'Імпорт товарів доступний власнику й завідувачам складу';
  end if;
  if jsonb_typeof(p_rows) is distinct from 'array' then
    raise exception 'import_bad_payload' using errcode = 'WM012', hint = 'Очікується масив рядків';
  end if;
  if jsonb_array_length(p_rows) > 10000 then
    raise exception 'import_too_large' using errcode = 'WM012', hint = 'Не більше 10 000 рядків за раз';
  end if;

  begin  -- вкладена транзакція: для dry run відкочується наприкінці
    for v_row in select * from jsonb_array_elements(p_rows) loop
      v_line    := coalesce((v_row ->> 'row')::int, 0);
      v_sku     := nullif(btrim(v_row ->> 'sku'), '');
      v_old_sku := nullif(btrim(v_row ->> 'old_sku'), '');
      v_via_old := false;
      v_name    := nullif(btrim(v_row ->> 'name'), '');
      v_unit    := coalesce(nullif(btrim(v_row ->> 'base_unit'), ''), 'шт');
      v_ext     := nullif(btrim(v_row ->> 'external_id'), '');
      v_changes := '{}';
      v_errors  := '{}';
      v_packs_out := '[]'::jsonb;
      v_status  := null;

      if v_sku is null then v_errors := array_append(v_errors, 'Порожній артикул'); end if;
      if v_name is null then v_errors := array_append(v_errors, 'Порожня назва'); end if;
      if v_sku is not null and upper(v_sku) = any (v_seen) then
        v_errors := array_append(v_errors, format('Артикул %s повторюється у файлі', v_sku));
      end if;
      if v_old_sku is not null and v_sku is not null and upper(v_old_sku) = any (v_seen) then
        v_errors := array_append(v_errors, format('Артикул %s повторюється у файлі', v_old_sku));
      end if;

      -- Товар: за артикулом; якщо такого немає — за старим артикулом із файлу (перейменування)
      -- або за попереднім артикулом товару (файл зі старими кодами).
      v_product := null;
      if v_sku is not null then
        select * into v_product from products where sku = v_sku;
        if v_product.id is null and v_old_sku is not null then
          select * into v_product from products where sku = v_old_sku;
          if v_product.id is null then
            select * into v_product from products where public.sku_key(v_old_sku) = any (public.sku_keys(old_skus));
          end if;
        end if;
        if v_product.id is null then
          select * into v_product from products where public.sku_key(v_sku) = any (public.sku_keys(old_skus));
          v_via_old := v_product.id is not null;
        end if;
      end if;
      if v_ext is not null and exists (select 1 from products where external_id = v_ext and id is distinct from v_product.id) then
        v_errors := array_append(v_errors, format('Зовнішній код %s уже належить іншому товару', v_ext));
      end if;

      if cardinality(v_errors) = 0 then
        v_seen := array_append(v_seen, upper(v_sku));
        if v_old_sku is not null then v_seen := array_append(v_seen, upper(v_old_sku)); end if;

        if v_product.id is null then
          -- Новий товар зі «Старим артикулом» у файлі: старий одразу серед попередніх.
          insert into products (sku, old_skus, name, base_unit, external_id)
          values (v_sku, case when v_old_sku is not null then array[v_old_sku] else '{}' end, v_name, v_unit, v_ext)
            returning * into v_product;
          v_status := 'created';
        else
          -- Файл зі старим артикулом: товар той самий, артикул лишається новим.
          if v_via_old then
            v_changes := array_append(v_changes, format('знайдено за старим артикулом, тепер %s', v_product.sku));
          elsif v_product.sku <> v_sku then
            v_changes := array_append(v_changes, format('артикул %s → %s', v_product.sku, v_sku));
          end if;
          if v_product.name <> v_name then v_changes := array_append(v_changes, 'назва'); end if;
          if v_product.base_unit <> v_unit then
            if exists (select 1 from movements where product_id = v_product.id) then
              v_errors := array_append(v_errors, format('Одиницю не можна змінити з «%s» на «%s»: за товаром уже є рухи',
                                             v_product.base_unit, v_unit));
            else
              v_changes := array_append(v_changes, 'одиниця');
            end if;
          end if;
          if v_ext is not null and v_product.external_id is distinct from v_ext then
            v_changes := array_append(v_changes, 'зовнішній код');
          end if;
          if not v_product.is_active then v_changes := array_append(v_changes, 'знову активний'); end if;

          if not v_via_old and v_product.sku <> v_sku
             and exists (select 1 from products where id <> v_product.id and public.sku_key(v_sku) = any (public.sku_keys(old_skus))) then
            v_errors := array_append(v_errors, format('Артикул %s — попередній артикул іншого товару', v_sku));
          end if;
          if cardinality(v_errors) = 0 and cardinality(v_changes) > (case when v_via_old then 1 else 0 end) then
            update products
               set sku = case when v_via_old then sku else v_sku end,
                   name = v_name, base_unit = v_unit, external_id = coalesce(v_ext, external_id), is_active = true
             where id = v_product.id
            returning * into v_product;
          end if;
          -- Лише «знайдено за старим» без інших змін — товар не змінюється.
          v_status := case when cardinality(v_changes) > (case when v_via_old then 1 else 0 end) then 'updated' else 'unchanged' end;
        end if;
      end if;

      if cardinality(v_errors) = 0 and jsonb_typeof(v_row -> 'packs') = 'array' then
        for v_pack in select * from jsonb_array_elements(v_row -> 'packs') loop
          v_pack_name := nullif(btrim(v_pack ->> 'name'), '');
          v_factor := case when (v_pack ->> 'factor') ~ '^\d{1,9}$' then (v_pack ->> 'factor')::int end;
          if v_pack_name is null or v_factor is null or v_factor <= 0 then
            v_errors := array_append(v_errors, format('Упаковка «%s»: потрібні назва і ціла кількість > 0',
                                           coalesce(v_pack_name, '')));
            continue;
          end if;
          select * into v_existing from pack_units
           where product_id = v_product.id and is_active and lower(name) = lower(v_pack_name)
           limit 1;
          if found and v_existing.factor = v_factor then
            v_packs_out := v_packs_out || jsonb_build_object('name', v_pack_name, 'factor', v_factor, 'status', 'unchanged');
          elsif found then
            update pack_units set is_active = false where id = v_existing.id;
            insert into pack_units (product_id, name, factor) values (v_product.id, v_pack_name, v_factor);
            v_packs_out := v_packs_out || jsonb_build_object('name', v_pack_name, 'factor', v_factor,
                                                             'status', 'replaced', 'old_factor', v_existing.factor);
            c_pack_replaced := c_pack_replaced + 1;
          else
            insert into pack_units (product_id, name, factor) values (v_product.id, v_pack_name, v_factor);
            v_packs_out := v_packs_out || jsonb_build_object('name', v_pack_name, 'factor', v_factor, 'status', 'created');
            c_pack_new := c_pack_new + 1;
          end if;
        end loop;
        -- Нова чи замінена упаковка робить «без змін» товар оновленим.
        if v_status = 'unchanged' and exists (select 1 from jsonb_array_elements(v_packs_out) p where p ->> 'status' <> 'unchanged') then
          v_status := 'updated';
        end if;
      end if;

      if cardinality(v_errors) > 0 then
        v_status := 'error';
        c_failed := c_failed + 1;
      elsif v_status = 'created' then c_created := c_created + 1;
      elsif v_status = 'updated' then c_updated := c_updated + 1;
      else c_unchanged := c_unchanged + 1;
      end if;

      v_results := v_results || jsonb_strip_nulls(jsonb_build_object(
        'row', v_line, 'sku', v_sku, 'status', v_status,
        'changes', case when cardinality(v_changes) > 0 then to_jsonb(v_changes) end,
        'errors', case when cardinality(v_errors) > 0 then to_jsonb(v_errors) end,
        'packs', case when jsonb_array_length(v_packs_out) > 0 then v_packs_out end
      ));
    end loop;

    v_summary := jsonb_build_object(
      'created', c_created, 'updated', c_updated, 'unchanged', c_unchanged, 'errors', c_failed,
      'packs_created', c_pack_new, 'packs_replaced', c_pack_replaced
    );

    if p_dry_run or c_failed > 0 then
      -- Відкотити все зроблене в цьому блоці; звіт передається через текст винятку.
      raise exception using errcode = 'WM099', message = jsonb_build_object('summary', v_summary, 'rows', v_results)::text;
    end if;
  exception when sqlstate 'WM099' then
    v_summary := (sqlerrm::jsonb) -> 'summary';
    v_results := (sqlerrm::jsonb) -> 'rows';
    if not p_dry_run then
      raise exception 'import_has_errors' using errcode = 'WM010',
        detail = jsonb_build_object('summary', v_summary, 'rows', v_results)::text,
        hint = 'У файлі є рядки з помилками; нічого не записано';
    end if;
    return jsonb_build_object('applied', false, 'summary', v_summary, 'rows', v_results);
  end;

  return jsonb_build_object('applied', true, 'summary', v_summary, 'rows', v_results);
end $$;



revoke all on function public.import_products(jsonb, boolean) from public, anon;
grant execute on function public.import_products(jsonb, boolean) to authenticated, service_role;
