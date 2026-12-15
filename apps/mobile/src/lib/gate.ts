/** Екран навантаження для гейту 1 є лише у збірці з EXPO_PUBLIC_GATE_TEST=1 (apps/mobile/.env). */
export const GATE_TEST_ENABLED = process.env.EXPO_PUBLIC_GATE_TEST === '1';
