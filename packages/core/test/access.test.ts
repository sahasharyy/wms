import { describe, expect, test } from 'vitest';
import { adminAccess } from '../src';

const wh = (id: string, role: 'storekeeper' | 'warehouse_manager') => ({ warehouseId: id, role });

describe('adminAccess mirrors RLS', () => {
  test('storekeeper has no admin; manager edits catalog and only own warehouse', () => {
    expect(adminAccess({ globalRole: null, isActive: true, warehouseRoles: [wh('k1', 'storekeeper')] }).canUseAdmin).toBe(false);
    const m = adminAccess({ globalRole: null, isActive: true, warehouseRoles: [wh('k1', 'warehouse_manager'), wh('k2', 'storekeeper')] });
    expect([m.canUseAdmin, m.canEditCatalog, m.canManageUsers, m.readsAllWarehouses]).toEqual([true, true, false, false]);
    expect([m.canManageWarehouse('k1'), m.canManageWarehouse('k2')]).toEqual([true, false]);
    expect([m.canCreateShipment('k1'), m.canCreateShipment('k2')]).toEqual([true, false]);
  });

  test('sales manager reads everything, edits nothing; owner edits everything', () => {
    const s = adminAccess({ globalRole: 'sales_manager', isActive: true, warehouseRoles: [] });
    expect([s.canUseAdmin, s.canEditCatalog, s.readsAllWarehouses, s.canManageWarehouse('k1')]).toEqual([true, false, true, false]);
    expect(s.canCreateShipment('k1')).toBe(true);
    const o = adminAccess({ globalRole: 'owner', isActive: true, warehouseRoles: [] });
    expect([o.canEditCatalog, o.canManageUsers, o.canManageWarehouses, o.canManageWarehouse('any')]).toEqual([true, true, true, true]);
  });

  test('deactivated profile loses everything', () => {
    const o = adminAccess({ globalRole: 'owner', isActive: false, warehouseRoles: [wh('k1', 'warehouse_manager')] });
    expect([o.canUseAdmin, o.canEditCatalog, o.canManageWarehouse('k1')]).toEqual([false, false, false]);
  });
});
