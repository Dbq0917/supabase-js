import { GoTrueClient, createDualStorage, createDualStorageAdapter } from '../src'
import { setItemAsync } from '../src/lib/helpers'
import type { SupportedStorage } from '../src/lib/types'

const STORAGE_KEY = 'sb-dual-end-auth-token'

/**
 * Builds a minimal but structurally valid auth session entry whose access
 * token carries the given JWT `iat`/`exp` claims, so the dual-storage
 * reconciler can order the two copies the way refreshed tokens are ordered
 * in the real server-cookie vs browser-localStorage scenario.
 */
function sessionEntry(options: {
  issuedAtSeconds: number
  expiresAtSeconds?: number
  accessToken?: string
  refreshToken?: string
}): string {
  const { issuedAtSeconds } = options
  const expiresAtSeconds = options.expiresAtSeconds ?? issuedAtSeconds + 3600
  const encode = (payload: unknown) => Buffer.from(JSON.stringify(payload)).toString('base64url')
  const accessToken =
    options.accessToken ??
    `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({
      iat: issuedAtSeconds,
      exp: expiresAtSeconds,
      sub: 'dual-end-user',
    })}.signature`

  return JSON.stringify({
    access_token: accessToken,
    refresh_token: options.refreshToken ?? `refresh-token-${issuedAtSeconds}`,
    token_type: 'bearer' as const,
    expires_in: 3600,
    expires_at: expiresAtSeconds,
    user: { id: 'dual-end-user', aud: 'authenticated', role: 'authenticated' },
  })
}

function futureSessionEntry(ageSeconds = 60): string {
  const nowSeconds = Math.floor(Date.now() / 1000)
  return sessionEntry({
    issuedAtSeconds: nowSeconds - ageSeconds,
    expiresAtSeconds: nowSeconds + 3600,
  })
}

function staleSessionEntry(): string {
  const nowSeconds = Math.floor(Date.now() / 1000)
  return sessionEntry({
    issuedAtSeconds: nowSeconds - 7200,
    expiresAtSeconds: nowSeconds - 3600,
    refreshToken: 'refresh-token-old',
  })
}

/**
 * A storage adapter backed by an in-memory map that also records every write
 * and removal, standing in for either the request-cookie store the server
 * can only read from the incoming request or the browser's localStorage.
 */
function createRecordingStorage(label: string): SupportedStorage & {
  label: string
  entries: Map<string, string>
  writes: Array<{ key: string; value: string }>
  removals: string[]
} {
  const map = new Map<string, string>()
  const writes: Array<{ key: string; value: string }> = []
  const removals: string[] = []
  return {
    label,
    entries: map,
    writes,
    removals,
    async getItem(key) {
      return map.get(key) ?? null
    },
    async setItem(key, value) {
      map.set(key, value)
      writes.push({ key, value })
    },
    async removeItem(key) {
      map.delete(key)
      removals.push(key)
    },
  }
}

describe('Dual-end login state storage (server cookie + browser local)', () => {
  test('one case covers single-side backfill and conflict takes the newer entry', async () => {
    const serverCookie = createRecordingStorage('request-cookie')
    const browserLocal = createRecordingStorage('browser-local')
    const dual = createDualStorage(serverCookie, browserLocal)

    // --- Behavior 1: single-side backfill ---------------------------------
    // The browser renewed and wrote only its own store (the two instances
    // previously had separate storages). Reading through the reconciler must
    // return the entry and backfill the empty server-cookie side.
    const browserOnlySession = futureSessionEntry(30)
    browserLocal.entries.set(STORAGE_KEY, browserOnlySession)

    const readFromBrowserSide = await dual.getItem(STORAGE_KEY)
    expect(readFromBrowserSide).toBe(browserOnlySession)
    expect(serverCookie.entries.get(STORAGE_KEY)).toBe(browserOnlySession)

    // The reverse direction: a cookie present on the server (e.g. the
    // post-login cookie set for SSR) is backfilled into an empty browser
    // store.
    const reverseServer = createRecordingStorage('request-cookie-2')
    const reverseBrowser = createRecordingStorage('browser-local-2')
    const reverseDual = createDualStorage(reverseServer, reverseBrowser)
    const cookieOnlySession = futureSessionEntry(120)
    reverseServer.entries.set(STORAGE_KEY, cookieOnlySession)

    const readFromCookieSide = await reverseDual.getItem(STORAGE_KEY)
    expect(readFromCookieSide).toBe(cookieOnlySession)
    expect(reverseBrowser.entries.get(STORAGE_KEY)).toBe(cookieOnlySession)

    // --- Behavior 2: conflict takes the newer entry ---------------------
    // Two copies diverged after concurrent renewal: the request cookie still
    // carries the old token while the browser store holds the freshly
    // renewed one. Newest-wins must select the browser token and copy it
    // over the stale cookie — never let the old copy win.
    const conflictServer = createRecordingStorage('request-cookie-3')
    const conflictBrowser = createRecordingStorage('browser-local-3')
    const conflictDual = createDualStorage(conflictServer, conflictBrowser)

    const oldSession = staleSessionEntry()
    const newSession = futureSessionEntry(10)
    conflictServer.entries.set(STORAGE_KEY, oldSession)
    conflictBrowser.entries.set(STORAGE_KEY, newSession)

    const winner = (await conflictDual.getItem(STORAGE_KEY)) as string
    const winnerSession = JSON.parse(winner) as { access_token: string }
    const newSessionParsed = JSON.parse(newSession) as { access_token: string }
    expect(winnerSession.access_token).toBe(newSessionParsed.access_token)
    expect(winner).toBe(newSession)

    // The stale server-cookie copy is backfilled with the newer entry.
    expect(conflictServer.entries.get(STORAGE_KEY)).toBe(newSession)
    // The fresh browser copy is untouched (no downgrade).
    expect(conflictBrowser.entries.get(STORAGE_KEY)).toBe(newSession)

    // Order independence: when the fresh entry sits in the primary slot and
    // the stale entry in the secondary slot, the fresh token still wins.
    const swappedPrimary = createRecordingStorage('fresh-primary')
    const swappedSecondary = createRecordingStorage('stale-secondary')
    swappedPrimary.entries.set(STORAGE_KEY, newSession)
    swappedSecondary.entries.set(STORAGE_KEY, oldSession)
    const swappedDual = createDualStorage(swappedPrimary, swappedSecondary)
    const swappedWinner = (await swappedDual.getItem(STORAGE_KEY)) as string
    expect(JSON.parse(swappedWinner).access_token).toBe(JSON.parse(newSession).access_token)
    expect(swappedSecondary.entries.get(STORAGE_KEY)).toBe(newSession)
  })

  test('writes fan out to both sides and removeItem clears both copies', async () => {
    const serverCookie = createRecordingStorage('request-cookie')
    const browserLocal = createRecordingStorage('browser-local')
    const dual = createDualStorage(serverCookie, browserLocal)

    const session = futureSessionEntry()
    await dual.setItem(STORAGE_KEY, session)
    await dual.setItem(`${STORAGE_KEY}-user`, JSON.stringify({ user: { id: 'u1' } }))

    expect(serverCookie.entries.get(STORAGE_KEY)).toBe(session)
    expect(browserLocal.entries.get(STORAGE_KEY)).toBe(session)
    expect(serverCookie.entries.get(`${STORAGE_KEY}-user`)).toBeTruthy()
    expect(browserLocal.entries.get(`${STORAGE_KEY}-user`)).toBeTruthy()

    await dual.removeItem(STORAGE_KEY)
    expect(await dual.getItem(STORAGE_KEY)).toBeNull()
    expect(serverCookie.entries.has(STORAGE_KEY)).toBe(false)
    expect(browserLocal.entries.has(STORAGE_KEY)).toBe(false)
    expect(serverCookie.removals).toContain(STORAGE_KEY)
    expect(browserLocal.removals).toContain(STORAGE_KEY)
  })

  test('the adapter factory alias resolves to the same implementation', () => {
    expect(createDualStorageAdapter).toBe(createDualStorage)
  })

  test('GoTrueClient wires secondaryStorage through the dual-storage adapter', async () => {
    const primary = createRecordingStorage('primary')
    const secondary = createRecordingStorage('secondary-cookie')

    const client = new GoTrueClient({
      url: 'http://localhost:9999',
      storageKey: STORAGE_KEY,
      storage: primary,
      secondaryStorage: secondary,
      autoRefreshToken: false,
      persistSession: true,
      skipAutoInitialize: true,
    })

    expect((client as unknown as { secondaryStorage: SupportedStorage }).secondaryStorage).toBe(
      secondary
    )
    // The client's active storage is the reconciled adapter, not the raw
    // primary backend.
    expect((client as unknown as { storage: SupportedStorage }).storage).not.toBe(primary)

    // Simulate a session that only exists on the secondary (cookie) side,
    // written through the normal JSON storage helper.
    const session = JSON.parse(futureSessionEntry()) as Parameters<typeof setItemAsync>[2]
    await setItemAsync(secondary, STORAGE_KEY, session)
    expect(primary.entries.has(STORAGE_KEY)).toBe(false)

    const { data, error } = await client.getSession()
    expect(error).toBeNull()
    expect(data.session).not.toBeNull()
    expect(data.session?.access_token).toBe(session.access_token)

    // getSession()'s reconciled read backfilled the primary side.
    expect(primary.entries.get(STORAGE_KEY)).toBe(secondary.entries.get(STORAGE_KEY))

    await client.dispose?.()
  })

  test('signOut(local) clears the session from both storage sides', async () => {
    const serverCookie = createRecordingStorage('request-cookie')
    const browserLocal = createRecordingStorage('browser-local')

    const logoutFetch = jest.fn(
      async () =>
        new Response(JSON.stringify({}), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
    )

    const client = new GoTrueClient({
      url: 'http://localhost:9999',
      storageKey: `${STORAGE_KEY}-signout`,
      storage: browserLocal,
      secondaryStorage: serverCookie,
      autoRefreshToken: false,
      persistSession: true,
      skipAutoInitialize: true,
      fetch: logoutFetch as unknown as typeof fetch,
    })

    const storageKey = `${STORAGE_KEY}-signout`
    const session = JSON.parse(futureSessionEntry())
    await setItemAsync(client['storage'] as SupportedStorage, storageKey, session)
    await setItemAsync(client['storage'] as SupportedStorage, `${storageKey}-user`, {
      user: { id: 'u1' },
    })

    // The dual write mirrored the session to both raw sides.
    expect(browserLocal.entries.has(storageKey)).toBe(true)
    expect(serverCookie.entries.has(storageKey)).toBe(true)

    const { error } = await client.signOut({ scope: 'local' })
    expect(error).toBeNull()

    // The old copy on the other side must not survive sign-out.
    expect(browserLocal.entries.has(storageKey)).toBe(false)
    expect(serverCookie.entries.has(storageKey)).toBe(false)
    expect(browserLocal.entries.has(`${storageKey}-user`)).toBe(false)
    expect(serverCookie.entries.has(`${storageKey}-user`)).toBe(false)
  })
})
