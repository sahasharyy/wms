import { ActivityIndicator, View } from 'react-native';
import { Redirect } from 'expo-router';
import { useApp } from '../state/app';

export default function Index() {
  const { ready, user, warehouse } = useApp();
  if (!ready) {
    return (
      <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}>
        <ActivityIndicator size="large" />
      </View>
    );
  }
  if (!user) return <Redirect href="/login" />;
  if (!warehouse) return <Redirect href="/warehouse" />;
  return <Redirect href="/scan" />;
}
