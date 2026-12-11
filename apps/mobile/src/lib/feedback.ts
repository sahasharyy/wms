import { useCallback } from 'react';
import * as Haptics from 'expo-haptics';
import { useAudioPlayer } from 'expo-audio';

/** Відгук на скан: окремі звук і вібрація для успіху й помилки (колір екрана — на самому екрані). */
export function useScanFeedback() {
  const ok = useAudioPlayer(require('../../assets/sounds/ok.wav'));
  const bad = useAudioPlayer(require('../../assets/sounds/error.wav'));

  const success = useCallback(() => {
    ok.seekTo(0).then(() => ok.play()).catch(() => undefined);
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => undefined);
  }, [ok]);

  const error = useCallback(() => {
    bad.seekTo(0).then(() => bad.play()).catch(() => undefined);
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error).catch(() => undefined);
  }, [bad]);

  return { success, error };
}
