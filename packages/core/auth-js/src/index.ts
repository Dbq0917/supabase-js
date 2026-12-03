import GoTrueAdminApi from './GoTrueAdminApi'
import GoTrueClient from './GoTrueClient'
import AuthAdminApi from './AuthAdminApi'
import AuthClient from './AuthClient'
export { GoTrueAdminApi, GoTrueClient, AuthAdminApi, AuthClient }
export * from './lib/types'
export * from './lib/errors'
export {
  navigatorLock,
  NavigatorLockAcquireTimeoutError,
  internals as lockInternals,
  processLock,
} from './lib/locks'
export {
  memoryLocalStorageAdapter,
  createDualStorage,
  createDualStorageAdapter,
  getStorageEntryTimestamp,
} from './lib/local-storage'
export type { CreateDualStorageOptions, DualStorageCompare } from './lib/local-storage'
