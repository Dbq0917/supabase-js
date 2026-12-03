import { SupportedStorage } from './types'
import { stringFromBase64URL } from './base64url'

/**
 * Returns a localStorage-like object that stores the key-value pairs in
 * memory.
 */
export function memoryLocalStorageAdapter(store: { [key: string]: string } = {}): SupportedStorage {
  return {
    getItem: (key) => {
      return store[key] || null
    },

    setItem: (key, value) => {
      store[key] = value
    },

    removeItem: (key) => {
      delete store[key]
    },
  }
}

/**
 * Orders two raw storage entries during a conflict. Return a positive number
 * when `a` is newer than `b`, a negative number when `b` is newer, or `0`
 * when the entries cannot be ordered.
 */
export type DualStorageCompare = (a: string, b: string) => number

export interface CreateDualStorageOptions {
  /**
   * Custom ordering for conflicting entries whose freshness cannot be
   * derived from their contents (for example opaque PKCE verifier strings).
   * When omitted, conflicts without a freshness signal resolve in favor of
   * the primary storage.
   */
  compare?: DualStorageCompare
}

const DUAL_TIMESTAMP_FIELDS = [
  'updatedAt',
  'updated_at',
  'savedAt',
  'saved_at',
  'storedAt',
  'stored_at',
  'writtenAt',
  'written_at',
] as const

function tryParseJsonObject(value: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(value)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

/**
 * Normalizes a timestamp to epoch milliseconds. Supabase session fields and
 * JWT claims are expressed in seconds (~1.7e9) while `Date.now()`-style
 * stamps are in milliseconds (~1.7e12).
 */
function normalizeStorageTimestamp(value: number): number {
  return value < 1_000_000_000_000 ? value * 1000 : value
}

function decodeJwtTimeClaim(token: string, claim: 'iat' | 'exp'): number | null {
  const parts = token.split('.')
  if (parts.length !== 3 || !parts[1]) {
    return null
  }
  try {
    const payload = JSON.parse(stringFromBase64URL(parts[1])) as Record<string, unknown>
    const value = payload[claim]
    return typeof value === 'number' && Number.isFinite(value)
      ? normalizeStorageTimestamp(value)
      : null
  } catch {
    return null
  }
}

/**
 * Extracts the best available freshness timestamp (epoch milliseconds) from a
 * raw storage entry. Auth session entries expose a JWT `iat` claim (with
 * `exp` and the session `expires_at` as fallbacks); entries may also carry an
 * explicit `updatedAt`-style stamp. Returns `null` when the entry exposes no
 * ordering signal.
 *
 * @category Storage
 */
export function getStorageEntryTimestamp(value: string | null | undefined): number | null {
  if (typeof value !== 'string' || value.length === 0) {
    return null
  }

  const entry = tryParseJsonObject(value)
  if (!entry) {
    return null
  }

  for (const field of DUAL_TIMESTAMP_FIELDS) {
    const candidate = entry[field]
    if (typeof candidate === 'number' && Number.isFinite(candidate)) {
      return normalizeStorageTimestamp(candidate)
    }
  }

  if (typeof entry.expires_at === 'number' && Number.isFinite(entry.expires_at)) {
    return normalizeStorageTimestamp(entry.expires_at)
  }

  const accessToken = entry.access_token
  if (typeof accessToken === 'string' && accessToken.includes('.')) {
    const issuedAt = decodeJwtTimeClaim(accessToken, 'iat')
    if (issuedAt !== null) {
      return issuedAt
    }
    const expiresAt = decodeJwtTimeClaim(accessToken, 'exp')
    if (expiresAt !== null) {
      return expiresAt
    }
  }

  return null
}

function compareStorageEntries(
  primaryValue: string,
  secondaryValue: string,
  compare?: DualStorageCompare
): number {
  const primaryTimestamp = getStorageEntryTimestamp(primaryValue)
  const secondaryTimestamp = getStorageEntryTimestamp(secondaryValue)

  if (
    primaryTimestamp !== null &&
    secondaryTimestamp !== null &&
    primaryTimestamp !== secondaryTimestamp
  ) {
    return primaryTimestamp > secondaryTimestamp ? 1 : -1
  }

  if (compare) {
    const customResult = compare(primaryValue, secondaryValue)
    if (Number.isFinite(customResult) && customResult !== 0) {
      return customResult > 0 ? 1 : -1
    }
  }

  // Two conflicting entries without any freshness signal: deterministically
  // prefer the primary side (the storage the client was configured with).
  return 1
}

/**
 * Composes two {@link SupportedStorage} backends into a single storage that
 * keeps the two copies reconciled across environments — for example a
 * request-cookie store on the server and `window.localStorage` in the browser.
 *
 * Reads inspect both entries and apply newest-wins reconciliation:
 * - When only one side holds the key, its value is returned and backfilled to
 *   the empty side (single-side backfill).
 * - When both sides hold a value, the newer entry — determined from an
 *   explicit timestamp field, the access-token JWT `iat`/`exp`, or the
 *   session `expires_at` — is returned and copied over the stale side
 *   (conflict takes the newer entry). An older copy can therefore never
 *   overwrite a freshly renewed token.
 *
 * Writes fan out to both sides, and removals delete the key from both sides,
 * so signing out cannot leave a stale session copy on the other medium.
 *
 * The first argument is the primary storage and is the deterministic winner
 * when two conflicting entries carry no freshness signal.
 *
 * @example Mirror the browser session into a cookie store for SSR
 * ```ts
 * import { createClient } from '@supabase/supabase-js'
 *
 * const cookieStorage = {
 *   getItem: (key: string) => readCookie(key) ?? null,
 *   setItem: (key: string, value: string) => writeCookie(key, value),
 *   removeItem: (key: string) => deleteCookie(key),
 * }
 *
 * const supabase = createClient('https://example.supabase.co', 'publishable-key', {
 *   auth: { secondaryStorage: cookieStorage },
 * })
 * ```
 *
 * @example Reconcile two storage adapters directly
 * ```ts
 * import { createDualStorage, memoryLocalStorageAdapter } from '@supabase/auth-js'
 *
 * const serverCookies = memoryLocalStorageAdapter()
 * const browserLocal = memoryLocalStorageAdapter()
 * const storage = createDualStorage(serverCookies, browserLocal)
 *
 * await storage.setItem('sb-project-auth-token', sessionJson)
 * ```
 *
 * @category Storage
 */
export function createDualStorage(
  primary: SupportedStorage,
  secondary: SupportedStorage,
  options: CreateDualStorageOptions = {}
): SupportedStorage {
  const { compare } = options

  const dualStorage: SupportedStorage = {
    getItem: async (key) => {
      const [primaryValue, secondaryValue] = await Promise.all([
        primary.getItem(key),
        secondary.getItem(key),
      ])

      // `== null` also covers adapters (notably request-cookie readers) that
      // return `undefined` for a missing cookie instead of `null`.
      if (primaryValue == null && secondaryValue == null) {
        return null
      }

      if (primaryValue == null) {
        // The primary side is missing the entry: backfill it from the
        // secondary side before returning the value.
        await primary.setItem(key, secondaryValue as string)
        return secondaryValue
      }

      if (secondaryValue == null) {
        // The secondary side is missing the entry: backfill it from the
        // primary side.
        await secondary.setItem(key, primaryValue)
        return primaryValue
      }

      if (primaryValue === secondaryValue) {
        return primaryValue
      }

      const primaryIsNewer = compareStorageEntries(primaryValue, secondaryValue, compare) > 0
      const winningValue = primaryIsNewer ? primaryValue : secondaryValue
      const staleStorage = primaryIsNewer ? secondary : primary

      // Copy the newer entry onto the stale side. This is a one-way
      // reconciliation toward the winner, so a stale copy is never allowed
      // to downgrade the value the caller just read.
      await staleStorage.setItem(key, winningValue)

      return winningValue
    },

    setItem: async (key, value) => {
      await Promise.all([primary.setItem(key, value), secondary.setItem(key, value)])
    },

    removeItem: async (key) => {
      await Promise.all([primary.removeItem(key), secondary.removeItem(key)])
    },
  }

  if (primary.isServer === true || secondary.isServer === true) {
    dualStorage.isServer = true
  }

  return dualStorage
}

/**
 * Alias of {@link createDualStorage} following the `*StorageAdapter` naming
 * of {@link memoryLocalStorageAdapter}.
 *
 * @category Storage
 */
export const createDualStorageAdapter = createDualStorage
