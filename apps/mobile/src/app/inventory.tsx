import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { Redirect } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import { InventoryFlow, unsyncedCounts, type DocumentRow, type UUID } from '@wms/core';
import type { SqliteReplica } from '@wms/local-db';
import { Scanner } from '../components/Scanner';
import { BigButton, Card, StatusBanner, colors } from '../components/ui';
import { confirmDialog } from '../lib/confirm';
import { useScanFeedback } from '../lib/feedback';
import { UpdateBanner, UpdateGate } from '../lib/app-update';
import { useApp } from '../state/app';

const FLASH_MS = 500;

export default function InventoryScreen() {
  const { user, warehouse, replica } = useApp();
  if (!user) return <Redirect href="/login" />;
  if (!warehouse || !replica) return <Redirect href="/warehouse" />;
  return (
    <UpdateGate>
      <InventoryWorkspace key={warehouse.id} warehouseId={warehouse.id} replica={replica} />
    </UpdateGate>
  );
}

/** Інвентаризація: екран лише показує стан InventoryFlow (@wms/core) і передає йому скани. */
function InventoryWorkspace({ warehouseId, replica }: { warehouseId: UUID; replica: SqliteReplica }) {
  const { balances, recordCount, entries, replicaVersion } = useApp();
  const feedback = useScanFeedback();
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [flash, setFlash] = useState<'ok' | 'error' | null>(null);
  const [picking, setPicking] = useState(false);

  const live = useRef({ balances, recordCount, feedback, entries });
  live.current = { balances, recordCount, feedback, entries };
  const flashTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (flashTimer.current) clearTimeout(flashTimer.current);
    },
    [],
  );

  const flow = useMemo(
    () =>
      new InventoryFlow(replica, warehouseId, {
        recordCount: (draft) => live.current.recordCount(draft),
        confirm: confirmDialog,
        balances: () => live.current.balances,
        unsyncedCounts: () => unsyncedCounts(live.current.entries, replica.currentCursor),
        signal: (ok, text) => {
          if (ok) live.current.feedback.success();
          else live.current.feedback.error();
          setMessage({ ok, text });
          setFlash(ok ? 'ok' : 'error');
          if (flashTimer.current) clearTimeout(flashTimer.current);
          flashTimer.current = setTimeout(() => setFlash(null), FLASH_MS);
        },
      }),
    [replica, warehouseId],
  );
  const st = useSyncExternalStore(flow.subscribe, flow.getState);

  const docs = useMemo(() => {
    void replicaVersion;
    return replica.openDocuments(warehouseId, 'inventory').filter((d) => d.warehouse_id === warehouseId);
  }, [replica, warehouseId, replicaVersion]);
  // Одне завдання — обираємо одразу.
  useEffect(() => {
    if (!st.document && docs.length === 1) flow.setDocument(docs[0]);
  }, [docs, st.document, flow]);

  const progress = useMemo(() => {
    void replicaVersion;
    void entries;
    return flow.progress();
  }, [flow, st.document, entries, replicaVersion, balances]);
  const book = st.showBook ? flow.bookLines() : [];
  const stillOpen = !st.document || docs.some((d) => d.id === st.document!.id);

  const choose = (d: DocumentRow) => {
    setPicking(false);
    flow.setDocument(d);
  };
  const flashBg = flash === 'ok' ? colors.okBg : flash === 'error' ? colors.errorBg : colors.bg;

  return (
    <SafeAreaView style={[s.screen, { backgroundColor: flashBg }]} edges={['bottom']}>
      <StatusBanner />
      <UpdateBanner />
      <ScrollView contentContainerStyle={s.content} keyboardShouldPersistTaps="handled">
        <Card>
          <Text style={s.label}>Завдання</Text>
          <Pressable accessibilityRole="button" disabled={st.busy} onPress={() => setPicking((v) => !v)}>
            <Text style={s.big}>{st.document ? st.document.number : 'Оберіть завдання'}</Text>
            <Text style={s.muted}>{picking ? 'Оберіть завдання' : `Змінити · відкритих: ${docs.length}`}</Text>
          </Pressable>
          {picking && (
            <View style={s.list}>
              {docs.length === 0 && <Text style={s.muted}>Відкритих завдань інвентаризації немає</Text>}
              {docs.map((d) => (
                <Pressable key={d.id} accessibilityRole="button" style={[s.item, st.document?.id === d.id && s.itemActive]} onPress={() => choose(d)}>
                  <Text style={s.strong}>{d.number}</Text>
                  {!!d.note && <Text style={s.muted}>{d.note}</Text>}
                </Pressable>
              ))}
            </View>
          )}
          {st.document && !stillOpen && <Text style={s.warn}>Завдання вже закрито. Нові перерахунки потраплять до завідувача на перевірку.</Text>}
          {st.document && !picking && (
            <>
              <Text style={s.line}>
                Перераховано {progress.counted} з {progress.total} комірок
              </Text>
              {progress.recount.length > 0 && (
                <Text style={[s.line, { color: colors.warn }]}>Перерахувати ще раз: {progress.recount.map((b) => b.code).join(', ')}</Text>
              )}
              {progress.remaining.length > 0 && (
                <Text style={s.muted}>
                  Далі: {progress.remaining.slice(0, 6).map((b) => b.code).join(', ')}
                  {progress.remaining.length > 6 ? ` і ще ${progress.remaining.length - 6}` : ''}
                </Text>
              )}
            </>
          )}
        </Card>

        <Scanner onCode={(raw) => void flow.scan(raw)} onManual={(text) => void flow.manual(text)} />

        {message && (
          <Text style={[s.message, { color: message.ok ? colors.ok : colors.error }]} accessibilityLiveRegion="polite">
            {message.text}
          </Text>
        )}

        {st.document && (
          <Card>
            <Text style={s.label}>Комірка</Text>
            <Text style={s.big}>{st.bin ? st.bin.code : 'Відскануйте комірку'}</Text>
            {st.bin && st.lines.length === 0 && <Text style={s.muted}>Скануйте кожен товар або упаковку в комірці</Text>}
            {st.lines.map((l) => (
              <View key={l.product.id} style={s.countLine}>
                <Text style={s.strong}>{l.product.name}</Text>
                <Text style={s.muted}>SKU {l.product.sku}</Text>
                <CountEditor qty={l.qty} onChange={(n) => flow.setQty(l.product.id, n)} caption={flow.qtyText(l.product, l.qty)} />
                <BigButton title="Прибрати рядок" variant="secondary" onPress={() => flow.removeLine(l.product.id)} />
              </View>
            ))}
            {st.bin && (
              <>
                <BigButton title="Комірку перераховано" busy={st.busy} onPress={() => void flow.finishBin()} />
                <BigButton title={st.showBook ? 'Сховати облік' : 'Показати облік'} variant="secondary" onPress={() => flow.toggleBook()} />
                {st.showBook && (
                  <View style={s.list}>
                    {book.length === 0 && <Text style={s.muted}>За обліком порожня</Text>}
                    {book.map((b) => (
                      <Text key={b.product_id} style={s.line}>
                        {b.product ? `${b.product.name} — ${flow.qtyText(b.product, b.qty)}` : `${b.product_id.slice(0, 8)} — ${b.qty}`}
                      </Text>
                    ))}
                  </View>
                )}
                <BigButton title="Скасувати перерахунок" variant="secondary" onPress={() => flow.cancelBin()} />
              </>
            )}
          </Card>
        )}
      </ScrollView>
    </SafeAreaView>
  );
}

/** Кількість у перерахунку: нуль дозволено (товар відскановано помилково). */
function CountEditor({ qty, onChange, caption }: { qty: number; onChange: (n: number) => void; caption: string }) {
  const [text, setText] = useState(String(qty));
  useEffect(() => setText(String(qty)), [qty]);
  // Кількість діє одразу під час набору: на цифровій клавіатурі iPhone немає Enter, а в браузері немає onEndEditing.
  const type = (value: string) => {
    const digits = value.replace(/[^0-9]/g, '');
    setText(digits);
    const n = Number.parseInt(digits, 10);
    if (Number.isFinite(n) && n >= 0) onChange(n);
  };
  return (
    <View style={s.qtyWrap}>
      <View style={s.qtyRow}>
        <BigButton title="−" variant="secondary" style={s.stepBtn} disabled={qty <= 0} onPress={() => onChange(qty - 1)} />
        <TextInput
          style={s.qtyInput}
          value={text}
          onChangeText={type}
          onBlur={() => setText(String(qty))}
          keyboardType="number-pad"
          selectTextOnFocus
          accessibilityLabel="Кількість"
        />
        <BigButton title="+" variant="secondary" style={s.stepBtn} onPress={() => onChange(qty + 1)} />
      </View>
      <Text style={s.muted}>{caption}</Text>
    </View>
  );
}

const s = StyleSheet.create({
  screen: { flex: 1 },
  content: { padding: 12, gap: 12 },
  message: { fontSize: 18, fontWeight: '700' },
  label: { color: colors.muted, fontSize: 14, textTransform: 'uppercase' },
  big: { fontSize: 22, fontWeight: '700', color: colors.text },
  strong: { fontSize: 16, fontWeight: '700', color: colors.text },
  muted: { color: colors.muted, fontSize: 16 },
  line: { fontSize: 17, color: colors.text },
  warn: { color: colors.warn, fontSize: 16 },
  list: { gap: 6 },
  item: { padding: 10, borderRadius: 10, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.card },
  itemActive: { borderColor: colors.primary, borderWidth: 2 },
  countLine: { gap: 4, paddingVertical: 6, borderBottomWidth: 1, borderBottomColor: colors.border },
  qtyWrap: { gap: 4 },
  qtyRow: { flexDirection: 'row', gap: 8, alignItems: 'center' },
  stepBtn: { width: 64 },
  qtyInput: {
    flex: 1,
    minWidth: 0, // інакше в браузері поле виштовхує «+» за край екрана
    minHeight: 56,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.card,
    textAlign: 'center',
    fontSize: 24,
    fontWeight: '700',
  },
});
