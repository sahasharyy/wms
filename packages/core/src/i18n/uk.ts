import type { ScanErrorCode } from '../scan';

export const scanErrors: Record<ScanErrorCode, string> = {
  unknown_code: 'Невідомий код. Відскануйте етикетку системи або введіть код вручну',
  not_found: 'Код не знайдено в довіднику. Синхронізуйте телефон',
  scan_bin_first: 'Спершу відскануйте комірку',
  inactive_bin: 'Комірка вимкнена',
  other_warehouse: 'Ця комірка належить іншому складу',
  inactive_product: 'Товар деактивовано',
  stale_pack: 'Етикетка упаковки застаріла, передрукуйте',
  wrong_bin: 'Не та комірка',
  wrong_product: 'Не той товар',
};

/** Помилки сервера з push_batch (rejected_records.error). */
export const rejectErrors: Record<string, string> = {
  id_conflict: 'Конфлікт ідентифікатора запису',
  device_seq_conflict: 'Конфлікт порядкового номера на пристрої',
  user_not_on_device: 'Користувач не входив на цьому пристрої',
  qty_invalid: 'Неправильна кількість',
  product_not_found: 'Товар не знайдено',
  no_bins: 'Не вказано комірку',
  bin_not_found: 'Комірку не знайдено',
  document_not_found: 'Документ не знайдено',
  document_warehouse_mismatch: 'Документ належить іншому складу',
  reversed_movement_not_found: 'Рух, який скасовують, не знайдено',
  no_access: 'Немає прав на цей склад',
  cross_warehouse_requires_transfer: 'Переміщення між складами — лише за документом міжскладського переміщення',
  external_receipt_not_in_receiving: 'Прихід ззовні — лише в зону приймання',
  writeoff_not_from_shipping: 'Списання — лише із зони відвантаження',
};

export const syncStatus = {
  online: 'Онлайн',
  offline: 'Офлайн',
  pending: (n: number) => `${n} операцій очікують відправки`,
  asOf: (time: string) => `станом на ${time}`,
  clockWarning: 'На телефоні неправильний час. Виправте дату й час у налаштуваннях',
};
