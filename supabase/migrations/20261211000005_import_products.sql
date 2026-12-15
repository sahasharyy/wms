-- Імпорт довідника товарів з Excel (етап 2, веб-адмінка).
--
-- Один виклик і для попереднього перегляду, і для запису: з p_dry_run = true функція робить ті самі
-- зміни у вкладеній транзакції, збирає звіт і відкочує їх. Тож прев'ю завжди показує саме те, що
-- станеться під час імпорту, включно з помилками унікальності з бази.
--
-- Рядок: {"row": 2, "sku": "...", "name": "...", "base_unit": "шт", "external_id": null,
--         "packs": [{"name": "Коробка", "factor": 12}]}
-- Правила:
--   * товар шукається за SKU; новий створюється, наявний оновлюється (назва, одиниця, зовнішній код)
--     і, якщо був деактивований, знову стає активним;
--   * мітка товару ніколи не змінюється, тож надруковані етикетки лишаються дійсними;
--   * базову одиницю не можна змінити, якщо за товаром уже є рухи: кількості в журналі в старих одиницях;
--   * упаковка шукається за назвою серед активних упаковок товару. Той самий коефіцієнт — без змін;
--     інший — стара упаковка деактивується, створюється нова з новою міткою (ТЗ: «коефіцієнт змінився —
--     нова упаковка»), а в звіті вона позначена, бо її етикетки треба передрукувати;
--   * упаковки, яких немає у файлі, не чіпаються: імпорт лише додає й оновлює;
--   * якщо хоч один рядок з помилкою, з p_dry_run = false нічого не записується (виняток WM010).
-- Права: security invoker, тож діють політики RLS (довідник товарів змінюють власник і завідувачі).

create function public.import_products(p_rows jsonb, p_dry_run boolean default true) returns jsonb
language plpgsql security invoker set search_path = public, pg_temp as $$
declare
  v_row       jsonb;
  v_pack      jsonb;
  v_line      int;
  v_sku       text;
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
      if v_ext is not null and exists (select 1 from products where external_id = v_ext and sku <> coalesce(v_sku, '')) then
        v_errors := array_append(v_errors, format('Зовнішній код %s уже належить іншому товару', v_ext));
      end if;

      if cardinality(v_errors) = 0 then
        v_seen := array_append(v_seen, upper(v_sku));
        select * into v_product from products where sku = v_sku;

        if not found then
          insert into products (sku, name, base_unit, external_id) values (v_sku, v_name, v_unit, v_ext)
            returning * into v_product;
          v_status := 'created';
        else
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

          if cardinality(v_errors) = 0 and cardinality(v_changes) > 0 then
            update products
               set name = v_name, base_unit = v_unit, external_id = coalesce(v_ext, external_id), is_active = true
             where id = v_product.id
            returning * into v_product;
          end if;
          v_status := case when cardinality(v_changes) > 0 then 'updated' else 'unchanged' end;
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
