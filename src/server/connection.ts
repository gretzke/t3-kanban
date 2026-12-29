import { get as httpGet, type IncomingMessage } from 'node:http'
import { get as httpsGet } from 'node:https'
import type { Config } from './config.ts'
import type { Log } from './log.ts'

const TIMEOUT_MS = 5000
const REUSE_MS = 20_000
const MAX_BODY_BYTES = 10 * 1024

/** Without a connection a message would reach the chat, but its turn would fail. */
export interface Connection {
  /** Never throws. */
  isOnline(): Promise<boolean>
}

export function createConnection(config: Config, log: Log): Connection {
  const urls = config.connectionChecks
  let running: Promise<boolean> | undefined
  let last: { isOnline: boolean; at: number } | undefined

  async function check(): Promise<boolean> {
    const signal = new AbortController()
    const isOnline = await Promise.any(urls.map((url) => ask(url, signal.signal))).then(
      () => true,
      () => false,
    )
    signal.abort()
    if (isOnline !== (last?.isOnline ?? true)) log('info', 'connection.changed', { online: isOnline })
    last = { isOnline, at: Date.now() }
    return isOnline
  }

  return {
    async isOnline() {
      if (urls.length === 0) return true
      const age = last ? Date.now() - last.at : Infinity
      if (age >= 0 && age < REUSE_MS) return last!.isOnline
      running ??= check().finally(() => (running = undefined))
      return running
    },
  }
}

/** Resolves only for a good answer. A redirect is none, because a login page of a network answers with one. */
function ask(url: string, stop: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const signal = AbortSignal.any([stop, AbortSignal.timeout(TIMEOUT_MS)])
    const get = url.startsWith('https:') ? httpsGet : httpGet
    const call = get(url, { agent: false, signal }, (response) => {
      isGoodAnswer(response)
        .then((isGood) => (isGood ? resolve() : reject(new Error('Not online'))), reject)
        .finally(() => call.destroy())
    })
    call.on('error', reject)
  })
}

async function isGoodAnswer(response: IncomingMessage): Promise<boolean> {
  if (response.statusCode === 204) return true
  if (response.statusCode !== 200) return false
  let body = Buffer.alloc(0)
  for await (const chunk of response as AsyncIterable<Buffer>) {
    body = Buffer.concat([body, chunk]).subarray(0, MAX_BODY_BYTES)
    if (body.includes('Success')) return true
    if (body.length === MAX_BODY_BYTES) return false
  }
  return false
}
