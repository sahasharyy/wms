import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { Redirect, router } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import {
  ScanSession,
  balanceKey,
  binContents,
  encodeQr,
  formatQty,
  parseQr,
  productLocations,
  uk,
  type BalanceKey,
  type BinRow,
  type MovementDraft,
  type ProductRow,
  type UUID,
} from '@wms/core';
import type { SqliteReplica } from '@wms/local-db';
import { Scanner } from '../components/Scanner';
import { BigButton, Card, StatusBanner, colors } from '../components/ui';
import { useScanFeedback } from '../lib/feedback';
import { useApp } from '../state/app';

type Mode = 'receive' | 'move' | 'info';

const MODES: Array<{ key: Mode; title: string }> = [
  { key: 'receive', title: 'Приймання' },
  { key: 'move', title: 'Переміщення' },
  { key: 'info', title: 'Довідка' },
];

const MSG = {
  rack: 'Це етикетка стелажа. Скануйте комірку',
  notReceiving: 'Для приймання відскануйте комірку зони «Приймання»',
  emptyBin: 'За обліком комірка порожня — переносити нічого',
  sameBin: 'Це та сама комірка. Відскануйте комірку призначення',
};

const FLASH_MS = 500;

/** Товар із кількістю, що чекає запису. */
interface ItemCard {
  product: ProductRow;
  qty: number;
}

/**
 * Стан поточного кроку. Тримається в ref (обробник скану стабільний і не повинен
 * бачити застарілий стан) і дублюється в state для рендеру.
 */
interface Step {
  /** Приймання: комірка зони приймання. Переміщення: комірка-джерело. */
  bin: BinRow | null;
  card: ItemCard | null;
  /** Переміщення: «Перенести весь вміст» обрано, чекаємо комірку призначення. */
  wholeBin: boolean;
  info: InfoResult | null;
}

type InfoResult =
  | { kind: 'bin'; bin: BinRow; lines: Array<{ product: ProductRow | undefined; product_id: UUID; qty: number }> }
  | { kind: 'product'; product: ProductRow; lines: Array<{ bin: BinRow | undefined; bin_id: UUID; qty: number }> };

const EMPTY_STEP: Step = { bin: null, card: null, wholeBin: false, info: null };

const confirm = (title: string, message: string, ok: string) =>
  new Promise<boolean>((resolve) => {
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

export default function ScanScreen() {
  const { user, warehouse, replica } = useApp();
  if (!user) return <Redirect href="/login" />;
  if (!warehouse || !replica) return <Redirect href="/warehouse" />;
  return <ScanWorkspace key={warehouse.id} warehouseId={warehouse.id} warehouseCode={warehouse.code} replica={replica} />;
}

function ScanWorkspace({ warehouseId, warehouseCode, replica }: { warehouseId: UUID; warehouseCode: string; replica: SqliteReplica }) {
  const { balances, record, status } = useApp();
  const feedback = useScanFeedback();
  const session = useMemo(() => new ScanSession(replica, warehouseId), [replica, warehouseId]);

  const [mode, setModeState] = useState<Mode>('receive');
  const [step, setStepState] = useState<Step>(EMPTY_STEP);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [flash, setFlash] = useState<'ok' | 'error' | null>(null);
  const [busy, setBusy] = useState(false);

  const modeRef = useRef(mode);
  const stepRef = useRef(step);
  const busyRef = useRef(false);
  const balancesRef = useRef(balances);
  balancesRef.current = balances;
  const flashTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (flashTimer.current) clearTimeout(flashTimer.current);
  }, []);

  const setStep = useCallback((next: Step) => {
    stepRef.current = next;
    setStepState(next);
  }, []);

  const signal = useCallback(
    (ok: boolean, text: string) => {
      if (ok) feedback.success();
      else feedback.error();
      setMessage({ ok, text });
      setFlash(ok ? 'ok' : 'error');
      if (flashTimer.current) clearTimeout(flashTimer.current);
      flashTimer.current = setTimeout(() => setFlash(null), FLASH_MS);
    },
    [feedback],
  );

  const setMode = (m: Mode) => {
    if (m === modeRef.current) return;
    if (stepRef.current.card || stepRef.current.wholeBin) {
      // Незаписана картка губиться — попередити, а не мовчки викинути.
      void confirm('Змінити режим?', 'Поточна картка не записана й буде скасована.', 'Змінити').then((yes) => {
        if (yes) applyMode(m);
      });
      return;
    }
    applyMode(m);
  };

  const applyMode = (m: Mode) => {
    modeRef.current = m;
    setModeState(m);
    session.reset();
    setStep(EMPTY_STEP);
    setMessage(null);
  };

  const binCode = useCallback((id: UUID | null) => (id ? replica.bin(id)?.code ?? '?' : '—'), [replica]);
  const qtyText = useCallback(
    (product: ProductRow, qty: number) => formatQty(qty, replica.packsOf(product.id), product.base_unit || 'шт'),
    [replica],
  );
  const bookQty = (productId: UUID, binId: UUID, b: ReadonlyMap<BalanceKey, number> = balancesRef.current) =>
    b.get(balanceKey(productId, binId)) ?? 0;

  /** Записати рухи; повертає false, якщо запис не вдався (стан кроку тоді не чіпаємо). */
  const commit = useCallback(
    async (drafts: MovementDraft[], okText: string): Promise<boolean> => {
      try {
        await record(drafts);
        signal(true, okText);
        return true;
      } catch (e) {
        signal(false, `Не вдалося записати: ${e instanceof Error ? e.message : String(e)}`);
        return false;
      }
    },
    [record, signal],
  );

  // ───────────── Приймання ─────────────

  const commitReceive = useCallback(
    async (s: Step): Promise<boolean> => {
      if (!s.card || !s.bin) return true;
      const { product, qty } = s.card;
      return commit(
        [{ product_id: product.id, from_bin_id: null, to_bin_id: s.bin.id, qty_base: qty }],
        `Прийнято: ${product.name}, ${qtyText(product, qty)} → ${s.bin.code}`,
      );
    },
    [commit, qtyText],
  );

  // ───────────── Переміщення ─────────────

  /** Скан комірки призначення: записати картку або весь вміст джерела. */
  const commitMove = useCallback(
    async (s: Step, dest: BinRow): Promise<boolean> => {
      const source = s.bin;
      if (!source) return false;
      let drafts: MovementDraft[];
      let okText: string;
      if (s.wholeBin) {
        const contents = binContents(balancesRef.current, source.id).filter((l) => l.qty > 0);
        if (contents.length === 0) {
          signal(false, MSG.emptyBin);
          return false;
        }
        drafts = contents.map((l) => ({ product_id: l.product_id, from_bin_id: source.id, to_bin_id: dest.id, qty_base: l.qty }));
        okText = `Перенесено весь вміст ${source.code} → ${dest.code} (${contents.length} поз.)`;
      } else if (s.card) {
        const { product, qty } = s.card;
        const book = bookQty(product.id, source.id);
        if (qty > book) {
          const yes = await confirm(
            'Фактично взято більше, ніж за обліком?',
            `${product.name}: за обліком у ${source.code} — ${qtyText(product, Math.max(book, 0))}, переносите ${qtyText(product, qty)}. ` +
              'Сервер зафіксує розбіжність для завідувача.',
            'Так, записати',
          );
          if (!yes) return false;
        }
        drafts = [{ product_id: product.id, from_bin_id: source.id, to_bin_id: dest.id, qty_base: qty }];
        okText = `Перенесено: ${product.name}, ${qtyText(product, qty)}, ${source.code} → ${dest.code}`;
      } else {
        return false;
      }
      return commit(drafts, okText);
    },
    [commit, qtyText, signal],
  );

  // ───────────── Довідка ─────────────

  const infoForBin = useCallback(
    (bin: BinRow): InfoResult => ({
      kind: 'bin',
      bin,
      lines: binContents(balancesRef.current, bin.id).map((l) => ({ ...l, product: replica.product(l.product_id) })),
    }),
    [replica],
  );

  const infoForProduct = useCallback(
    (product: ProductRow): InfoResult => ({
      kind: 'product',
      product,
      lines: productLocations(balancesRef.current, product.id)
        .map((l) => ({ ...l, bin: replica.bin(l.bin_id) }))
        // Залишки в копії вже відфільтровані за складом; комірки чужого складу — на всяк випадок відкинути.
        .filter((l) => !l.bin || l.bin.warehouse_id === warehouseId)
        .sort((a, b) => (a.bin?.code ?? '').localeCompare(b.bin?.code ?? '')),
    }),
    [replica, warehouseId],
  );

  /** Довідка про товар не потребує активної комірки, тому товар шукаємо напряму. */
  const lookupProduct = useCallback(
    (raw: string): ProductRow | 'error' | null => {
      const parsed = parseQr(raw);
      if (parsed.kind === 'product') return replica.productByLabel(parsed.label) ?? 'error';
      if (parsed.kind === 'pack') {
        const pack = replica.packByLabel(parsed.label);
        return (pack && replica.product(pack.product_id)) || 'error';
      }
      return null;
    },
    [replica],
  );

  // ───────────── Обробка скану ─────────────

  /** Логіка скану оновлюється щорендеру; стабільний handleScan викликає її через ref. */
  const processScanRef = useRef<(raw: string) => Promise<void>>(async () => undefined);

  const handleScan = useCallback(async (raw: string) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      await processScanRef.current(raw);
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }, []);

  processScanRef.current = async (raw: string) => {
    const m = modeRef.current;
    const s = stepRef.current;

    if (m === 'info') {
      const product = lookupProduct(raw);
      if (product === 'error') return signal(false, uk.scanErrors.not_found);
      if (product) {
        if (!product.is_active) return signal(false, uk.scanErrors.inactive_product);
        setStep({ ...EMPTY_STEP, info: infoForProduct(product) });
        return signal(true, product.name);
      }
    }

    const prevBin = session.activeBin;
    const out = session.scan(raw);

    if (out.type === 'error') return signal(false, uk.scanErrors[out.code]);
    if (out.type === 'rack') return signal(false, MSG.rack);

    if (m === 'info') {
      if (out.type === 'bin') {
        setStep({ ...EMPTY_STEP, info: infoForBin(out.bin) });
        return signal(true, `Комірка ${out.bin.code}`);
      }
      return; // товар оброблено вище
    }

    if (m === 'receive') {
      if (out.type === 'bin') {
        if (replica.zoneTypeOfBin(out.bin.id) !== 'receiving') {
          session.activeBin = prevBin;
          return signal(false, MSG.notReceiving);
        }
        if (s.card && s.bin && s.bin.id !== out.bin.id) {
          if (!(await commitReceive(s))) {
            session.activeBin = prevBin;
            return;
          }
          setStep({ ...EMPTY_STEP, bin: out.bin });
          return;
        }
        setStep({ ...s, bin: out.bin });
        return signal(true, `Комірка приймання ${out.bin.code}`);
      }
      // товар
      if (s.card && s.card.product.id === out.product.id) {
        setStep({ ...s, card: { ...s.card, qty: s.card.qty + out.qty_base } });
        return signal(true, `+${qtyText(out.product, out.qty_base)}`);
      }
      if (s.card && !(await commitReceive(s))) return;
      setStep({ ...s, bin: out.bin, card: { product: out.product, qty: out.qty_base } });
      if (!s.card) signal(true, out.product.name);
      return;
    }

    // Переміщення
    if (out.type === 'bin') {
      const hasLoad = !!s.card || s.wholeBin;
      if (s.bin && hasLoad) {
        if (out.bin.id === s.bin.id) {
          session.activeBin = s.bin;
          return signal(false, MSG.sameBin);
        }
        // Комірка призначення: записати, джерело лишається активним.
        const ok = await commitMove(s, out.bin);
        session.activeBin = s.bin;
        if (ok) setStep({ ...EMPTY_STEP, bin: s.bin });
        return;
      }
      setStep({ ...EMPTY_STEP, bin: out.bin });
      return signal(true, `Джерело: ${out.bin.code}`);
    }
    // товар у джерелі
    if (s.card && s.card.product.id === out.product.id) {
      setStep({ ...s, wholeBin: false, card: { ...s.card, qty: s.card.qty + out.qty_base } });
      return signal(true, `+${qtyText(out.product, out.qty_base)}`);
    }
    if (s.card) {
      // Призначення ще не відоме — попередню картку замінюємо, а не записуємо.
      setStep({ ...s, wholeBin: false, card: { product: out.product, qty: out.qty_base } });
      return signal(true, `Картку замінено: ${out.product.name}`);
    }
    setStep({ ...s, bin: out.bin, wholeBin: false, card: { product: out.product, qty: out.qty_base } });
    return signal(true, out.product.name);
  };

  const handleManual = useCallback(
    (text: string) => {
      if (parseQr(text).kind !== 'unknown') {
        void handleScan(text);
        return;
      }
      const found = replica.findByText(text, warehouseId);
      // Код збігся і з коміркою, і з SKU: якщо комірку вже обрано (чекаємо товар) — товар, інакше — комірка.
      const preferProduct = !!found.product && (!found.bin || (modeRef.current !== 'info' && !!stepRef.current.bin));
      if (preferProduct && found.product) void handleScan(encodeQr('product', found.product.label));
      else if (found.bin) void handleScan(encodeQr('bin', found.bin.label));
      else signal(false, uk.scanErrors.not_found);
    },
    [handleScan, replica, signal, warehouseId],
  );

  // ───────────── Дії кнопок ─────────────

  const setCardQty = (qty: number) => {
    const s = stepRef.current;
    if (!s.card) return;
    setStep({ ...s, card: { ...s.card, qty: Math.max(1, Math.floor(qty)) } });
  };

  const acceptReceive = async () => {
    const s = stepRef.current;
    if (busyRef.current || !s.card) return;
    busyRef.current = true;
    setBusy(true);
    try {
      if (await commitReceive(s)) setStep({ ...EMPTY_STEP, bin: s.bin });
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const chooseWholeBin = () => {
    const s = stepRef.current;
    if (!s.bin) return;
    if (binContents(balancesRef.current, s.bin.id).every((l) => l.qty <= 0)) return signal(false, MSG.emptyBin);
    setStep({ ...s, card: null, wholeBin: true });
  };

  const cancelCard = () => setStep({ ...stepRef.current, card: null, wholeBin: false });

  // ───────────── Рендер ─────────────

  const flashBg = flash === 'ok' ? colors.okBg : flash === 'error' ? colors.errorBg : colors.bg;
  const cardBook = mode === 'move' && step.card && step.bin ? bookQty(step.card.product.id, step.bin.id, balances) : null;

  return (
    <SafeAreaView style={[s.screen, { backgroundColor: flashBg }]} edges={['top', 'bottom']}>
      <StatusBanner />
      <View style={s.modes}>
        {MODES.map((x) => (
          <Pressable
            key={x.key}
            accessibilityRole="tab"
            accessibilityState={{ selected: mode === x.key }}
            onPress={() => setMode(x.key)}
            style={[s.modeBtn, mode === x.key && s.modeBtnActive]}
          >
            <Text style={[s.modeText, mode === x.key && s.modeTextActive]}>{x.title}</Text>
          </Pressable>
        ))}
      </View>

      <ScrollView contentContainerStyle={s.content} keyboardShouldPersistTaps="handled">
        <Scanner onCode={(raw) => void handleScan(raw)} onManual={handleManual} />

        {message && (
          <Text style={[s.message, { color: message.ok ? colors.ok : colors.error }]} accessibilityLiveRegion="polite">
            {message.text}
          </Text>
        )}

        {mode === 'receive' && (
          <Card>
            <Text style={s.label}>Комірка приймання</Text>
            <Text style={s.big}>{step.bin ? step.bin.code : 'Відскануйте комірку зони «Приймання»'}</Text>
            {step.bin && !step.card && <Text style={s.muted}>Скануйте товар або упаковку</Text>}
            {step.card && (
              <>
                <ProductLine product={step.card.product} />
                <QtyEditor qty={step.card.qty} onChange={setCardQty} caption={qtyText(step.card.product, step.card.qty)} />
                <BigButton title={`Прийняти ${step.card.qty} ${step.card.product.base_unit || 'шт'}`} busy={busy} onPress={() => void acceptReceive()} />
                <BigButton title="Скасувати картку" variant="secondary" onPress={cancelCard} />
              </>
            )}
          </Card>
        )}

        {mode === 'move' && (
          <Card>
            <Text style={s.label}>Звідки</Text>
            <Text style={s.big}>{step.bin ? step.bin.code : 'Відскануйте комірку-джерело'}</Text>
            {step.bin && !step.card && !step.wholeBin && (
              <>
                <Text style={s.muted}>Скануйте товар або перенесіть усе з комірки</Text>
                <BigButton title="Перенести весь вміст" variant="secondary" onPress={chooseWholeBin} />
              </>
            )}
            {step.card && step.bin && (
              <>
                <ProductLine product={step.card.product} />
                <Text style={[s.muted, cardBook !== null && step.card.qty > cardBook && { color: colors.warn }]}>
                  За обліком у комірці: {qtyText(step.card.product, Math.max(cardBook ?? 0, 0))}
                </Text>
                <QtyEditor qty={step.card.qty} onChange={setCardQty} caption={qtyText(step.card.product, step.card.qty)} />
              </>
            )}
            {step.wholeBin && step.bin && (
              <>
                <Text style={s.strong}>Увесь вміст:</Text>
                {binContents(balances, step.bin.id)
                  .filter((l) => l.qty > 0)
                  .map((l) => {
                    const p = replica.product(l.product_id);
                    return (
                      <Text key={l.product_id} style={s.line}>
                        {p ? `${p.name} — ${qtyText(p, l.qty)}` : `${l.product_id.slice(0, 8)} — ${l.qty}`}
                      </Text>
                    );
                  })}
              </>
            )}
            {(step.card || step.wholeBin) && (
              <>
                <Text style={s.next}>Тепер відскануйте комірку призначення</Text>
                <BigButton title="Скасувати" variant="secondary" onPress={cancelCard} />
              </>
            )}
          </Card>
        )}

        {mode === 'info' && (
          <Card>
            {!step.info && <Text style={s.muted}>Відскануйте комірку (що в ній) або товар (де лежить)</Text>}
            {step.info?.kind === 'bin' && (
              <>
                <Text style={s.label}>Комірка</Text>
                <Text style={s.big}>{step.info.bin.code}</Text>
                {step.info.lines.length === 0 && <Text style={s.muted}>За обліком порожня</Text>}
                {step.info.lines.map((l) => (
                  <Text key={l.product_id} style={[s.line, l.qty < 0 && { color: colors.error }]}>
                    {l.product ? `${l.product.sku} · ${l.product.name} — ${qtyText(l.product, l.qty)}` : `? — ${l.qty}`}
                  </Text>
                ))}
              </>
            )}
            {step.info?.kind === 'product' && <ProductInfo info={step.info} binCode={binCode} qtyText={qtyText} warehouseCode={warehouseCode} />}
          </Card>
        )}

        {status.lastSyncAt === null && (
          <Text style={s.warn}>Довідник ще не завантажено. Підключіться до мережі для першої синхронізації.</Text>
        )}
      </ScrollView>

      <View style={s.footer}>
        <BigButton
          style={s.footerBtn}
          title={`Черга (${status.pending})${status.rejected > 0 ? ` · відхилено ${status.rejected}` : ''}`}
          variant="secondary"
          onPress={() => router.push('/queue')}
        />
        <BigButton style={s.footerBtn} title={`Склад ${warehouseCode}`} variant="secondary" onPress={() => router.push('/warehouse')} />
      </View>
    </SafeAreaView>
  );
}

function ProductInfo({
  info,
  binCode,
  qtyText,
  warehouseCode,
}: {
  info: Extract<InfoResult, { kind: 'product' }>;
  binCode: (id: UUID) => string;
  qtyText: (p: ProductRow, qty: number) => string;
  warehouseCode: string;
}) {
  return (
    <>
      <ProductLine product={info.product} />
      {info.lines.length === 0 && <Text style={s.muted}>На складі {warehouseCode} за обліком немає</Text>}
      {info.lines.map((l) => (
        <Text key={l.bin_id} style={[s.line, l.qty < 0 && { color: colors.error }]}>
          {binCode(l.bin_id)} — {qtyText(info.product, l.qty)}
        </Text>
      ))}
    </>
  );
}

function ProductLine({ product }: { product: ProductRow }) {
  return (
    <View>
      <Text style={s.big}>{product.name}</Text>
      <Text style={s.muted}>SKU {product.sku}</Text>
    </View>
  );
}

/** Крокер −/+ і поле вводу кількості в базових одиницях. */
function QtyEditor({ qty, onChange, caption }: { qty: number; onChange: (n: number) => void; caption: string }) {
  const [text, setText] = useState(String(qty));
  useEffect(() => setText(String(qty)), [qty]);
  const submit = () => {
    const n = Number.parseInt(text, 10);
    if (Number.isFinite(n) && n > 0) onChange(n);
    else setText(String(qty));
  };
  return (
    <View style={s.qtyWrap}>
      <View style={s.qtyRow}>
        <BigButton title="−" variant="secondary" style={s.stepBtn} disabled={qty <= 1} onPress={() => onChange(qty - 1)} />
        <TextInput
          style={s.qtyInput}
          value={text}
          onChangeText={(t) => setText(t.replace(/[^0-9]/g, ''))}
          onEndEditing={submit}
          onSubmitEditing={submit}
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
  modes: { flexDirection: 'row', gap: 6, paddingHorizontal: 12, paddingTop: 8 },
  modeBtn: {
    flex: 1,
    minHeight: 48,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.card,
    borderWidth: 1,
    borderColor: colors.border,
  },
  modeBtnActive: { backgroundColor: colors.primary, borderColor: colors.primary },
  modeText: { fontSize: 16, fontWeight: '600', color: colors.text },
  modeTextActive: { color: '#fff' },
  content: { padding: 12, gap: 12 },
  message: { fontSize: 18, fontWeight: '700' },
  label: { color: colors.muted, fontSize: 14, textTransform: 'uppercase' },
  big: { fontSize: 22, fontWeight: '700', color: colors.text },
  strong: { fontSize: 16, fontWeight: '700', color: colors.text },
  muted: { color: colors.muted, fontSize: 16 },
  line: { fontSize: 17, color: colors.text },
  next: { fontSize: 17, fontWeight: '700', color: colors.primary },
  warn: { color: colors.warn, fontSize: 16 },
  qtyWrap: { gap: 4 },
  qtyRow: { flexDirection: 'row', gap: 8, alignItems: 'center' },
  stepBtn: { width: 64 },
  qtyInput: {
    flex: 1,
    minHeight: 56,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.card,
    textAlign: 'center',
    fontSize: 24,
    fontWeight: '700',
  },
  footer: { flexDirection: 'row', gap: 8, padding: 12, borderTopWidth: 1, borderTopColor: colors.border, backgroundColor: colors.card },
  footerBtn: { flex: 1 },
});
