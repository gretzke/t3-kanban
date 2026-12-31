import { chmodSync, createReadStream, readdirSync, rmSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type RequestListener, type Server, type ServerResponse } from 'node:http'
import { extname, join, relative, sep } from 'node:path'
import { LIMITS, type ApiError, type ErrorCode } from '../shared/types.ts'
import { checkAgent, checkLocal, checkTailnet, type RequestHead, type Verdict } from './access.ts'
import type { Config } from './config.ts'
import { AppError, badRequest, messageOf, StartupError } from './errors.ts'
import { tooLargeText, type Fields } from './input.ts'
import type { Log } from './log.ts'

export interface Call {
  req: IncomingMessage
  res: ServerResponse
  /** Decoded values of the :name parts of the route, in order. */
  params: string[]
  query: URLSearchParams
  body: () => Promise<Fields>
}

/** Undefined means that the handler wrote the response. */
export type Reply = { status: number; body?: unknown } | undefined

export interface Route {
  method: string
  segments: string[]
  handle: (call: Call) => Reply | Promise<Reply>
  maxJsonBytes: number
}

export function route(method: string, path: string, handle: Route['handle'], maxJsonBytes: number = LIMITS.jsonBytes): Route {
  return { method, segments: path.split('/'), handle, maxJsonBytes }
}

export const ok = (body: unknown): Reply => ({ status: 200, body })
export const created = (body: unknown): Reply => ({ status: 201, body })
export const noContent = (): Reply => ({ status: 204 })

const STATUS_OF: Record<ErrorCode, number> = {
  bad_request: 400,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  draft_conflict: 409,
  too_large: 413,
  unavailable: 503,
  internal: 500,
}

const WEB_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'X-Frame-Options': 'DENY',
}

const HTML_POLICY = [
  "default-src 'self'",
  "img-src 'self' blob: data:",
  "media-src 'self' blob:",
  "style-src 'self' 'unsafe-inline'",
  "connect-src 'self'",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ')

const STATIC_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.map': 'application/json',
}

/** Changes the text of a static file at each request. The key is the URL path. */
export type Rewrites = Map<string, (text: string) => string>

/** The files of the web app. */
interface Site {
  files: Map<string, string>
  rewrites: Rewrites
}

export interface Listeners {
  close(): void
}

export async function listen(options: {
  config: Config
  webFolder: string
  rewrites: Rewrites
  socketPath: string
  humanRoutes: Route[]
  agentRoutes: Route[]
  log: Log
}): Promise<Listeners> {
  const { config, log } = options
  const site = { files: staticFiles(options.webFolder), rewrites: options.rewrites }
  if (!site.files.has('/index.html')) log('warn', 'web.missing', { folder: options.webFolder })
  const web = (check: (head: RequestHead, config: Config) => Verdict) =>
    listener(log, WEB_HEADERS, (head) => check(head, config), options.humanRoutes, site)
  const agent = listener(log, {}, checkAgent, options.agentRoutes, { files: new Map(), rewrites: new Map() })

  const servers = [newServer(web(checkLocal)), newServer(web(checkTailnet)), newServer(agent)] as const
  await listenOnPort(servers[0], config.localPort, 'localPort')
  await listenOnPort(servers[1], config.tailnetPort, 'tailnetPort')
  await listenOnSocket(servers[2], options.socketPath)
  return {
    close: () => {
      for (const server of servers) {
        server.close()
        server.closeIdleConnections()
      }
    },
  }
}

function newServer(handle: RequestListener): Server {
  return createServer({ requestTimeout: 0, headersTimeout: 30_000 }, handle)
}

function listenOnPort(server: Server, port: number, key: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', (error: NodeJS.ErrnoException) => {
      const reason = error.code === 'EADDRINUSE' ? 'is already in use' : `cannot be used (${error.message})`
      reject(new StartupError(`Port ${port} ${reason}. Change "${key}" in config.json.`))
    })
    server.listen(port, '127.0.0.1', () => resolve())
  })
}

/** The caller holds the lock of the data folder, so an existing socket file is stale. */
function listenOnSocket(server: Server, path: string): Promise<void> {
  rmSync(path, { force: true })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    const previous = process.umask(0o077)
    server.listen(path, () => {
      chmodSync(path, 0o600)
      resolve()
    })
    process.umask(previous)
  })
}

function listener(
  log: Log,
  headers: Record<string, string>,
  check: (head: RequestHead) => Verdict,
  routes: Route[],
  site: Site,
): RequestListener {
  return (req, res) => {
    for (const [name, value] of Object.entries(headers)) res.setHeader(name, value)
    const target = req.url ?? ''
    const queryStart = target.indexOf('?')
    const path = queryStart < 0 ? target : target.slice(0, queryStart)
    const method = req.method ?? ''
    const verdict = check({ method, path, rawHeaders: req.rawHeaders })
    if (!verdict.ok) return refuse(res, verdict.status, verdict.message)

    const query = new URLSearchParams(queryStart < 0 ? '' : target.slice(queryStart))
    respond(req, res, path, query, routes, site).catch((error: unknown) => {
      if (!(error instanceof AppError)) {
        log('error', 'request.failed', { method, route: path.split('/').slice(0, 3).join('/'), error: stackOf(error) })
      }
      if (res.headersSent) res.destroy()
      else sendError(res, error)
    })
  }
}

async function respond(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  query: URLSearchParams,
  routes: Route[],
  site: Site,
): Promise<void> {
  const segments = path.split('/')
  const matches = routes.filter((candidate) => matchesPath(candidate, segments))
  const method = req.method === 'HEAD' ? 'GET' : req.method
  const match = matches.find((candidate) => candidate.method === method)
  if (match) {
    const params = segments.filter((_, index) => match.segments[index]?.startsWith(':')).map(decodeSegment)
    const reply = await match.handle({ req, res, params, query, body: () => readJson(req, match.maxJsonBytes) })
    if (reply) sendJson(res, reply.status, reply.body)
    return
  }
  if (matches.length > 0) return refuse(res, 405, 'Method not allowed')
  if (method === 'GET' && !/^\/(api|media|agent)(\/|$)/.test(path)) return sendStatic(req, res, path, site)
  refuse(res, 404, 'Not found')
}

function matchesPath(candidate: Route, segments: string[]): boolean {
  return (
    candidate.segments.length === segments.length &&
    candidate.segments.every((part, index) => (part.startsWith(':') ? segments[index] !== '' : part === segments[index]))
  )
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment)
  } catch {
    throw badRequest('The path is not valid')
  }
}

async function readJson(req: IncomingMessage, maxBytes: number): Promise<Fields> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length
    if (size > maxBytes) throw new AppError('too_large', tooLargeText(maxBytes))
    chunks.push(chunk)
  }
  if (size === 0) return {}
  let body: unknown
  try {
    body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw badRequest('The request body is not valid JSON')
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw badRequest('The request body must be a JSON object')
  }
  return body as Fields
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.setHeader('Cache-Control', 'no-store')
  if (body === undefined) {
    res.writeHead(status).end()
    return
  }
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(body))
}

function sendError(res: ServerResponse, error: unknown): void {
  const known = error instanceof AppError ? error : new AppError('internal', 'Internal error. See logs/server.log.')
  const body: ApiError = { error: { code: known.code, message: known.message } }
  if (known.hint) body.error.hint = known.hint
  if (known.code === 'too_large') res.setHeader('Connection', 'close')
  sendJson(res, STATUS_OF[known.code], body)
}

/** Answers without a read of the body and closes the connection. */
function refuse(res: ServerResponse, status: number, message: string): void {
  const code: ErrorCode = status === 403 ? 'forbidden' : status === 404 ? 'not_found' : 'bad_request'
  res.setHeader('Connection', 'close')
  sendJson(res, status, { error: { code, message } } satisfies ApiError)
}

function stackOf(error: unknown): string {
  return error instanceof Error && error.stack ? error.stack.split('\n').slice(0, 6).join(' | ') : messageOf(error)
}

/** URL path to file path. Only files that exist at the start are served. */
function staticFiles(folder: string): Map<string, string> {
  if (!statSync(folder, { throwIfNoEntry: false })) return new Map()
  const files = readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
  return new Map(files.map((file) => [`/${relative(folder, file).split(sep).join('/')}`, file]))
}

async function sendStatic(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  { files, rewrites }: Site,
): Promise<void> {
  const known = files.has(path) ? path : extname(path) === '' ? '/index.html' : null
  const file = known && files.get(known)
  if (!known || !file) return refuse(res, 404, 'Not found')
  const rewrite = rewrites.get(known)
  const text = rewrite?.(await readFile(file, 'utf8'))
  const type = STATIC_TYPES[extname(known)] ?? 'application/octet-stream'
  if (type.startsWith('text/html')) res.setHeader('Content-Security-Policy', HTML_POLICY)
  res.writeHead(200, {
    'Content-Type': type,
    'Cache-Control': known.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
  })
  if (req.method === 'HEAD' || text !== undefined) {
    res.end(text)
    return
  }
  createReadStream(file)
    .on('error', () => res.destroy())
    .pipe(res)
}
