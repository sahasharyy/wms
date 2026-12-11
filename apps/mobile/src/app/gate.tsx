import { useState } from 'react';
import { ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { Redirect } from 'expo-router';
import { gateLoadDrafts, pickGateTargets } from '@wms/core';
import { BigButton, Card, StatusBanner, colors } from '../components/ui';
import { GATE_TEST_ENABLED } from '../lib/gate';
import { useApp } from '../state/app';


const CHUNK = 50;

export default function GateScreen() {
  const { replica, warehouse, device, status, record, syncNow } = useApp();
  const [count, setCount] = useState('500');
  const [progress, setProgress] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  if (!GATE_TEST_ENABLED) return <Redirect href="/scan" />;
  const targets = replica && warehouse ? pickGateTargets(replica, warehouse.id) : null;

  const generate = async () => {
    const n = Number.parseInt(count, 10);
    if (!targets || !Number.isInteger(n) || n <= 0) return;
    setBusy(true);
    setError(null);
    const started = Date.now();
    try {
      const drafts = gateLoadDrafts(n, targets);
      // Частинами: інтерфейс оновлює лічильник, а збій посередині лишає вже записане в черзі.
      for (let i = 0; i < drafts.length; i += CHUNK) {
        await record(drafts.slice(i, i + CHUNK));
        setProgress(`Записано ${Math.min(i + CHUNK, n)} з ${n}`);
      }
      setProgress(`Записано ${n} операцій за ${((Date.now() - started) / 1000).toFixed(1)} с`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <View style={s.screen}>
      <StatusBanner />
      <ScrollView contentContainerStyle={s.content}>
        <Card>
          <Text style={s.label}>Цей телефон</Text>
          <Text style={s.mono} selectable>
            {device?.id.slice(0, 8) ?? '—'}
          </Text>
          <Text style={s.label}>Створено операцій усього (останній номер)</Text>
          <Text style={s.big} accessibilityLabel="Останній номер операції">
            {device?.seq ?? 0}
          </Text>
          <Text style={s.muted}>
            Очікують відправки: {status.pending}, відхилено: {status.rejected}. Ці два рядки — id і номер — запишіть для звіту
            гейту.
          </Text>
        </Card>

        <Card>
          <Text style={s.strong}>Генератор операцій</Text>
          {targets ? (
            <Text style={s.muted}>
              Парні: прихід 1 шт «{targets.product.sku}» у {targets.receivingBin.code}; непарні: розміщення в {targets.storageBin.code}.
            </Text>
          ) : (
            <Text style={s.error}>Довідник складу ще не завантажено — синхронізуйтеся онлайн.</Text>
          )}
          {status.online && <Text style={s.warn}>Телефон онлайн. Для гейту спершу ввімкніть режим польоту.</Text>}
          <TextInput
            style={s.input}
            value={count}
            onChangeText={(t) => setCount(t.replace(/[^0-9]/g, ''))}
            keyboardType="number-pad"
            accessibilityLabel="Кількість операцій"
          />
          <BigButton title={`Створити ${count || 0} операцій`} busy={busy} disabled={!targets || !count} onPress={() => void generate()} />
          {progress && <Text style={s.ok}>{progress}</Text>}
          {error && <Text style={s.error}>{error}</Text>}
        </Card>

        <BigButton title="Синхронізувати зараз" variant="secondary" busy={status.syncing} onPress={() => void syncNow()} />
      </ScrollView>
    </View>
  );
}

const s = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  content: { padding: 12, gap: 12 },
  label: { color: colors.muted, fontSize: 14 },
  mono: { fontFamily: 'monospace', fontSize: 28, fontWeight: '700', color: colors.text },
  big: { fontSize: 36, fontWeight: '800', color: colors.text },
  strong: { fontSize: 17, fontWeight: '700', color: colors.text },
  muted: { color: colors.muted, fontSize: 15 },
  ok: { color: colors.ok, fontSize: 16, fontWeight: '700' },
  warn: { color: colors.warn, fontSize: 15, fontWeight: '600' },
  error: { color: colors.error, fontSize: 15 },
  input: {
    minHeight: 56,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.card,
    paddingHorizontal: 14,
    fontSize: 22,
    textAlign: 'center',
  },
});
