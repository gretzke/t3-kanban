import { effect, signal } from '@preact/signals'
import type { PushState } from '../src/shared/types.ts'
import { api, Failure } from './api.ts'
import { deviceLabel, isIos } from './device.ts'
import { currentRequest } from './logic.ts'
import { act, board, go } from './state.ts'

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
  await loadPush()
}

/** A device that is no longer in the list of the server stays off until the next tap. */
export async function loadPush() {
  if (busy.value) return
  const isLatest = beginLoad()
  const manager = registration?.pushManager
  let state: PushState
  let subscription: PushSubscription | null
  let hash: string | null
  try {
    state = await api.push()
    subscription = (await manager?.getSubscription()) ?? null
    hash = subscription && (await hashOf(subscription.endpoint))
  } catch {
    // The list loads again with the next change.
    return
  }
  if (!isLatest()) return
  if (subscription && !(isListed(state, hash) && keyOf(subscription) === state.publicKey)) {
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

function isListed(state: PushState, hash: string | null) {
  return state.subscriptions.some((device) => device.endpointHash === hash)
}

function keyOf({ options }: PushSubscription) {
  const bytes = new Uint8Array(options.applicationServerKey ?? new ArrayBuffer())
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
}

async function hashOf(endpoint: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(endpoint))
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

export function turnOn() {
  // Safari asks for the permission only if this is the first call after the tap.
  const subscribing = registration!.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: push.value!.publicKey!,
  })
  return change(async () => {
    let subscription: PushSubscription
    try {
      subscription = await subscribing
    } catch (error) {
      if ((error as Error).name === 'NotAllowedError') return
      throw error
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
  })
}

export function turnOff(id: number) {
  return change(async () => {
    await removeDevice(id)
    await (await registration!.pushManager.getSubscription())?.unsubscribe()
  })
}

export async function removeDevice(id: number) {
  try {
    await api.unsubscribe(id)
  } catch (error) {
    if (!(error instanceof Failure && error.status === 404)) throw error
  }
}

/** A load during the change would see a subscription that the server does not know yet, and remove it. */
async function change(run: () => Promise<void>) {
  busy.value = true
  beginLoad()
  await act(run)
  busy.value = false
  await loadPush()
}
