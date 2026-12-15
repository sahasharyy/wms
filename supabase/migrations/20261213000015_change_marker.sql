-- Автооновлення адмінки (вимога власника 13.12.2026).
--
-- Сторінка адмінки раз на кілька секунд питає один номер: найбільший sync_seq серед того, що
-- стосується складу. Номер змінився — сторінка перечитує дані; ні — нічого не робить.
-- sync_seq береться з однієї глобальної послідовності (tg_set_sync_seq) і зростає з кожною зміною,
-- тож будь-який рух (через stock_balances), наклейка, документ, розбіжність, видалення чи правка
-- плану складу піднімає номер. Права — як у pull_changes: лише склад, який користувач бачить.

create index if not exists documents_wh_sync_idx on public.documents (warehouse_id, sync_seq);
create index if not exists documents_counterpart_sync_idx on public.documents (counterpart_warehouse_id, sync_seq)
  where counterpart_warehouse_id is not null;
create index if not exists bins_wh_sync_idx on public.bins (warehouse_id, sync_seq);
create index if not exists racks_wh_sync_idx on public.racks (warehouse_id, sync_seq);

create or replace function public.warehouse_change_marker(p_warehouse_id uuid)
returns bigint
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  if auth.uid() is null then
    raise exception 'not_authenticated' using errcode = '28000';
  end if;
  if not can_read_warehouse(p_warehouse_id) then
    raise exception 'no_access' using errcode = '42501';
  end if;
  return greatest(
    (select max(sync_seq) from stock_balances where warehouse_id = p_warehouse_id),
    (select max(sync_seq) from unit_labels where warehouse_id = p_warehouse_id),
    (select max(sync_seq) from unit_labels where prev_warehouse_id = p_warehouse_id),
    (select max(sync_seq) from documents where warehouse_id = p_warehouse_id),
    (select max(sync_seq) from documents where counterpart_warehouse_id = p_warehouse_id),
    (select max(sync_seq) from discrepancies where warehouse_id = p_warehouse_id),
    (select max(sync_seq) from sync_deletions where warehouse_id = p_warehouse_id),
    (select max(sync_seq) from bins where warehouse_id = p_warehouse_id),
    (select max(sync_seq) from racks where warehouse_id = p_warehouse_id),
    (select max(sync_seq) from zones where warehouse_id = p_warehouse_id),
    (select max(sync_seq) from products),
    0
  );
end $$;

revoke all on function public.warehouse_change_marker(uuid) from public, anon;
grant execute on function public.warehouse_change_marker(uuid) to authenticated, service_role;
