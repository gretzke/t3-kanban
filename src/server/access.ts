import type { Config } from './config.ts'

/** Decides about access before the router runs and before the body is read. */

export interface RequestHead {
  method: string
  /** The raw request path without the query. */
  path: string
  /** Name and value pairs as Node gives them, with duplicates. */
  rawHeaders: string[]
}

export type Verdict = { ok: true } | { ok: false; status: number; message: string }

const ALLOWED: Verdict = { ok: true }

function deny(status: number, message: string): Verdict {
  return { ok: false, status, message }
}

/** Requests to 127.0.0.1:localPort. They act as the human. */
export function checkLocal(head: RequestHead, config: Config): Verdict {
  if (headerNames(head).some(isProxyHeader)) {
    return deny(403, `Use the tailnet port for tailscale serve: ${config.tailnetPort}`)
  }
  const hosts = headerValues(head, 'host')
  const allowedHosts = [`127.0.0.1:${config.localPort}`, `localhost:${config.localPort}`]
  if (hosts.length === 0 || !hosts.every((host) => allowedHosts.includes(host))) {
    return deny(403, 'This host name is not allowed')
  }
  return checkBrowser(head, `http://${hosts[0]}`)
}

/** Requests from other devices through tailscale serve. They act as the human after the login check. */
export function checkTailnet(head: RequestHead, config: Config): Verdict {
  if (config.allowedLogins.length === 0) return deny(403, 'allowedLogins in config.json is empty')
  if (config.publicUrl === null) return deny(403, 'publicUrl in config.json is not set')
  if (headerNames(head).includes('tailscale-funnel-request')) {
    return deny(403, 'Requests through Tailscale Funnel are not allowed')
  }
  const publicUrl = new URL(config.publicUrl)
  const hosts = headerValues(head, 'host')
  if (hosts.length === 0 || !hosts.every((host) => host === publicUrl.host)) {
    return deny(403, 'This host name is not allowed')
  }
  const logins = headerValues(head, 'tailscale-user-login')
  const login = logins[0]?.trim().toLowerCase()
  if (logins.length !== 1 || !login || !config.allowedLogins.includes(login)) {
    return deny(403, 'This Tailscale login is not allowed')
  }
  return checkBrowser(head, publicUrl.origin)
}

/** Requests to the Unix socket. They act as an agent. */
export function checkAgent(head: RequestHead): Verdict {
  return head.path.startsWith('/agent/') ? ALLOWED : deny(404, 'Not found')
}

/** Stops a page of another origin that is open in a browser of the user. */
function checkBrowser(head: RequestHead, allowedOrigin: string): Verdict {
  if (head.method === 'OPTIONS') return deny(405, 'Method not allowed')
  const origins = headerValues(head, 'origin')
  if (!origins.every((origin) => origin === allowedOrigin)) {
    return deny(403, 'Requests from another origin are not allowed')
  }
  if (!isSameSite(head) && !isPageVisit(head)) {
    return deny(403, 'Requests from another site are not allowed')
  }
  if (head.method !== 'GET' && head.method !== 'HEAD') {
    if (origins.length === 0) return deny(403, 'The Origin header is missing')
    if (headerValues(head, 'x-kanban').join() !== '1') return deny(403, 'The header X-Kanban: 1 is missing')
  }
  if (origins.length > 1 || headerValues(head, 'host').length > 1) {
    return deny(400, 'Duplicate Host or Origin header')
  }
  if (needsJson(head) && !hasJson(head)) return deny(415, 'Content-Type must be application/json')
  return ALLOWED
}

function isProxyHeader(name: string): boolean {
  return name.startsWith('tailscale-') || name.startsWith('x-forwarded-') || name === 'forwarded'
}

function isSameSite(head: RequestHead): boolean {
  return headerValues(head, 'sec-fetch-site').every((site) => site === 'same-origin' || site === 'none')
}

/** A link on another site may open the app, but it cannot load data. */
function isPageVisit(head: RequestHead): boolean {
  return (
    head.method === 'GET' &&
    headerValues(head, 'sec-fetch-mode').join() === 'navigate' &&
    !/^\/(api|media)(\/|$)/.test(head.path)
  )
}

function needsJson(head: RequestHead): boolean {
  return ['POST', 'PUT', 'PATCH'].includes(head.method) && head.path !== '/api/media'
}

function hasJson(head: RequestHead): boolean {
  const type = headerValues(head, 'content-type')[0] ?? ''
  return type.split(';')[0]?.trim().toLowerCase() === 'application/json'
}

function headerNames(head: RequestHead): string[] {
  return head.rawHeaders.filter((_, index) => index % 2 === 0).map((name) => name.toLowerCase())
}

function headerValues(head: RequestHead, name: string): string[] {
  return head.rawHeaders.filter((_, index) => index % 2 === 1 && head.rawHeaders[index - 1]?.toLowerCase() === name)
}
