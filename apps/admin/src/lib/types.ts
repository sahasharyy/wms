import type { GlobalRole, WarehouseRole } from '@wms/core';

export interface Warehouse {
  id: string;
  code: string;
  name: string;
  address: string;
  layout_width_m: number;
  layout_height_m: number;
  is_active: boolean;
}

export interface PackUnit {
  id: string;
  product_id: string;
  name: string;
  factor: number;
  label: string;
  is_active: boolean;
}

export interface Product {
  id: string;
  sku: string;
  name: string;
  base_unit: string;
  label: string;
  external_id: string | null;
  is_active: boolean;
  /** Попередні артикули: пошук, імпорт і телефон знаходять товар і за ними. */
  old_skus: string[];
  /** Поштучно (наклейка на кожну штуку), в коробці (наклейка на коробку) чи ще не вибрано (null). */
  storage_type: 'piece' | 'box' | null;
  pack_units: PackUnit[];
}

export interface Profile {
  user_id: string;
  full_name: string;
  global_role: GlobalRole | null;
  is_active: boolean;
  /** Пароль видав власник: після входу — лише сторінка зміни пароля. */
  must_change_password: boolean;
}

export interface UserWarehouse {
  user_id: string;
  warehouse_id: string;
  role: WarehouseRole;
}
