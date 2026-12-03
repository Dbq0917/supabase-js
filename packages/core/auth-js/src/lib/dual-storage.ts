/**
 * Dual-end (server cookie + browser storage) reconciliation adapter.
 *
 * The implementation lives alongside the other storage adapters in
 * {@link ./local-storage}; this module is the dedicated entry point for the
 * dual-storage feature and re-exports it for convenience.
 */
export {
  createDualStorage,
  createDualStorageAdapter,
  getStorageEntryTimestamp,
} from './local-storage'
export type { CreateDualStorageOptions, DualStorageCompare } from './local-storage'
