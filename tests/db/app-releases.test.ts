import { describe, expect, test } from 'vitest';
import { asUser, createDb, createUser, createWarehouse, rpc } from './harness';

interface Check {
  latest: { version_code: number; version_name: string; url: string } | null;
  min_version_code: number | null;
  update_available: boolean;
  update_required: boolean;
}

describe('оновлення застосунку', () => {
  test('публікує лише власник; телефон дізнається про нову й обов’язкову версію і записує свою', async () => {
    const db = await createDb();
    const k1 = await createWarehouse(db, 'K1');
    const owner = await createUser(db, { globalRole: 'owner' });
    const manager = await createUser(db, { warehouses: [[k1.warehouseId, 'warehouse_manager']] });
    const keeper = await createUser(db, { warehouses: [[k1.warehouseId, 'storekeeper']] });
    const device = crypto.randomUUID();
    const check = (code: number, platform = 'android') =>
      rpc<Check>(db, keeper, 'app_update_check', { p_device_id: device, p_platform: platform, p_version_code: code, p_version_name: '0.1.0' });
    const publish = (user: string, code: number, required: boolean) =>
      asUser(db, user, (tx) =>
        tx.query(`insert into app_releases (platform, version_code, version_name, url, required) values ('android', $1, '0.1.0', $2, $3)`, [
          code, `https://example.test/wms-${code}.apk`, required,
        ]),
      );

    expect(await check(5)).toEqual({ latest: null, min_version_code: null, update_available: false, update_required: false });
    await expect(publish(manager, 6, false)).rejects.toThrow(/row-level security/);
    await publish(owner, 6, false);
    expect(await check(5)).toMatchObject({ latest: { version_code: 6 }, update_available: true, update_required: false });
    await publish(owner, 7, true);
    await publish(owner, 8, false);
    expect(await check(6)).toMatchObject({ latest: { version_code: 8 }, min_version_code: 7, update_available: true, update_required: true });
    expect(await check(7)).toMatchObject({ update_available: true, update_required: false });
    expect(await check(8)).toMatchObject({ update_available: false, update_required: false });
    expect(await check(1, 'ios')).toMatchObject({ latest: null, update_required: false });
    await expect(check(1, 'web')).rejects.toThrow(/bad_platform/);
    const dev = await db.query<{ app_platform: string; app_version_code: number }>('select app_platform, app_version_code from devices where id = $1', [device]);
    expect(dev.rows[0]).toEqual({ app_platform: 'ios', app_version_code: 1 });
  });
});
