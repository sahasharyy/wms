import { useCallback, useRef, useState } from 'react';
import { Platform, StyleSheet, Text, TextInput, View } from 'react-native';
import { CameraView, useCameraPermissions, type BarcodeScanningResult } from 'expo-camera';
import { useFocusEffect } from 'expo-router';
import { prepareWebScanner } from '../lib/web-scanner';
import { BigButton, colors } from './ui';

prepareWebScanner();

const SAME_CODE_PAUSE_MS = 1500;
const ANY_CODE_PAUSE_MS = 400;

/**
 * Камера + ручне введення. Камера активна лише на екрані у фокусі
 * (одночасно може працювати тільки одна). Той самий код не спрацьовує двічі поспіль.
 */
export function Scanner({ onCode, onManual }: { onCode: (raw: string) => void; onManual: (text: string) => void }) {
  const [permission, requestPermission] = useCameraPermissions();
  const [focused, setFocused] = useState(true);
  const [torch, setTorch] = useState(false);
  const [manual, setManual] = useState('');
  const last = useRef({ data: '', at: 0 });

  useFocusEffect(
    useCallback(() => {
      setFocused(true);
      return () => {
        setFocused(false);
        setTorch(false);
      };
    }, []),
  );

  const handle = useCallback(
    (r: BarcodeScanningResult) => {
      const now = Date.now();
      const prev = last.current;
      if (now - prev.at < ANY_CODE_PAUSE_MS) return;
      if (r.data === prev.data && now - prev.at < SAME_CODE_PAUSE_MS) return;
      last.current = { data: r.data, at: now };
      onCode(r.data);
    },
    [onCode],
  );

  return (
    <View style={s.wrap}>
      {!permission ? (
        <View style={s.placeholder} />
      ) : !permission.granted ? (
        <View style={[s.placeholder, s.center]}>
          <Text style={s.hint}>Потрібен доступ до камери, щоб сканувати коди.</Text>
          <BigButton title="Дозволити камеру" onPress={() => void requestPermission()} />
        </View>
      ) : focused ? (
        <View style={s.cameraBox}>
          <CameraView
            style={StyleSheet.absoluteFill}
            facing="back"
            enableTorch={torch}
            barcodeScannerSettings={{ barcodeTypes: ['qr', 'datamatrix'] }}
            onBarcodeScanned={handle}
          />
          {/* У браузері (Safari) ліхтарик камерою не керується — кнопку не показуємо. */}
          {Platform.OS !== 'web' && (
            <View style={s.torch}>
              <BigButton title={torch ? 'Ліхтарик: увімк.' : 'Ліхтарик'} variant="secondary" onPress={() => setTorch((t) => !t)} />
            </View>
          )}
        </View>
      ) : (
        <View style={s.placeholder} />
      )}
      <View style={s.manualRow}>
        <TextInput
          style={s.input}
          value={manual}
          onChangeText={setManual}
          placeholder="Код комірки або SKU вручну"
          autoCapitalize="characters"
          autoCorrect={false}
          returnKeyType="go"
          onSubmitEditing={() => {
            if (manual.trim()) onManual(manual);
            setManual('');
          }}
        />
        <BigButton
          title="Ввести"
          variant="secondary"
          disabled={!manual.trim()}
          onPress={() => {
            onManual(manual);
            setManual('');
          }}
        />
      </View>
    </View>
  );
}

const s = StyleSheet.create({
  wrap: { gap: 8 },
  cameraBox: { height: 230, borderRadius: 14, overflow: 'hidden', backgroundColor: '#000' },
  placeholder: { height: 230, borderRadius: 14, backgroundColor: '#1F2937' },
  center: { alignItems: 'center', justifyContent: 'center', gap: 12, padding: 16 },
  hint: { color: '#fff', textAlign: 'center', fontSize: 16 },
  torch: { position: 'absolute', right: 8, bottom: 8 },
  manualRow: { flexDirection: 'row', gap: 8, alignItems: 'center' },
  input: {
    flex: 1,
    minWidth: 0, // інакше поле не стискається й виштовхує кнопку «Ввести» за край екрана
    minHeight: 56,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.card,
    paddingHorizontal: 12,
    fontSize: 18,
  },
});
