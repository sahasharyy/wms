// Що користувач може робити у веб-адмінці. Дзеркало політик RLS (supabase/migrations/…_init.sql):
// сервер однаково перевіряє кожен запит, а тут лише вирішуємо, які розділи й кнопки показати.

export type GlobalRole = 'owner' | 'sales_manager';
export type WarehouseRole = 'storekeeper' | 'warehouse_manager';

export interface AccessInput {
  globalRole: GlobalRole | null;
  isActive: boolean;
  warehouseRoles: Array<{ warehouseId: string; role: WarehouseRole }>;
}

export interface AdminAccess {
  /** Комірник має лише мобільний застосунок (ТЗ, «Ролі та права»). */
  canUseAdmin: boolean;
  /** Довідник товарів і упаковок, імпорт з Excel: власник і завідувачі (is_any_manager). */
  canEditCatalog: boolean;
  /** Склади, користувачі й ролі: лише власник. */
  canManageUsers: boolean;
  canManageWarehouses: boolean;
  /** Бачить усі склади: глобальні ролі. */
  readsAllWarehouses: boolean;
  /** Склади, де можна змінювати лейаут, друкувати етикетки комірок і вести документи. */
  canManageWarehouse(warehouseId: string): boolean;
  /** Замовлення на відвантаження: також менеджер з продажу (лише чернетки, далі — завідувач). */
  canCreateShipment(warehouseId: string): boolean;
}

export function adminAccess(input: AccessInput): AdminAccess {
  const active = input.isActive;
  const owner = active && input.globalRole === 'owner';
  const sales = active && input.globalRole === 'sales_manager';
  const managed = new Set(active ? input.warehouseRoles.filter((r) => r.role === 'warehouse_manager').map((r) => r.warehouseId) : []);
  return {
    canUseAdmin: owner || sales || managed.size > 0,
    canEditCatalog: owner || managed.size > 0,
    canManageUsers: owner,
    canManageWarehouses: owner,
    readsAllWarehouses: owner || sales,
    canManageWarehouse: (id) => owner || managed.has(id),
    canCreateShipment: (id) => owner || sales || managed.has(id),
  };
}

export const ROLE_NAMES: Record<GlobalRole | WarehouseRole, string> = {
  owner: 'Власник',
  sales_manager: 'Менеджер з продажу',
  warehouse_manager: 'Завідувач складу',
  storekeeper: 'Комірник',
};
