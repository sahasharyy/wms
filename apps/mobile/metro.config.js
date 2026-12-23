// Типова конфігурація Expo (монорепо підхоплюється автоматично) + .wasm як ресурс:
// вебверсії expo-sqlite потрібен wa-sqlite.wasm. На нативне збирання не впливає.
const { getDefaultConfig } = require('expo/metro-config');

const config = getDefaultConfig(__dirname);
config.resolver.assetExts.push('wasm');

module.exports = config;
