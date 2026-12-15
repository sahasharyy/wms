import { describe, expect, test } from 'vitest';
import { passwordErrorText, passwordProblem, passwordText } from '../src';

describe('зміна пароля', () => {
  test('перевірки до запиту', () => {
    expect(passwordProblem('', 'Abcdefg1', 'Abcdefg1')).toBe(passwordText.wrongCurrent);
    expect(passwordProblem('old-pass', 'short', 'short')).toBe(passwordText.tooShort);
    expect(passwordProblem('old-pass', 'x'.repeat(73), 'x'.repeat(73))).toBe(passwordText.tooLong);
    expect(passwordProblem('old-pass', 'Abcdefg1', 'Abcdefg2')).toBe(passwordText.mismatch);
    expect(passwordProblem('Abcdefg1', 'Abcdefg1', 'Abcdefg1')).toBe(passwordText.same);
    expect(passwordProblem('old-pass', 'Abcdefg1', 'Abcdefg1')).toBeNull();
  });

  test('помилки Supabase Auth', () => {
    expect(passwordErrorText({ code: 'same_password' })).toBe(passwordText.same);
    expect(passwordErrorText({ code: 'weak_password', message: 'x' })).toBe(passwordText.weak);
    expect(passwordErrorText({ message: 'Invalid login credentials' })).toBe(passwordText.wrongCurrent);
    expect(passwordErrorText({ message: 'TypeError: Failed to fetch' })).toMatch(/онлайн/);
  });
});
