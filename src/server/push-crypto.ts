import {
  createCipheriv,
  createECDH,
  createPrivateKey,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  sign,
  type ECDH,
} from 'node:crypto'

/** Encryption for Web Push (RFC 8291, aes128gcm) and the VAPID signature (RFC 8292). */

const CURVE = 'prime256v1'
const MAX_PAYLOAD_BYTES = 3500
const RECORD_BYTES = 4096
const TOKEN_LIFE_S = 12 * 3600
const RENEW_BEFORE_S = 3600
const CONTACT = 'https://github.com/gretzke/t3-kanban'

/** Base64url. The public key is the raw point of 65 bytes, the private key the raw number of 32 bytes. */
export interface KeyPair {
  publicKey: string
  privateKey: string
}

export interface Receiver {
  p256dh: string
  auth: string
}

export function newKeyPair(): KeyPair {
  const { x, y, d } = generateKeyPairSync('ec', { namedCurve: CURVE }).privateKey.export({ format: 'jwk' })
  const point = Buffer.concat([Buffer.from([4]), Buffer.from(x!, 'base64url'), Buffer.from(y!, 'base64url')])
  return { publicKey: point.toString('base64url'), privateKey: d! }
}

/** Throws if the private key is no key of the curve. */
export function publicKeyOf(privateKey: string): string {
  return ecdhOf(privateKey).getPublicKey('base64url')
}

function ecdhOf(privateKey: string): ECDH {
  const ecdh = createECDH(CURVE)
  ecdh.setPrivateKey(privateKey, 'base64url')
  return ecdh
}

/** Each message has its own sender key and salt. Only the test of the RFC example passes them. */
export function encrypt(
  payload: string,
  receiver: Receiver,
  senderKey: string = newKeyPair().privateKey,
  salt: Buffer = randomBytes(16),
): Buffer {
  const plain = Buffer.from(payload)
  if (plain.length > MAX_PAYLOAD_BYTES) throw new Error(`The push payload has ${plain.length} bytes`)
  const sender = ecdhOf(senderKey)
  const senderPoint = sender.getPublicKey()
  const receiverPoint = Buffer.from(receiver.p256dh, 'base64url')
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), receiverPoint, senderPoint])
  const secret = derive(sender.computeSecret(receiverPoint), Buffer.from(receiver.auth, 'base64url'), keyInfo, 32)
  const key = derive(secret, salt, 'Content-Encoding: aes128gcm\0', 16)
  const nonce = derive(secret, salt, 'Content-Encoding: nonce\0', 12)

  const cipher = createCipheriv('aes-128-gcm', key, nonce)
  const lastRecord = Buffer.from([2])
  const encrypted = [cipher.update(plain), cipher.update(lastRecord), cipher.final(), cipher.getAuthTag()]
  const recordSize = Buffer.alloc(4)
  recordSize.writeUInt32BE(RECORD_BYTES)
  return Buffer.concat([salt, recordSize, Buffer.from([senderPoint.length]), senderPoint, ...encrypted])
}

function derive(secret: Buffer, salt: Buffer, info: string | Buffer, length: number): Buffer {
  return Buffer.from(hkdfSync('sha256', secret, salt, info, length))
}

/** Returns the function that makes the Authorization header for the origin of a push service. */
export function createVapid(keys: KeyPair): (audience: string, nowMs?: number) => string {
  const point = Buffer.from(keys.publicKey, 'base64url')
  const x = point.subarray(1, 33).toString('base64url')
  const y = point.subarray(33).toString('base64url')
  const key = createPrivateKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', x, y, d: keys.privateKey } })
  const tokens = new Map<string, { header: string; expires: number }>()
  return (audience, nowMs = Date.now()) => {
    const seconds = Math.floor(nowMs / 1000)
    const known = tokens.get(audience)
    if (known && known.expires - seconds >= RENEW_BEFORE_S) return known.header
    const expires = seconds + TOKEN_LIFE_S
    const claims = [
      { typ: 'JWT', alg: 'ES256' },
      { aud: audience, exp: expires, sub: CONTACT },
    ]
    const content = claims.map((part) => Buffer.from(JSON.stringify(part)).toString('base64url')).join('.')
    const signature = sign('sha256', Buffer.from(content), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url')
    const header = `vapid t=${content}.${signature}, k=${keys.publicKey}`
    tokens.set(audience, { header, expires })
    return header
  }
}
