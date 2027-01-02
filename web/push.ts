import { computed, effect, signal } from '@preact/signals'
import type { PushState } from '../src/shared/types.ts'
import { api, Failure } from './api.ts'
import { deviceLabel, isDesktopChromium, isIos } from './device.ts'
import { currentRequest, endedPushes, isStaleSubscription } from './logic.ts'
import { pushSupport } from './push-support.ts'
import { act, board, go } from './state.ts'

const hasPush = 'serviceWorker' in navigator && 'PushManager' in window
const isChromium = 'userAgentData' in navigator
const support = pushSupport({
  version: navigator.userAgent,
  isChromium,
  isDesktopChromium: isDesktopChromium(navigator),
  storage: () => localStorage,
  isAllowed: () => Notification.permission === 'granted',
  isOnline: () => navigator.onLine,
  isConnected: async () => (await api.checkPush()).reachable,
  wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: () => performance.now(),
})

export const noPush = computed(() => !hasPush || support.missing.value)
export const push = signal<PushState | null>(null)
/** Hash of the subscription of this browser. */
export const ownHash = signal<string | null>(null)
/** The switch can work: the browser has push, and its state is loaded. */
export const canPush = signal(false)
export const blocked = signal(false)
export const busy = signal(false)

/** iOS has push only in the app on the home screen. */
export const needsHomeScreen =
  isIos(navigator) && !matchMedia('(display-mode: standalone)').matches && !('PushManager' in window)

let registration: ServiceWorkerRegistration | undefined
const beginLoad = currentRequest()

export async function startPush() {
  effect(() => {
    const count = board.value?.counts.unreadNotifications
    if (count !== undefined) navigator.setAppBadge?.(count).catch(() => {})
  })
  if (!('serviceWorker' in navigator)) return
  navigator.serviceWorker.addEventListener('message', ({ data }) => go(data.navigate))
  try {
    await navigator.serviceWorker.register('/sw.js')
  } catch {
    return
  }
  registration = await navigator.serviceWorker.ready
  effect(() => {
    if (board.value) void closeEnded()
  })
  await loadPush()
}

/** The next push closes the ended ones only where the browser lets it, and it can take hours, so the open app closes them too. */
async function closeEnded() {
  try {
    // Before the list, so that a push that arrives in between is not missing in it.
    const shown = await registration!.getNotifications()
    if (shown.length === 0) return
    for (const notification of endedPushes(shown, await api.notifications())) notification.close()
  } catch {
    // An older browser cannot list them, and after an error the next change tries again.
  }
}

/** One change or check at a time, also over all tabs. Else a check removes a subscription that another tab still saves. */
function locked(name: string, run: () => Promise<void>, ifAvailable = false): Promise<void> {
  if (!navigator.locks) return run()
  return navigator.locks.request(name, { ifAvailable }, async (lock) => {
    if (lock) await run()
  })
}

/** A device that is no longer in the list of the server stays off until the next tap. */
export async function loadPush() {
  if (busy.value) return
  const isLatest = beginLoad()
  // The list loads again with the next change, so an error here needs no message.
  await locked('push', () => check(isLatest)).catch(() => {})
}

async function check(isLatest: () => boolean) {
  if (!isLatest()) return
  const manager = hasPush ? registration?.pushManager : undefined
  const state = await api.push()
  const subscription = (await manager?.getSubscription()) ?? null
  let hash = subscription && (await hashOf(subscription.endpoint))
  if (!isLatest()) return
  if (subscription && isStaleSubscription(state, hash!, keyOf(subscription))) {
    busy.value = true
    await subscription.unsubscribe().catch(() => {})
    busy.value = false
    hash = null
  }
  push.value = state
  ownHash.value = hash
  blocked.value = !!manager && Notification.permission === 'denied'
  canPush.value = !!manager
}

function keyOf({ options }: PushSubscription) {
  if (!options?.applicationServerKey) return null
  const bytes = new Uint8Array(options.applicationServerKey)
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
}

async function hashOf(endpoint: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(endpoint))
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

// The browser can still be working on a request after the time limit.
let pending: Promise<PushSubscription> | undefined

function subscribe(manager: PushManager) {
  pending ??= manager.subscribe({ userVisibleOnly: true, applicationServerKey: push.value!.publicKey! }).finally(() => {
    pending = undefined
  })
  return pending
}

let isTested = false

/** With permission the browser can show whether push works without a tap. Once per page load. */
export async function testPush() {
  const manager = registration?.pushManager
  if (
    isTested || !isChromium || !hasPush || !manager || !push.value?.available || !push.value.publicKey ||
    busy.value || Notification.permission !== 'granted' || support.works()
  ) return
  isTested = true
  await locked('push-subscribe', async () => {
    if (await manager.getSubscription() || Notification.permission !== 'granted') return
    const result = await support.follow(subscribe(manager), loadPush)
    // Only the locked check removes an unlisted test subscription, here or on the next load. A tap can reuse it.
    if (result === 'works') await loadPush()
  }, true).catch(() => {})
}

export async function turnOn() {
  const manager = registration!.pushManager
  // Safari can ask only on the first call after the tap. The question must not hold either lock.
  const asking = Notification.permission !== 'granted' ? subscribe(manager) : null
  busy.value = true
  beginLoad()
  let changing = false
  try {
    const answer = asking && (await support.follow(asking, loadPush))
    // Two tabs can get different addresses. Take push-subscribe before push.
    await locked('push-subscribe', async () => {
      if (support.missing.value) return
      const result = answer ?? (await support.follow(subscribe(manager), loadPush))
      changing = true
      await change(async () => {
        if (checkSubscriptionResult(result)) await saveSubscription(manager)
      })
    })
  } finally {
    if (!changing) busy.value = false
  }
}

function checkSubscriptionResult(result: 'works' | 'none' | Error) {
  if (result === 'works') return true
  if (result === 'none' || result.name === 'NotAllowedError') return false
  throw result
}

async function saveSubscription(manager: PushManager) {
  // A check that had the lock at the tap can have removed the subscription.
  let subscription = await manager.getSubscription()
  if (!subscription) {
    const retry = subscribe(manager)
    if (!checkSubscriptionResult(await support.follow(retry, loadPush))) return
    subscription = await retry
  }
  const { endpoint, keys } = subscription.toJSON()
  try {
    await api.subscribe({
      endpoint: endpoint!,
      keys: { p256dh: keys!.p256dh!, auth: keys!.auth! },
      label: deviceLabel(navigator),
    })
  } catch (error) {
    await subscription.unsubscribe()
    throw error
  }
}

export function turnOff(hash: string) {
  return change(async () => {
    await removeDevice(hash)
    const subscription = await registration!.pushManager.getSubscription()
    // Another tab can have made a new one since the list of this tab.
    if (subscription && (await hashOf(subscription.endpoint)) === hash) await subscription.unsubscribe()
  })
}

export async function removeDevice(hash: string) {
  try {
    await api.unsubscribe(hash)
  } catch (error) {
    if (!(error instanceof Failure && error.status === 404)) throw error
  }
}

async function change(run: () => Promise<void>) {
  busy.value = true
  beginLoad()
  try {
    await act(() => locked('push', run))
  } finally {
    busy.value = false
  }
  await loadPush()
}
