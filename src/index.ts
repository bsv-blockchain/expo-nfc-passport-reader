// Reexport the native module. On web, it will be resolved to NfcPassportReaderModule.web.ts
// and on native platforms to NfcPassportReaderModule.ts
export { default } from './NfcPassportReaderModule';
export * from './NfcPassportReader.types';
