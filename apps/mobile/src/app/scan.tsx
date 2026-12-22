import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { Redirect, router } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import { ScanFlow, UnitFlow, balanceKey, skuWithHistory, type UnitCard, type UnitMode, documentFitsMode, liveDocumentProgress, unsyncedMovements, type DocumentRow, type FlowMode, type InfoResult, type ProductRow, type UUID } from '@wms/core';
import type { SqliteReplica } from '@wms/local-db';
import { Scanner } from '../components/Scanner';
import { BigButton, Card, StatusBanner, colors } from '../components/ui';
import { confirmDialog } from '../lib/confirm';
import { useScanFeedback } from '../lib/feedback';
import { WebUpdateBanner } from '../components/web-offline';
import { UpdateBanner, UpdateGate } from '../lib/app-update';
import { useApp } from '../state/app';

/** Режими лише для наклейок: увесь скан іде в UnitFlow. */
type UnitOnlyMode = 'ship' | 'return';
type ScreenMode = FlowMode | UnitOnlyMode;

const MODES: Array<{ key: ScreenMode; title: string }> = [
  { key: 'receive', title: 'Прийняття' },
  { key: 'move', title: 'Переміщення' },
  { key: 'ship', title: 'Вивантаження' },
  { key: 'return', title: 'Повернення' },
  { key: 'pick', title: 'Відбір' },
  { key: 'info', title: 'Довідка' },
];

const UNIT_MODE: Record<ScreenMode, UnitMode> = { receive: 'receive', move: 'move', ship: 'ship', return: 'return', pick: 'info', info: 'info' };

const FLASH_MS = 500;

export default function ScanScreen() {
  const { user, warehouse, replica } = useApp();
  if (!user) return <Redirect href="/login" />;
  if (!warehouse || !replica) return <Redirect href="/warehouse" />;
  return (
    <UpdateGate>
      <ScanWorkspace key={warehouse.id} warehouseId={warehouse.id} warehouseCode={warehouse.code} replica={replica} />
    </UpdateGate>
  );
}

/** Екран лише показує стан ScanFlow (@wms/core) і передає йому скани й натискання. */
function ScanWorkspace({ warehouseId, warehouseCode, replica }: { warehouseId: UUID; warehouseCode: string; replica: SqliteReplica }) {
  const { balances, record, status, entries } = useApp();
  const feedback = useScanFeedback();
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [flash, setFlash] = useState<'ok' | 'error' | null>(null);

  // Порти читають актуальні значення через ref: ScanFlow створюється один раз на склад.
  const live = useRef({ balances, record, feedback, entries });
  live.current = { balances, record, feedback, entries };
  const flashTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (flashTimer.current) clearTimeout(flashTimer.current);
    },
    [],
  );

  // Звук, вібрація, спалах і текст — спільні для обох потоків сканування.
  const signal = useMemo(
    () => (ok: boolean, text: string) => {
      if (ok) live.current.feedback.success();
      else live.current.feedback.error();
      setMessage({ ok, text });
      setFlash(ok ? 'ok' : 'error');
      if (flashTimer.current) clearTimeout(flashTimer.current);
      flashTimer.current = setTimeout(() => setFlash(null), FLASH_MS);
    },
    [],
  );
  const flow = useMemo(
    () =>
      new ScanFlow(replica, warehouseId, {
        record: (drafts) => live.current.record(drafts),
        confirm: confirmDialog,
        balances: () => live.current.balances,
        unsynced: () => unsyncedMovements(live.current.entries, replica.currentCursor),
        signal,
      }),
    [replica, warehouseId, signal],
  );
  // Унікальні наклейки (штука чи коробка): окремий потік, та сама черга.
  const units = useMemo(
    () =>
      new UnitFlow(replica, warehouseId, {
        record: (drafts) => live.current.record(drafts),
        unsynced: () => unsyncedMovements(live.current.entries, replica.currentCursor),
        signal,
      }),
    [replica, warehouseId, signal],
  );
  const step = useSyncExternalStore(flow.subscribe, flow.getState);
  const unitStep = useSyncExternalStore(units.subscribe, units.getState);
  const [unitOnly, setUnitOnly] = useState<UnitOnlyMode | null>(null);
  const mode: ScreenMode = unitOnly ?? step.mode;

  const setMode = (m: ScreenMode) => {
    setUnitOnly(m === 'ship' || m === 'return' ? m : null);
    units.setMode(UNIT_MODE[m]);
    setMessage(null);
    if (m !== 'ship' && m !== 'return') void flow.setMode(m);
  };
  const onCode = (raw: string) => {
    if (unitOnly || units.accepts(raw)) void units.scan(raw);
    else void flow.scan(raw);
  };
  const onManual = (text: string) => {
    const unitCode = units.manualCode(text);
    if (unitCode) void units.scan(unitCode);
    else if (unitOnly) void units.scan(text);
    else void flow.manual(text);
  };

  const binCode = (id: UUID | null) => (id ? replica.bin(id)?.code ?? '?' : '—');
  const qtyText = (product: ProductRow, qty: number) => flow.qtyText(product, qty);

  const flashBg = flash === 'ok' ? colors.okBg : flash === 'error' ? colors.errorBg : colors.bg;
  const cardBook = mode === 'move' && step.card && step.bin ? flow.bookQty(step.card.product.id, step.bin.id) : null;
  const wholeLines = step.wholeBin ? flow.wholeBinLines() : [];
  const hints = mode === 'move' ? flow.putawayHints() : null;

  return (
    <SafeAreaView style={[s.screen, { backgroundColor: flashBg }]} edges={['top', 'bottom']}>
      <StatusBanner />
      <UpdateBanner />
      <WebUpdateBanner />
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
        <Scanner onCode={onCode} onManual={onManual} />

        {message && (
          <Text style={[s.message, { color: message.ok ? colors.ok : colors.error }]} accessibilityLiveRegion="polite">
            {message.text}
          </Text>
        )}

        {(unitStep.card || unitOnly) && (
          <UnitPanel
            mode={mode}
            card={unitStep.card}
            busy={unitStep.busy}
            onQty={(n) => units.setQty(n)}
            onShip={() => void units.ship()}
            onCancel={() => units.cancel()}
          />
        )}

        {!unitStep.card && (mode === 'receive' || mode === 'pick') && (
          <DocumentPicker
            type={mode === 'pick' ? 'shipment' : 'receipt'}
            replica={replica}
            warehouseId={warehouseId}
            selected={step.document}
            busy={step.busy}
            onSelect={(d) => void flow.setDocument(d)}
          />
        )}

        {!unitStep.card && mode === 'pick' && step.document && <PickPanel flow={flow} qtyText={qtyText} />}

        {!unitStep.card && mode === 'receive' && (
          <Card>
            <Text style={s.label}>Комірка приймання</Text>
            <Text style={s.big}>{step.bin ? step.bin.code : 'Відскануйте наклейку товару або комірку зони «Приймання»'}</Text>
            {step.bin && !step.card && <Text style={s.muted}>Скануйте товар або упаковку</Text>}
            {step.card && (
              <>
                <ProductLine product={step.card.product} />
                <QtyEditor qty={step.card.qty} onChange={(n) => flow.setQty(n)} caption={qtyText(step.card.product, step.card.qty)} />
                <BigButton
                  title={`Прийняти ${step.card.qty} ${step.card.product.base_unit || 'шт'}`}
                  busy={step.busy}
                  onPress={() => void flow.acceptReceive()}
                />
                <BigButton title="Скасувати картку" variant="secondary" onPress={() => flow.cancelCard()} />
              </>
            )}
          </Card>
        )}

        {!unitStep.card && mode === 'move' && (
          <Card>
            <Text style={s.label}>Звідки</Text>
            <Text style={s.big}>{step.bin ? step.bin.code : 'Відскануйте комірку-джерело'}</Text>
            {step.bin && !step.card && !step.wholeBin && (
              <>
                <Text style={s.muted}>Скануйте товар або перенесіть усе з комірки</Text>
                <BigButton title="Перенести весь вміст" variant="secondary" onPress={() => flow.chooseWholeBin()} />
              </>
            )}
            {step.card && step.bin && (
              <>
                <ProductLine product={step.card.product} />
                <Text style={[s.muted, cardBook !== null && step.card.qty > cardBook && { color: colors.warn }]}>
                  За обліком у комірці: {qtyText(step.card.product, Math.max(cardBook ?? 0, 0))}
                </Text>
                <QtyEditor qty={step.card.qty} onChange={(n) => flow.setQty(n)} caption={qtyText(step.card.product, step.card.qty)} />
                {hints && (
                  <View style={s.hints}>
                    <Text style={s.label}>Куди покласти (підказка)</Text>
                    {hints.withProduct.map((x) => (
                      <Text key={x.bin.id} style={s.line}>
                        {x.bin.code} — уже є {qtyText(step.card!.product, x.qty)}
                      </Text>
                    ))}
                    {hints.emptyNearby.map((b) => (
                      <Text key={b.id} style={s.line}>
                        {b.code} — порожня{hints.withProduct.length > 0 ? ', поруч' : ''}
                      </Text>
                    ))}
                    {hints.withProduct.length === 0 && hints.emptyNearby.length === 0 && <Text style={s.muted}>Порожніх комірок у зоні зберігання немає</Text>}
                  </View>
                )}
              </>
            )}
            {step.wholeBin && step.bin && (
              <>
                <Text style={s.strong}>Увесь вміст:</Text>
                {wholeLines.map((l) => (
                  <Text key={l.product_id} style={s.line}>
                    {l.product ? `${l.product.name} — ${qtyText(l.product, l.qty)}` : `${l.product_id.slice(0, 8)} — ${l.qty}`}
                  </Text>
                ))}
              </>
            )}
            {(step.card || step.wholeBin) && (
              <>
                <Text style={s.next}>Тепер відскануйте комірку призначення</Text>
                <BigButton title="Скасувати" variant="secondary" onPress={() => flow.cancelCard()} />
              </>
            )}
          </Card>
        )}

        {!unitStep.card && mode === 'info' && (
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
        <BigButton style={s.footerBtn} title="Інвентаризація" variant="secondary" onPress={() => router.push('/inventory')} />
        <BigButton style={s.footerBtn} title={`Склад ${warehouseCode}`} variant="secondary" onPress={() => router.push('/warehouse')} />
      </View>
    </SafeAreaView>
  );
}

/** Вибір документа (приймання чи замовлення) і поступ за ним: підсумки сервера плюс власна черга телефона. */
function DocumentPicker({
  type,
  replica,
  warehouseId,
  selected,
  busy,
  onSelect,
}: {
  type: 'receipt' | 'shipment';
  replica: SqliteReplica;
  warehouseId: UUID;
  selected: DocumentRow | null;
  busy: boolean;
  onSelect: (d: DocumentRow | null) => void;
}) {
  const { entries, replicaVersion, balances, warehouse } = useApp();
  const [picking, setPicking] = useState(false);
  const mode = type === 'shipment' ? 'pick' : 'receive';
  // Разом із документами свого типу — міжскладські переміщення: вихідні для відбору, вхідні для приймання.
  const docs = useMemo(() => {
    void replicaVersion;
    return [...replica.openDocuments(warehouseId, type), ...replica.openDocuments(warehouseId, 'inter_transfer').filter((d) => documentFitsMode(d, mode, warehouseId))];
  }, [replica, warehouseId, type, mode, replicaVersion]);
  const incoming = selected?.type === 'inter_transfer' && selected.counterpart_warehouse_id === warehouseId;
  const ownTransit = useMemo(() => {
    void replicaVersion;
    return replica.binsOf(warehouseId).find((b) => replica.zoneType(b.zone_id) === 'transit') ?? null;
  }, [replica, warehouseId, replicaVersion]);
  const counterpartCode = (d: DocumentRow) => {
    const other = d.warehouse_id === warehouseId ? d.counterpart_warehouse_id : d.warehouse_id;
    const w = other ? replica.get<{ code: string }>('warehouses', other) : undefined;
    return d.warehouse_id === warehouseId ? `→ ${w?.code ?? '?'}` : `${w?.code ?? '?'} → ${warehouse?.code ?? ''}`;
  };
  const progress = useMemo(() => {
    void replicaVersion;
    if (!selected) return [];
    return liveDocumentProgress(
      selected,
      replica.documentLines(selected.id),
      replica.documentTotals(selected.id),
      replica.currentCursor,
      entries,
      (id) => replica.zoneTypeOfBin(id),
    );
  }, [replica, selected, entries, replicaVersion]);
  const stillOpen = !selected || docs.some((d) => d.id === selected.id);

  const choose = (d: DocumentRow | null) => {
    setPicking(false);
    onSelect(d);
  };

  return (
    <Card>
      <Text style={s.label}>Документ</Text>
      <Pressable accessibilityRole="button" disabled={busy} onPress={() => setPicking((v) => !v)}>
        <Text style={s.big}>{selected ? selected.number : type === 'shipment' ? 'Оберіть замовлення' : 'Без документа'}</Text>
        <Text style={s.muted}>{picking ? 'Оберіть документ' : `Змінити · відкритих: ${docs.length}`}</Text>
      </Pressable>
      {picking && (
        <View style={s.docList}>
          {type === 'receipt' && (
            <Pressable accessibilityRole="button" style={[s.docItem, !selected && s.docItemActive]} onPress={() => choose(null)}>
              <Text style={s.line}>Без документа</Text>
            </Pressable>
          )}
          {type === 'shipment' && docs.length === 0 && <Text style={s.muted}>Відкритих замовлень немає</Text>}
          {docs.map((d) => (
            <Pressable key={d.id} accessibilityRole="button" style={[s.docItem, selected?.id === d.id && s.docItemActive]} onPress={() => choose(d)}>
              <Text style={s.strong}>{d.number}</Text>
              {(d.type === 'inter_transfer' || d.external_ref || d.note) && (
                <Text style={s.muted}>{[d.type === 'inter_transfer' ? `Між складами ${counterpartCode(d)}` : null, d.external_ref, d.note].filter(Boolean).join(' · ')}</Text>
              )}
            </Pressable>
          ))}
        </View>
      )}
      {selected && !stillOpen && <Text style={s.warn}>Документ уже закрито або скасовано. Нові операції потраплять до завідувача на перевірку.</Text>}
      {selected && !picking &&
        progress.map((p) => {
          const product = replica.product(p.product_id);
          const color = p.status === 'complete' ? colors.ok : p.status === 'over' || p.status === 'unplanned' ? colors.warn : colors.text;
          const unit = product?.base_unit || 'шт';
          if (incoming) {
            // Отримувач: «done» сервера — відправлено; що ще їде — залишок своєї комірки «В дорозі».
            const inTransit = ownTransit ? (balances.get(balanceKey(p.product_id, ownTransit.id)) ?? 0) : 0;
            return (
              <Text key={p.product_id} style={s.line}>
                {product ? product.name : p.product_id.slice(0, 8)} — відправлено {p.done}
                {p.expected === null ? '' : ` з ${p.expected}`} {unit} · у дорозі {inTransit}
              </Text>
            );
          }
          const qty = p.expected === null ? `${p.done} ${unit}` : `${p.done} / ${p.expected} ${unit}`;
          return (
            <Text key={p.product_id} style={[s.line, { color }]}>
              {product ? product.name : p.product_id.slice(0, 8)} — {qty}
              {p.status === 'unplanned' ? ' · поза документом' : p.status === 'over' ? (type === 'shipment' ? ' · понад замовлення' : ' · понад план') : ''}
            </Text>
          );
        })}
    </Card>
  );
}

/** Відбір: лист відбору за маршрутом, комірка відвантаження, картка поточного товару і нестача. */
function PickPanel({ flow, qtyText }: { flow: ScanFlow; qtyText: (p: ProductRow, qty: number) => string }) {
  const step = useSyncExternalStore(flow.subscribe, flow.getState);
  const [shortage, setShortage] = useState(false);
  useEffect(() => setShortage(false), [step.card?.product.id, step.bin?.id]);
  const transfer = step.document?.type === 'inter_transfer';
  const lines = flow.pickList();
  const toSend = transfer ? flow.transferRemaining() : [];
  const book = step.card && step.bin ? flow.bookQty(step.card.product.id, step.bin.id) : null;
  const alternatives = shortage ? flow.pickAlternatives() : [];
  return (
    <>
      <Card>
        <Text style={s.label}>Куди класти</Text>
        <Text style={s.big}>
          {transfer ? (step.target ? 'В дорозі до складу-отримувача' : 'Комірки «В дорозі» отримувача немає') : step.target ? step.target.code : 'Відскануйте комірку зони «Відвантаження»'}
        </Text>
      </Card>
      {transfer ? (
        <Card>
          <Text style={s.label}>Відправити</Text>
          {toSend.length === 0 && <Text style={s.muted}>Усе за документом відправлено</Text>}
          {toSend.map((l) => (
            <Text key={l.product_id} style={s.line}>
              {l.product ? `${l.product.name}, ${qtyText(l.product, l.qty)}` : l.qty}
            </Text>
          ))}
        </Card>
      ) : (
        <Card>
          <Text style={s.label}>Лист відбору</Text>
          {lines.length === 0 && <Text style={s.muted}>Усе за листом відібрано</Text>}
          {lines.map((l) => (
            <Text key={`${l.bin_id}|${l.product_id}`} style={[s.line, step.bin?.id === l.bin_id && s.strong]}>
              {l.bin?.code ?? '?'} — {l.product ? `${l.product.name}, ${qtyText(l.product, l.qty)}` : l.qty}
            </Text>
          ))}
        </Card>
      )}
      <Card>
        <Text style={s.label}>Комірка відбору</Text>
        <Text style={s.big}>{step.bin ? step.bin.code : transfer ? 'Відскануйте комірку, звідки берете' : 'Відскануйте комірку з листа'}</Text>
        {step.bin && !step.card && <Text style={s.muted}>Скануйте товар</Text>}
        {step.card && (
          <>
            <ProductLine product={step.card.product} />
            {book !== null && (
              <Text style={[s.muted, step.card.qty > book && { color: colors.warn }]}>За обліком у комірці: {qtyText(step.card.product, Math.max(book, 0))}</Text>
            )}
            <QtyEditor qty={step.card.qty} onChange={(n) => flow.setQty(n)} caption={qtyText(step.card.product, step.card.qty)} />
            <BigButton
              title={`${transfer ? 'Відправити' : 'Відібрати'} ${step.card.qty} ${step.card.product.base_unit || 'шт'}`}
              busy={step.busy}
              onPress={() => void flow.acceptPick()}
            />
            {!transfer && <BigButton title="Нестача: де ще є" variant="secondary" onPress={() => setShortage((v) => !v)} />}
            {shortage && (
              <View style={s.hints}>
                <Text style={s.muted}>Доступно станом на останню синхронізацію:</Text>
                {alternatives.length === 0 && <Text style={s.muted}>Іншого доступного залишку немає</Text>}
                {alternatives.slice(0, 5).map((a) => (
                  <Text key={a.bin.id} style={s.line}>
                    {a.bin.code} — {qtyText(step.card!.product, a.available)}
                  </Text>
                ))}
              </View>
            )}
            <BigButton title="Скасувати картку" variant="secondary" onPress={() => flow.cancelCard()} />
          </>
        )}
      </Card>
    </>
  );
}

/** Картка наклейки: нова коробка — кількість; переміщення — куди; вивантаження — кнопка. */
function UnitPanel({
  mode,
  card,
  busy,
  onQty,
  onShip,
  onCancel,
}: {
  mode: ScreenMode;
  card: UnitCard | null;
  busy: boolean;
  onQty: (n: number) => void;
  onShip: () => void;
  onCancel: () => void;
}) {
  const [text, setText] = useState('');
  useEffect(() => setText(card?.qty ? String(card.qty) : ''), [card?.label, card?.qty]);
  if (!card) {
    return mode === 'return' ? (
      <Card>
        <Text style={s.label}>Повернення</Text>
        <Text style={s.big}>Відскануйте наклейку вивантаженого товару</Text>
        <Text style={s.muted}>Для коробки перерахуйте, скільки повернулось, потім скануйте полицю. Повернення видно в адмінці серед надходжень.</Text>
      </Card>
    ) : (
      <Card>
        <Text style={s.label}>Вивантаження</Text>
        <Text style={s.big}>Відскануйте наклейку товару</Text>
        <Text style={s.muted}>Після «Вивантажити» товар зникне із залишків складу. Історія надходжень і вивантажень — в адмінці.</Text>
      </Card>
    );
  }
  const submit = () => {
    const n = Number.parseInt(text, 10);
    if (Number.isFinite(n) && n > 0) onQty(n);
  };
  const statusText =
    card.status === 'in_stock' ? `На складі${card.bin ? `, комірка ${card.bin.code}` : ''}` : card.status === 'shipped' ? 'Вивантажено' : card.status === 'lost' ? 'Не знайдено на інвентаризації' : 'Ще не прийнято';
  return (
    <Card>
      <Text style={s.label}>
        {card.kind === 'box' ? 'Коробка' : 'Штука'} · {card.label}
      </Text>
      <ProductLine product={card.product} />
      {mode === 'info' || !card.isNew ? (
        <>
          <Text style={s.line}>{statusText}</Text>
          {card.qty !== null && <Text style={s.line}>Кількість: {card.qty} {card.product.base_unit || 'шт'}</Text>}
        </>
      ) : null}
      {card.isNew && card.kind === 'box' && (
        <View style={s.qtyWrap}>
          <Text style={s.strong}>{mode === 'return' ? 'Скільки повернулось у коробці?' : 'Скільки в коробці?'}</Text>
          <TextInput
            style={s.qtyInput}
            value={text}
            onChangeText={(v) => setText(v.replace(/[^0-9]/g, ''))}
            onEndEditing={submit}
            onSubmitEditing={submit}
            keyboardType="number-pad"
            placeholder="0"
            selectTextOnFocus
            accessibilityLabel="Кількість у коробці"
          />
        </View>
      )}
      {(mode === 'receive' || mode === 'return') && card.isNew && <Text style={s.next}>{card.qty ? 'Тепер скануйте полицю' : 'Введіть кількість, потім скануйте полицю'}</Text>}
      {mode === 'move' && <Text style={s.next}>Тепер скануйте комірку, куди перекладаєте</Text>}
      {mode === 'ship' && card.status === 'in_stock' && (
        <BigButton title={`Вивантажити ${card.qty ?? ''} ${card.product.base_unit || 'шт'}`} busy={busy} onPress={onShip} />
      )}
      <BigButton title={mode === 'info' ? 'Закрити' : 'Скасувати'} variant="secondary" onPress={onCancel} />
    </Card>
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
      <Text style={s.muted}>SKU {skuWithHistory(product)}</Text>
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
  modes: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, paddingHorizontal: 12, paddingTop: 8 },
  modeBtn: {
    flexGrow: 1,
    flexBasis: '30%',
    minHeight: 48,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.card,
    borderWidth: 1,
    borderColor: colors.border,
  },
  modeBtnActive: { backgroundColor: colors.primary, borderColor: colors.primary },
  modeText: { fontSize: 14, fontWeight: '600', color: colors.text },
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
  docList: { gap: 6 },
  hints: { gap: 2, paddingTop: 4 },
  docItem: { padding: 10, borderRadius: 10, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.card },
  docItemActive: { borderColor: colors.primary, borderWidth: 2 },
  footer: { flexDirection: 'row', gap: 8, padding: 12, borderTopWidth: 1, borderTopColor: colors.border, backgroundColor: colors.card },
  footerBtn: { flex: 1 },
});
