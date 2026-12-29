import { createECDH } from 'node:crypto'
import type { Receiver } from './push-crypto.ts'

/** Decides which hosts get push requests. Nothing else makes a request to an address from outside. */

export const MAX_ENDPOINT = 1000

const HOSTS = [
  /^fcm\.googleapis\.com$/,
  /^updates\.push\.services\.mozilla\.com$/,
  /^([a-z0-9-]+\.)+push\.apple\.com$/,
  /^([a-z0-9-]+\.)+notify\.windows\.com$/,
]

export function isPushEndpoint(endpoint: string): boolean {
  // The URL parser removes white space, so the checked address would differ from the saved one.
  if (endpoint.length > MAX_ENDPOINT || /[\s#]/.test(endpoint) || !URL.canParse(endpoint)) return false
  const url = new URL(endpoint)
  return (
    url.protocol === 'https:' &&
    url.username === '' &&
    url.password === '' &&
    url.port === '' &&
    HOSTS.some((host) => host.test(url.hostname))
  )
}

export function isReceiver({ p256dh, auth }: Receiver): boolean {
  const point = bytesOf(p256dh)
  return bytesOf(auth)?.length === 16 && point?.length === 65 && point[0] === 4 && isOnCurve(point)
}

function bytesOf(value: string): Buffer | null {
  return /^[A-Za-z0-9_-]+$/.test(value) ? Buffer.from(value, 'base64url') : null
}

function isOnCurve(point: Buffer): boolean {
  const ecdh = createECDH('prime256v1')
  ecdh.generateKeys()
  try {
    ecdh.computeSecret(point)
    return true
  } catch {
    return false
  }
}
