import assert from 'node:assert/strict'
import { connect } from 'node:net'
import { join } from 'node:path'
import { after, before, test, type TestContext } from 'node:test'
import type { App } from '../src/server/app.ts'
import { agentRoutes } from '../src/server/routes-agent.ts'
import { Board, DEMO, errorOf } from './harness.ts'

const PUBLIC_HOST = 'my-mac.example.ts.net:8443'
const PUBLIC_ORIGIN = `https://${PUBLIC_HOST}`
const LOGIN = 'Tailscale-User-Login: you@example.com'

type Lines = string[]

/** Sends the exact bytes and returns the status code and the raw answer. */
function raw(
  target: { port: number } | { path: string },
  requestLine: string,
  headers: Lines,
  body = '',
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    let text = ''
    const finish = () => {
      socket.destroy()
      resolve({ status: Number(/^HTTP\/1\.1 (\d+)/.exec(text)?.[1] ?? 0), text })
    }
    const lines = [`${requestLine} HTTP/1.1`, ...headers, `Content-Length: ${Buffer.byteLength(body)}`]
    const socket = connect('port' in target ? { ...target, host: '127.0.0.1' } : target, () =>
      socket.write(`${lines.join('\r\n')}\r\n\r\n${body}`),
    )
    socket.on('data', (chunk) => {
      text += chunk.toString('utf8')
      if (text.includes('\r\n\r\n')) finish()
    })
    socket.on('end', finish)
    socket.on('error', reject)
  })
}

let board: Board
let mediaPath: string
const cleanups: (() => Promise<void> | void)[] = []
const suite = { after: (fn: () => Promise<void>) => cleanups.push(fn) } as unknown as TestContext

before(async () => {
  board = await Board.create(suite, { config: { publicUrl: PUBLIC_ORIGIN, allowedLogins: ['You@Example.com'] } })
  mediaPath = (await board.upload('note.txt', 'secret')).url
})

after(async () => {
  for (const cleanup of cleanups) await cleanup()
})

const localHost = () => `Host: 127.0.0.1:${board.port}`
const localOrigin = () => `Origin: http://127.0.0.1:${board.port}`
const onLocal = (requestLine: string, headers: Lines, body?: string) =>
  raw({ port: board.port }, requestLine, headers, body)
const onTailnet = (requestLine: string, headers: Lines, body?: string) =>
  raw({ port: board.tailnetPort }, requestLine, headers, body)

const CHANGE = ['X-Kanban: 1', 'Content-Type: application/json']
const READ = 'POST /api/notifications/read'
const ALL = '{"all":true}'

test('allowed requests pass on both ports', async () => {
  assert.equal((await onLocal('GET /api/state', [localHost()])).status, 200)
  assert.equal((await onLocal('GET /api/state', [`Host: localhost:${board.port}`])).status, 200)
  assert.equal((await onLocal(READ, [localHost(), localOrigin(), ...CHANGE], ALL)).status, 200)
  const tailnet = [`Host: ${PUBLIC_HOST}`, LOGIN]
  assert.equal((await onTailnet('GET /api/state', tailnet)).status, 200)
  assert.equal((await onTailnet(READ, [...tailnet, `Origin: ${PUBLIC_ORIGIN}`, ...CHANGE], ALL)).status, 200)
  const upperCase = [`Host: ${PUBLIC_HOST}`, 'tailscale-user-login:  YOU@example.com ', 'X-Forwarded-For: 192.0.2.1']
  assert.equal((await onTailnet('GET /api/state', upperCase)).status, 200)
})

test('the local port refuses all proxy headers and foreign hosts', async () => {
  for (const header of [
    LOGIN,
    'Tailscale-User-Name: You',
    'tailscale-funnel-request: ?1',
    'X-Forwarded-For: 127.0.0.1',
    'X-Forwarded-Host: localhost',
    'Forwarded: for=127.0.0.1',
  ]) {
    const { status, text } = await onLocal('GET /api/state', [localHost(), header])
    assert.equal(status, 403, header)
    assert.ok(text.includes(`tailscale serve: ${board.tailnetPort}`))
  }
  for (const host of [
    'evil.example',
    `evil.example:${board.port}`,
    '127.0.0.1',
    `localhost:${board.tailnetPort}`,
    `127.0.0.1:${board.port}.evil.example`,
    PUBLIC_HOST,
  ]) {
    assert.equal((await onLocal('GET /api/state', [`Host: ${host}`])).status, 403, host)
    assert.equal((await onLocal('GET /', [`Host: ${host}`])).status, 403, host)
  }
})

test('the tailnet port needs the public host and exactly one allowed login', async () => {
  const host = `Host: ${PUBLIC_HOST}`
  const refused: [string, Lines][] = [
    ['no login', [host]],
    ['empty login', [host, 'Tailscale-User-Login:']],
    ['wrong login', [host, 'Tailscale-User-Login: other@example.com']],
    ['login list', [host, 'Tailscale-User-Login: you@example.com, other@example.com']],
    ['two logins', [host, LOGIN, LOGIN]],
    ['two different logins', [host, 'Tailscale-User-Login: other@example.com', LOGIN]],
    ['funnel', [host, LOGIN, 'Tailscale-Funnel-Request: ?1']],
    ['foreign host', ['Host: evil.example', LOGIN]],
    ['host without port', ['Host: my-mac.example.ts.net', LOGIN]],
    ['local host', [`Host: 127.0.0.1:${board.tailnetPort}`, LOGIN]],
    ['local host of the other port', [`Host: 127.0.0.1:${board.port}`]],
  ]
  for (const [name, headers] of refused) {
    for (const path of ['/', '/api/state', '/api/events', mediaPath]) {
      assert.equal((await onTailnet(`GET ${path}`, headers)).status, 403, `${name} ${path}`)
    }
  }
})

test('another origin or site is refused', async () => {
  const host = localHost()
  const attempts: [string, Lines, number][] = [
    ['GET /api/state', [host, 'Origin: https://evil.example'], 403],
    ['GET /api/state', [host, 'Origin: null'], 403],
    ['GET /api/state', [host, `Origin: http://localhost:${board.port}`], 403],
    ['GET /api/state', [host, 'Sec-Fetch-Site: cross-site'], 403],
    ['GET /api/state', [host, 'Sec-Fetch-Site: same-site'], 403],
    ['GET /api/state', [host, 'Sec-Fetch-Site: cross-site', 'Sec-Fetch-Mode: navigate'], 403],
    ['GET /api/events', [host, 'Sec-Fetch-Site: cross-site', 'Sec-Fetch-Mode: cors'], 403],
    [`GET ${mediaPath}`, [host, 'Sec-Fetch-Site: cross-site', 'Sec-Fetch-Mode: no-cors'], 403],
    [`GET ${mediaPath}`, [host, 'Sec-Fetch-Site: cross-site', 'Sec-Fetch-Mode: navigate'], 403],
    ['GET /', [host, 'Sec-Fetch-Site: cross-site', 'Sec-Fetch-Mode: no-cors'], 403],
    ['GET /t/DEMO-1', [host, 'Sec-Fetch-Site: cross-site', 'Sec-Fetch-Mode: navigate'], 200],
    ['GET /api/state', [host, 'Sec-Fetch-Site: same-origin'], 200],
    ['GET /api/state', [host, 'Sec-Fetch-Site: none', 'Sec-Fetch-Mode: navigate'], 200],
  ]
  for (const [line, headers, expected] of attempts) {
    const { status, text } = await onLocal(line, headers)
    assert.equal(status, expected, `${line} ${headers.join(' ')}`)
    assert.doesNotMatch(text, /access-control/i)
  }
})

test('a change needs the origin, the custom header and JSON', async () => {
  const host = localHost()
  const origin = localOrigin()
  const [custom, json] = CHANGE as [string, string]
  const attempts: [string, Lines, number][] = [
    [READ, [host, custom, json], 403],
    [READ, [host, origin, json], 403],
    [READ, [host, origin, 'X-Kanban: 2', json], 403],
    [READ, [host, 'Origin: https://evil.example', custom, json], 403],
    [READ, [host, origin, custom], 415],
    [READ, [host, origin, custom, 'Content-Type: text/plain'], 415],
    [READ, [host, origin, custom, 'Sec-Fetch-Site: cross-site', json], 403],
    ['DELETE /api/notifications', [host, custom], 403],
    ['DELETE /api/notifications', [host, origin], 403],
    ['POST /api/media', [host, custom], 403],
    ['POST /', [host, 'Sec-Fetch-Mode: navigate', 'Sec-Fetch-Site: cross-site'], 403],
    ['OPTIONS /api/state', [host], 405],
    ['OPTIONS /api/state', [host, 'Origin: https://evil.example', 'Access-Control-Request-Method: POST'], 405],
  ]
  for (const [line, headers, expected] of attempts) {
    const { status, text } = await onLocal(line, headers, ALL)
    assert.equal(status, expected, `${line} ${headers.join(' ')}`)
    assert.doesNotMatch(text, /access-control/i)
  }
})

test('duplicate Host and Origin headers are refused', async () => {
  const host = localHost()
  const origin = localOrigin()
  assert.equal((await onLocal('GET /api/state', [host, host])).status, 400)
  assert.equal((await onLocal('GET /api/state', [host, 'Host: evil.example'])).status, 403)
  assert.equal((await onLocal(READ, [host, origin, origin, ...CHANGE], ALL)).status, 400)
  assert.equal((await onLocal('GET /api/state', [])).status, 400)
})

test('no agent route answers on a web port', async () => {
  // The routes use the board only when a request comes.
  const routes = agentRoutes({} as App)
  assert.ok(routes.length > 15)
  for (const { method, segments } of routes) {
    const line = `${method} ${segments.map((segment) => (segment.startsWith(':') ? 'DEMO-1' : segment)).join('/')}`
    const local = await onLocal(line, [localHost(), localOrigin(), ...CHANGE], '{}')
    assert.equal(local.status, 404, `local ${line}`)
    const headers = [`Host: ${PUBLIC_HOST}`, LOGIN, `Origin: ${PUBLIC_ORIGIN}`, ...CHANGE]
    assert.equal((await onTailnet(line, headers, '{}')).status, 404, `tailnet ${line}`)
  }
})

test('the socket has no web routes and no route for a control of the user', async () => {
  const socket = { path: join(board.home, 'run/agent.sock') }
  for (const line of [
    'POST /api/questions/Q-1/answer',
    'POST /agent/questions/Q-1/answer',
    'PUT /api/projects/project-demo/orchestrator',
    'PUT /agent/projects/project-demo/orchestrator',
    'POST /agent/deliveries/1/retry',
    'POST /agent/deliveries/1/resolve',
    'POST /agent/notifications/read',
    'DELETE /agent/notifications',
    'GET /api/state',
    'GET /',
  ]) {
    assert.equal((await raw(socket, line, ['Host: kanban', 'Content-Type: application/json'], '{}')).status, 404, line)
  }
  assert.equal((await raw(socket, 'DELETE /agent/questions/Q-1', ['Host: kanban'])).status, 405)
})

test('a NUL character in a text is refused on both ways', async () => {
  const { key } = await board.createTicket('No NUL', { status: 'backlog' })
  const cut = 'before\0after'
  const web: [string, string, object][] = [
    ['POST', '/api/tickets', { clientId: crypto.randomUUID(), projectId: DEMO, title: 'x', description: cut }],
    ['PATCH', `/api/tickets/${key}`, { description: cut }],
    ['POST', `/api/tickets/${key}/comments`, { clientId: crypto.randomUUID(), body: cut }],
  ]
  const agent: [string, string, object][] = [
    ['POST', '/agent/tickets', { title: 'x', description: cut }],
    ['POST', `/agent/tickets/${key}/comments`, { body: cut }],
    ['POST', `/agent/tickets/${key}/move`, { status: 'review', comment: cut }],
    ['POST', '/agent/questions', { question: cut }],
    ['POST', '/agent/questions', { question: 'x', options: ['one', cut] }],
  ]
  const responses = [
    ...(await Promise.all(web.map(([method, path, body]) => board.webRaw(method, path, body)))),
    ...(await Promise.all(agent.map(([method, path, body]) => board.agentRaw('agent-1', method, path, body)))),
  ]
  for (const response of responses) {
    assert.equal(response.status, 400)
    assert.match(errorOf(response).message, /^"\w+" must not contain a NUL character$/)
  }
})

test('paths that try to get around the rules', async () => {
  const attempts: [string, number][] = [
    ['GET /../../../etc/passwd.txt', 404],
    ['GET /%2e%2e/%2e%2e/package.json', 404],
    ['GET /assets/../../package.json', 404],
    ['GET /api/../agent/projects', 404],
    ['GET /media/../../config.json', 404],
    ['GET /media/%2e%2e%2f%2e%2e%2fconfig.json', 404],
    ['GET /media/%zz', 400],
  ]
  for (const [line, expected] of attempts) {
    assert.equal((await onLocal(line, [localHost()])).status, expected, line)
  }
})

test('security headers on pages, the API and errors', async () => {
  for (const line of ['GET /', 'GET /api/state', 'GET /api/none']) {
    const { text } = await onLocal(line, [localHost()])
    for (const header of [
      'X-Content-Type-Options: nosniff',
      'Referrer-Policy: no-referrer',
      'Cross-Origin-Resource-Policy: same-origin',
      'Cross-Origin-Opener-Policy: same-origin',
      'X-Frame-Options: DENY',
    ]) {
      assert.ok(text.includes(header), `${line} ${header}`)
    }
  }
  const page = await onLocal('GET /q/Q-1', [localHost()])
  assert.match(page.text, /Content-Security-Policy: default-src 'self'; .*frame-ancestors 'none'/)
})

test('without allowedLogins or publicUrl the tailnet port refuses everything', async (t) => {
  const headers = [`Host: ${PUBLIC_HOST}`, LOGIN]
  const noLogins = await Board.create(t, { config: { publicUrl: PUBLIC_ORIGIN } })
  const first = await raw({ port: noLogins.tailnetPort }, 'GET /', headers)
  assert.equal(first.status, 403)
  assert.match(first.text, /allowedLogins in config.json is empty/)
  const noUrl = await Board.create(t, { config: { allowedLogins: ['you@example.com'] } })
  const second = await raw({ port: noUrl.tailnetPort }, 'GET /', headers)
  assert.equal(second.status, 403)
  assert.match(second.text, /publicUrl in config.json is not set/)
})
