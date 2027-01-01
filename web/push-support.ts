import { signal, type ReadonlySignal } from '@preact/signals'

export interface PushBrowser {
  /** A new version can have push, so the result of another one does not count. */
  version: string
  isChromium: boolean
  /** Only there the time of an answer and silence have a known meaning. */
  isDesktopChromium: boolean
  storage(): Pick<Storage, 'getItem' | 'setItem'>
  isAllowed(): boolean
  isOnline(): boolean
  isConnected(): Promise<boolean>
  wait(ms: number): Promise<void>
  now(): number
}

type State = 'works' | 'none'
const KEY = 'push-support'
/** A first subscription on a busy computer took 54 seconds. */
const SILENCE_MS = 90_000

function read(browser: PushBrowser): State | undefined {
  try {
    const saved = JSON.parse(browser.storage().getItem(KEY) ?? 'null')
    if (saved?.version === browser.version && (saved.state === 'works' || saved.state === 'none')) return saved.state
  } catch {
    // Storage can be blocked or the entry damaged.
  }
}

export function pushSupport(browser: PushBrowser) {
  let state = read(browser)
  let timedOut = false
  const missing = signal(state === 'none')

  function remember(result: State) {
    state = result
    missing.value = result === 'none'
    try {
      browser.storage().setItem(KEY, JSON.stringify({ version: browser.version, state }))
    } catch {
      // The result still holds for this page.
    }
    return result
  }

  const works = () => state === 'works'

  async function silence(subscribing: Promise<unknown>, onLate: () => void, wasOffline: boolean): Promise<State | Error> {
    timedOut = true
    let succeeded = false
    void subscribing.then(() => {
      succeeded = true
      remember('works')
      onLate()
    }, () => {})
    if (missing.value) return 'none'
    if (!wasOffline && browser.isDesktopChromium && !works()) {
      let connected = false
      try {
        connected = await browser.isConnected()
      } catch {
        // No proof of a connection.
      }
      if (succeeded) return 'works'
      if (connected) return remember('none')
    }
    return new Error('The browser did not answer. Try again.')
  }

  async function follow(subscribing: Promise<unknown>, onLate: () => void): Promise<State | Error> {
    const answer = subscribing.then(
      () => 'works' as const,
      (error: unknown) => error instanceof Error ? error : new Error(String(error)),
    )
    // The question of the browser can stay open as long as the user needs.
    let allowedSince: number | undefined
    let wasOffline = false
    for (;;) {
      const now = browser.now()
      if (allowedSince === undefined && browser.isAllowed()) allowedSince = now
      if (allowedSince !== undefined) {
        if (!browser.isOnline()) wasOffline = true
        if (now - allowedSince >= SILENCE_MS) return silence(subscribing, onLate, wasOffline)
      }
      const result = await Promise.race([answer, browser.wait(1000)])
      if (result === undefined) continue
      if (result === 'works') return remember('works')
      if (!browser.isChromium || result.name !== 'AbortError') return result
      if (result.message.includes('push service not available')) return remember('none')
      // After a timeout the next tap can get the old request's answer.
      if (
        !timedOut && browser.isDesktopChromium && !works() && browser.isAllowed() &&
        (allowedSince === undefined || browser.now() - allowedSince < 2000) &&
        result.message.includes('push service error')
      ) return remember('none')
      return result
    }
  }

  return { missing: missing as ReadonlySignal<boolean>, works, follow }
}

interface PushLine {
  needsHomeScreen: boolean
  available?: boolean
  canPush: boolean
  noPush: boolean
  blocked: boolean
  own: boolean
}

export function pushLine({ needsHomeScreen, available, canPush, noPush, blocked, own }: PushLine) {
  if (needsHomeScreen) return 'hint'
  if (!available || (!canPush && !noPush)) return null
  if (blocked && !own) return 'blocked'
  if (noPush && !own) return 'gray'
  return 'switch'
}
