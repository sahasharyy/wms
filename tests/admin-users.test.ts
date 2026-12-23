import { describe, expect, it } from 'vitest';
import { generatePassword, parseRequest, MIN_PASSWORD_LENGTH } from '../supabase/functions/admin-users/handler.ts';

const WH = '11111111-2222-4333-8444-555555555555';

describe('admin-users: розбір запиту', () => {
  it('нормалізує створення: email у нижньому регістрі, ім’я без пробілів, ролі', () => {
    expect(
      parseRequest({ action: 'create', email: ' Kom3@WMS.test ', full_name: '  Комірник 3 ', warehouses: [{ warehouse_id: WH.toUpperCase(), role: 'storekeeper' }] }),
    ).toEqual({ action: 'create', email: 'kom3@wms.test', full_name: 'Комірник 3', password: undefined, global_role: null, warehouses: [{ warehouse_id: WH, role: 'storekeeper' }] });
  });

  it('відхиляє погані дані з кодом помилки', () => {
    const code = (body: unknown) => {
      try {
        parseRequest(body);
        return 'ok';
      } catch (e) {
        return (e as { code: string }).code;
      }
    };
    expect(code(null)).toBe('bad_request');
    expect(code({ action: 'drop_table' })).toBe('bad_request');
    expect(code({ action: 'create', email: 'not-an-email', full_name: 'X' })).toBe('bad_request');
    expect(code({ action: 'create', email: 'a@b.ua', full_name: '   ' })).toBe('bad_request');
    expect(code({ action: 'create', email: 'a@b.ua', full_name: 'X', global_role: 'admin' })).toBe('bad_request');
    expect(code({ action: 'create', email: 'a@b.ua', full_name: 'X', warehouses: [{ warehouse_id: WH, role: 'boss' }] })).toBe('bad_request');
    expect(code({ action: 'create', email: 'a@b.ua', full_name: 'X', warehouses: [{ warehouse_id: WH, role: 'storekeeper' }, { warehouse_id: WH, role: 'warehouse_manager' }] })).toBe('bad_request');
    expect(code({ action: 'create', email: 'a@b.ua', full_name: 'X', password: 'short' })).toBe('weak_password');
    expect(code({ action: 'reset_password', user_id: 'kom1' })).toBe('bad_request');
    expect(code({ action: 'set_active', user_id: WH, active: 'no' })).toBe('bad_request');
    expect(code({ action: 'set_active', user_id: WH, active: false })).toBe('ok');
  });

  it('порожній пароль означає «згенерувати»', () => {
    expect(parseRequest({ action: 'reset_password', user_id: WH, password: '' })).toEqual({ action: 'reset_password', user_id: WH, password: undefined });
  });
});

describe('admin-users: генератор паролів', () => {
  it('довжина, алфавіт без схожих символів, різні значення', () => {
    const all = Array.from({ length: 200 }, () => generatePassword());
    for (const p of all) {
      expect(p).toHaveLength(12);
      expect(p.length).toBeGreaterThanOrEqual(MIN_PASSWORD_LENGTH);
      expect(p).toMatch(/^[a-km-zA-HJ-NP-Z2-9]+$/);
    }
    expect(new Set(all).size).toBe(all.length);
  });
});
