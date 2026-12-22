import { Pressable, StyleSheet, Text } from 'react-native';
import { applyWebUpdate, useWebOffline, type OfflineCopy } from '../lib/web-offline';
import { useApp } from '../state/app';
import { Card, colors } from './ui';

const COPY_TEXT: Record<Exclude<OfflineCopy, 'none'>, string> = {
  ready: 'Застосунок збережено на телефоні: відкриється і без мережі.',
  loading: 'Зберігаємо застосунок для роботи без мережі. Не закривайте його, доки цей напис не зміниться.',
  failed: 'Не вдалося зберегти застосунок для роботи без мережі. Перезавантажте сторінку, коли є зв’язок.',
};

/** Веб-версія: чи запуститься застосунок без мережі і як додати його на початковий екран. */
export function WebOfflineCard() {
  const { copy, installed } = useWebOffline();
  const { status } = useApp();
  if (copy === 'none') return null;
  return (
    <Card>
      <Text style={s.title}>Робота без мережі</Text>
      <Text style={copy === 'failed' ? s.warn : s.text}>{COPY_TEXT[copy]}</Text>
      {copy === 'ready' && !installed && (
        <>
          <Text style={s.text}>
            Щоб відкривати з іконки: «Поділитися» → «На початковий екран». На iPhone іконка має окреме сховище, тож відкрийте її
            вперше з мережею й увійдіть ще раз.
          </Text>
          {status.pending > 0 && <Text style={s.warn}>Спершу дочекайтеся відправки черги: до іконки вона не перейде.</Text>}
        </>
      )}
    </Card>
  );
}

/** Смуга «є нова версія»: перемикає лише людина, бо незавершений крок сканування почнеться спочатку. */
export function WebUpdateBanner() {
  const { updateReady } = useWebOffline();
  if (!updateReady) return null;
  return (
    <Pressable accessibilityRole="button" onPress={applyWebUpdate} style={s.banner}>
      <Text style={s.bannerText}>Є нова версія — оновити</Text>
    </Pressable>
  );
}

const s = StyleSheet.create({
  title: { fontSize: 17, fontWeight: '700', color: colors.text },
  text: { fontSize: 15, color: colors.text, lineHeight: 21 },
  warn: { fontSize: 15, color: colors.warn, fontWeight: '600', lineHeight: 21 },
  banner: { minHeight: 48, justifyContent: 'center', backgroundColor: colors.warnBg, paddingHorizontal: 14 },
  bannerText: { color: colors.warn, fontWeight: '700', fontSize: 16 },
});
