-- Фіксований search_path для функцій, де його не було (зауваження Supabase Security Advisor
-- function_search_path_mutable): інакше функція могла б знайти об'єкт з іншої схеми,
-- підставленої через search_path сесії. Усі об'єкти схеми — у public.

alter function public._reject(text)                     set search_path = public, pg_temp;
alter function public.can_manage_warehouse(uuid)        set search_path = public, pg_temp;
alter function public.can_read_warehouse(uuid)          set search_path = public, pg_temp;
alter function public.gen_label()                       set search_path = public, pg_temp;
alter function public.inventory_diff(uuid)              set search_path = public, pg_temp;
alter function public.is_owner()                        set search_path = public, pg_temp;
alter function public.stock_balance_mismatches()        set search_path = public, pg_temp;
alter function public.tg_immutable()                    set search_path = public, pg_temp;
alter function public.tg_label_immutable()              set search_path = public, pg_temp;
alter function public.tg_pack_unit_factor_immutable()   set search_path = public, pg_temp;
alter function public.tg_touch_updated_at()             set search_path = public, pg_temp;
