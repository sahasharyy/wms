import { useMemo, useState } from 'react';
import { FlatList, StyleSheet, Text, View } from 'react-native';
import { router } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import { formatQty, uk, type OutboxEntry, type UUID } from '@wms/core';
import { BigButton, Card, StatusBanner, colors } from '../components/ui';
import { WebOfflineCard, WebUpdateBanner } from '../components/web-offline';
import { confirmDialog } from '../lib/confirm';
import { GATE_TEST_ENABLED } from '../lib/gate';
import { useApp } from '../state/app';

const STATE_TEXT = { pending: 'Очікує відправки', sent: 'Відправлено', rejected: 'Відхилено' } as const;
const STATE_COLOR = { pending: colors.warn, sent: colors.ok, rejected: colors.error } as const;

const timeOf = (iso: string) =>
  new Date(iso).toLocaleString('uk-UA', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });

export default function QueueScreen() {
  const { entries, replica, status, syncNow, dismissRejected, logout } = useApp();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Нові зверху; відхилені — найперше, бо потребують уваги.
  const list = useMemo(
    () =>
      [...entries].sort((a, b) => {
        const ra = a.state === 'rejected' ? 0 : 1;
        const rb = b.state === 'rejected' ? 0 : 1;
        return ra - rb || b.record.device_seq - a.record.device_seq;
      }),
    [entries],
  );

  const binCode = (id: UUID | null) => (id ? replica?.bin(id)?.code ?? '?' : '—');
  const productText = (id: UUID) => {
    const p = replica?.product(id);
    return p ? `${p.sku} · ${p.name}` : `Товар ${id.slice(0, 8)}…`;
  };
  const qtyText = (productId: UUID, qty: number) => {
    const p = replica?.product(productId);
    return formatQty(qty, replica?.packsOf(productId) ?? [], p?.base_unit || 'шт');
  };

  const sync = async () => {
    setBusy(true);
    setError(null);
    try {
      await syncNow();
    } finally {
      setBusy(false);
    }
  };

  const askDismiss = async (e: OutboxEntry) => {
    const ok = await confirmDialog(
      'Прибрати з телефона?',
      'Операцію не буде відправлено повторно. Прибирайте лише після того, як завідувач розібрав її в адмінці.',
      'Прибрати',
    );
    if (ok) await dismissRejected(e.record.id);
  };

  const doLogout = async (force: boolean) => {
    try {
      await logout(force);
      router.replace('/login');
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const m = /^pending:(\d+)$/.exec(msg);
      if (!m) return setError(msg);
      const ok = await confirmDialog(
        'Є невідправлені операції',
        `На телефоні ${m[1]} операцій, які ще не дійшли на сервер. ` +
          'Після виходу вони лишаться на телефоні, але інший користувач не зможе увійти, доки їх не відправлять під вашим обліковим записом.',
        'Вийти все одно',
      );
      if (ok) await doLogout(true);
    }
  };

  const renderItem = ({ item: e }: { item: OutboxEntry }) => {
    const color = STATE_COLOR[e.state];
    return (
      <Card style={e.state === 'rejected' && s.rejectedCard}>
        {e.kind === 'movement' ? (
          <>
            <Text style={s.title}>{productText(e.record.product_id)}</Text>
            <Text style={s.route}>
              {binCode(e.record.from_bin_id)} → {binCode(e.record.to_bin_id)} · {qtyText(e.record.product_id, e.record.qty_base)}
            </Text>
            <Text style={s.muted}>{timeOf(e.record.created_at_device)}</Text>
          </>
        ) : (
          <>
            <Text style={s.title}>Перерахунок комірки {binCode(e.record.bin_id)}</Text>
            <Text style={s.route}>{e.record.lines.length} поз.</Text>
            <Text style={s.muted}>{timeOf(e.record.counted_at_device)}</Text>
          </>
        )}
        <Text style={[s.state, { color }]}>{STATE_TEXT[e.state]}</Text>
        {e.state === 'rejected' && (
          <>
            <Text style={s.error}>{e.error ? uk.rejectErrors[e.error] ?? e.error : 'Причину не вказано'}</Text>
            <BigButton title="Прибрати з телефона" variant="secondary" onPress={() => void askDismiss(e)} />
          </>
        )}
      </Card>
    );
  };

  return (
    <SafeAreaView style={s.screen} edges={['bottom']}>
      <StatusBanner />
      <WebUpdateBanner />
      <FlatList
        data={list}
        keyExtractor={(e) => e.record.id}
        renderItem={renderItem}
        contentContainerStyle={s.content}
        ListFooterComponent={<WebOfflineCard />}
        ListHeaderComponent={
          <View style={s.header}>
            {status.lastError && <Text style={s.error}>Остання помилка синхронізації: {status.lastError}</Text>}
            {error && <Text style={s.error}>{error}</Text>}
            <BigButton
              title={status.online ? 'Синхронізувати зараз' : 'Немає мережі — синхронізувати'}
              busy={busy || status.syncing}
              onPress={() => void sync()}
            />
            {GATE_TEST_ENABLED && <BigButton title="Гейт 1: навантаження" variant="secondary" onPress={() => router.push('/gate')} />}
          </View>
        }
        ListEmptyComponent={<Text style={s.muted}>Черга порожня: усе відправлено й враховано в залишках.</Text>}
      />
      <View style={s.footer}>
        <BigButton style={s.footerBtn} title="Пароль" variant="secondary" onPress={() => router.push('/password')} />
        <BigButton style={s.footerBtn} title="Змінити склад" variant="secondary" onPress={() => router.push('/warehouse')} />
        <BigButton style={s.footerBtn} title="Вийти" variant="danger" onPress={() => void doLogout(false)} />
      </View>
    </SafeAreaView>
  );
}

const s = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  content: { padding: 12, gap: 10 },
  header: { gap: 8, marginBottom: 4 },
  rejectedCard: { borderWidth: 2, borderColor: colors.error },
  title: { fontSize: 17, fontWeight: '700', color: colors.text },
  route: { fontSize: 17, color: colors.text },
  muted: { color: colors.muted, fontSize: 15 },
  state: { fontSize: 15, fontWeight: '700' },
  error: { color: colors.error, fontSize: 16 },
  footer: { flexDirection: 'row', gap: 8, padding: 12, borderTopWidth: 1, borderTopColor: colors.border, backgroundColor: colors.card },
  footerBtn: { flex: 1 },
});
