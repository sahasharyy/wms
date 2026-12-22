import { Redirect } from 'expo-router';
import { useApp } from '../state/app';

export default function Index() {
  const { user, warehouse } = useApp();
  if (!user) return <Redirect href="/login" />;
  if (user.mustChangePassword) return <Redirect href="/password" />;
  if (!warehouse) return <Redirect href="/warehouse" />;
  return <Redirect href="/scan" />;
}
