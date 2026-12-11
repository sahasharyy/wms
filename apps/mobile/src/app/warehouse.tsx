import { useEffect, useState } from 'react';
import { ScrollView, StyleSheet, Text } from 'react-native';
import { router } from 'expo-router';
import { BigButton, Card, colors } from '../components/ui';
import { useApp, type LocalWarehouse } from '../state/app';

const roleName = { storekeeper: 'комірник', warehouse_manager: 'завідувач' } as const;

export default function WarehouseScreen() {
  const { listWarehouses, chooseWarehouse, warehouse, user } = useApp();
  const [list, setList] = useState<LocalWarehouse[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = () => {
    setError(null);
    listWarehouses()
      .then(setList)
      .catch((e) => setError(e instanceof Error ? e.message : String(e)));
  };
  useEffect(load, [listWarehouses]);

  const pick = async (w: LocalWarehouse) => {
    try {
      await chooseWarehouse(w);
      router.replace('/scan');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <ScrollView style={{ backgroundColor: colors.bg }} contentContainerStyle={s.content}>
      <Text style={s.muted}>{user?.name || user?.email}</Text>
      {warehouse && <Text style={s.muted}>Зараз: {warehouse.code} · {warehouse.name}</Text>}
      {error && (
        <Card>
          <Text style={s.error}>{error}</Text>
          <BigButton title="Спробувати ще" variant="secondary" onPress={load} />
        </Card>
      )}
      {list?.length === 0 && <Text style={s.muted}>У вас немає прав на жоден склад. Зверніться до керівника.</Text>}
      {list?.map((w) => (
        <BigButton
          key={w.id}
          title={`${w.code} · ${w.name} (${roleName[w.role]})`}
          variant={w.id === warehouse?.id ? 'primary' : 'secondary'}
          onPress={() => void pick(w)}
        />
      ))}
      {warehouse && <BigButton title="Назад до сканування" variant="secondary" onPress={() => router.replace('/scan')} />}
    </ScrollView>
  );
}

const s = StyleSheet.create({
  content: { padding: 16, gap: 12 },
  muted: { color: colors.muted, fontSize: 16 },
  error: { color: colors.error, fontSize: 16 },
});
