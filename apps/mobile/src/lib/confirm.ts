import { Alert, Platform } from 'react-native';

/**
 * Підтвердження з кнопками «Скасувати» / ok. У react-native-web Alert.alert нічого не показує,
 * тож у вебзбірці (перевірки в браузері) — window.confirm.
 */
export function confirmDialog(title: string, message: string, ok: string): Promise<boolean> {
  if (Platform.OS === 'web') return Promise.resolve(globalThis.confirm?.(`${title}\n\n${message}`) ?? false);
  return new Promise<boolean>((resolve) => {
    Alert.alert(
      title,
      message,
      [
        { text: 'Скасувати', style: 'cancel', onPress: () => resolve(false) },
        { text: ok, onPress: () => resolve(true) },
      ],
      { cancelable: true, onDismiss: () => resolve(false) },
    );
  });
}
