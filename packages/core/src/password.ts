// Зміна власного пароля (адмінка й телефон): перевірки до запиту і тексти помилок Supabase Auth.

export const MIN_PASSWORD_LENGTH = 8;
export const MAX_PASSWORD_LENGTH = 72;

export const passwordText = {
  title: 'Зміна пароля',
  mustChange: 'Пароль видав власник — задайте власний, щоб продовжити роботу.',
  current: 'Поточний пароль',
  next: 'Новий пароль',
  repeat: 'Новий пароль ще раз',
  submit: 'Змінити пароль',
  done: 'Пароль змінено.',
  wrongCurrent: 'Поточний пароль невірний',
  tooShort: `Новий пароль — щонайменше ${MIN_PASSWORD_LENGTH} символів`,
  tooLong: `Новий пароль — не довший за ${MAX_PASSWORD_LENGTH} символи`,
  mismatch: 'Нові паролі не збігаються',
  same: 'Новий пароль має відрізнятися від поточного',
  weak: 'Пароль надто простий: додайте літери різного регістру й цифри',
};

/** Що не так із введеним, ще до запиту на сервер; null — можна відправляти. */
export function passwordProblem(current: string, next: string, repeat: string): string | null {
  if (!current) return passwordText.wrongCurrent;
  if (next.length < MIN_PASSWORD_LENGTH) return passwordText.tooShort;
  if (next.length > MAX_PASSWORD_LENGTH) return passwordText.tooLong;
  if (next !== repeat) return passwordText.mismatch;
  if (next === current) return passwordText.same;
  return null;
}

/** Помилка Supabase Auth під час зміни пароля → текст для людини. */
export function passwordErrorText(e: { code?: string; message?: string } | null | undefined): string {
  if (!e) return 'Невідома помилка';
  if (e.code === 'same_password') return passwordText.same;
  if (e.code === 'weak_password') return passwordText.weak;
  if (e.code === 'invalid_credentials' || e.message === 'Invalid login credentials') return passwordText.wrongCurrent;
  if (/Failed to fetch|Network request failed|NetworkError/i.test(e.message ?? '')) return 'Немає зв’язку з сервером: пароль змінюється лише онлайн';
  return e.message ?? 'Невідома помилка';
}
