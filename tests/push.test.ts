import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, createPublicKey, verify } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import type { ServerResponse } from 'node:http'
import { createServer } from 'node:https'
import type { AddressInfo, LookupFunction } from 'node:net'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { HUMAN, type Actor, type App } from '../src/server/app.ts'
import { loadConfig } from '../src/server/config.ts'
import { openDatabase } from '../src/server/db.ts'
import { Events } from '../src/server/events.ts'
import type { Call } from '../src/server/http.ts'
import { createLog } from '../src/server/log.ts'
import {
  deleteNotification,
  notifyNotDelivered,
  notifyNotStarted,
  notifyStandingFailed,
  notifyStandingLimit,
  readNotifications,
} from '../src/server/notifications.ts'
import { projectById, refreshProjects } from '../src/server/projects.ts'
import { createVapid, encrypt, newKeyPair, publicKeyOf } from '../src/server/push-crypto.ts'
import { isPushEndpoint } from '../src/server/push-endpoint.ts'
import { createPush, requestPush, type PushRequest } from '../src/server/push.ts'
import { askQuestion } from '../src/server/questions.ts'
import { humanRoutes } from '../src/server/routes-human.ts'
import { newWatchState } from '../src/server/stalls.ts'
import { createStanding } from '../src/server/standing.ts'
import { insertSubProject } from '../src/server/sub-projects.ts'
import { T3Cli } from '../src/server/t3-cli.ts'
import { T3Db } from '../src/server/t3-db.ts'
import { addComment, createTicket, moveTicket, ticketByKey } from '../src/server/tickets.ts'
import { LIMITS, type PushState } from '../src/shared/types.ts'
import { deviceLabel, isIos } from '../web/device.ts'
import { Board, createFakeT3, DEMO, send, temporaryFolder, waitFor } from './harness.ts'
import { Device } from './push-device.ts'

const AGENT: Actor = { type: 'agent', threadId: 'agent-1' }
const LOCAL = 'http://127.0.0.1:4999'
const PUBLIC = 'https://my-mac.example.ts.net:8443'

interface Received {
  url: string
  headers: Record<string, string | string[] | undefined>
  body: Buffer
}

/** A push service on this Mac. The request function is the real one, with another address and certificate. */
async function pushService(t: TestContext, folder: string) {
  const [key, cert] = [join(folder, 'tls-key.pem'), join(folder, 'tls-cert.pem')]
  const names = 'subjectAltName=DNS:web.push.apple.com,DNS:fcm.googleapis.com'
  const options = ['-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=test', '-addext', names]
  execFileSync('/usr/bin/openssl', ['req', ...options, '-keyout', key, '-out', cert], { stdio: 'ignore' })
  const received: Received[] = []
  const service = {
    received,
    answer: (response: ServerResponse): unknown => response.writeHead(201).end(),
    timeoutMs: 5000,
    request: undefined as unknown as PushRequest,
  }
  const server = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk)
    received.push({ url: `https://${req.headers.host}${req.url}`, headers: req.headers, body: Buffer.concat(chunks) })
    service.answer(res)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const { port } = server.address() as AddressInfo
  const lookup: LookupFunction = (_host, { all }, done) =>
    all ? done(null, [{ address: '127.0.0.1', family: 4 }]) : done(null, '127.0.0.1', 4)
  service.request = (endpoint, headers, body) =>
    requestPush(endpoint, headers, body, { port, lookup, ca: readFileSync(cert) }, service.timeoutMs)
  return service
}

async function createApp(t: TestContext, home = temporaryFolder(t)): Promise<App> {
  mkdirSync(join(home, 'work'), { recursive: true })
  const { t3, command } = createFakeT3(join(home, 'fake-t3'), [{ id: DEMO, title: 'Demo', root: join(home, 'work') }])
  writeFileSync(join(home, 'config.json'), JSON.stringify({
    t3Command: command,
    t3Database: t3.t3Database,
    t3Caches: join(home, 'caches'),
    t3DesktopStorage: join(home, 't3-desktop'),
    macPreferences: join(home, 'mac.plist'),
  }))
  const { config } = loadConfig(home)
  const log = createLog(home)
  const app: App = {
    home,
    command: 'kanban',
    config,
    db: await openDatabase(home),
    log,
    t3: new T3Cli(config, join(home, 'run')),
    t3db: new T3Db(config.t3Database, log),
    connection: { isOnline: async () => true },
    agentWatch: newWatchState(),
  }
  refreshProjects(app)
  return app
}

async function setUp(t: TestContext) {
  const app = await createApp(t)
  const service = await pushService(t, app.home)
  return { app, service, push: createPush(app, service.request, async () => false) }
}

function ask(app: App, question = 'Which colour?'): string {
  const empty = { context: 'SECRET-CONTEXT', recommended: null, ticketKey: null, blocking: false, mediaIds: [] }
  return askQuestion(app, AGENT, projectById(app, DEMO), { question, options: ['Red', 'Blue'], ...empty }).key
}

function ticket(app: App, title: string, actor: Actor = AGENT): string {
  const empty = { description: '', status: 'backlog' as const, tags: [], mediaIds: [], claim: false }
  return createTicket(app, actor, { clientId: null, projectId: DEMO, title, ...empty }).key
}

interface Job {
  state: string
  attempts: number
  next_try_at: string | null
}

const jobs = (app: App) =>
  app.db.all<Job>('SELECT state, attempts, next_try_at FROM push_jobs ORDER BY id').map((job) => ({ ...job }))
const hashOf = (endpoint: string) => createHash('sha256').update(endpoint).digest('hex')
const errorsOf = (app: App) => app.db.all<{ last_error: string | null }>('SELECT last_error FROM push_subscriptions')
const makeDue = (app: App) => app.db.run("UPDATE push_jobs SET next_try_at = '2000' WHERE state = 'pending'")

/** Waits until each job had this number of tries. */
const tried = (app: App, attempts: number) =>
  waitFor(`${attempts} tries`, () => jobs(app).every((job) => job.attempts === attempts), 10_000)

test('the example of RFC 8291 gives the same bytes', () => {
  const receiver = {
    p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
    auth: 'BTBZMqHH6r4Tts7J_aSIgg',
  }
  const sender = 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw'
  const salt = Buffer.from('DGv6ra1nlYgDCS1FRnbzlw', 'base64url')
  assert.equal(
    encrypt('When I grow up, I want to be a watermelon', receiver, sender, salt).toString('base64url'),
    'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6Tlz' +
      'AC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
  )
  assert.notDeepEqual(encrypt('same', receiver), encrypt('same', receiver))
  assert.throws(() => encrypt('é'.repeat(1751), receiver), /3502 bytes/)
})

test('the token has a valid signature and the claims of the push service', () => {
  const keys = newKeyPair()
  const point = Buffer.from(keys.publicKey, 'base64url')
  assert.equal(publicKeyOf(keys.privateKey), keys.publicKey)
  assert.equal(point.length, 65)
  const vapid = createVapid(keys)
  const start = Date.UTC(2030, 0, 1)
  const header = vapid('https://web.push.apple.com', start)
  const [, head, claims, signature, key] = /^vapid t=([\w-]+)\.([\w-]+)\.([\w-]+), k=([\w-]+)$/.exec(header)!
  const parse = (part: string) => JSON.parse(Buffer.from(part, 'base64url').toString())
  assert.deepEqual(parse(head!), { typ: 'JWT', alg: 'ES256' })
  assert.deepEqual(parse(claims!), {
    aud: 'https://web.push.apple.com',
    exp: start / 1000 + 12 * 3600,
    sub: 'https://github.com/gretzke/t3-kanban',
  })
  assert.equal(key, keys.publicKey)
  const [x, y] = [point.subarray(1, 33).toString('base64url'), point.subarray(33).toString('base64url')]
  const publicKey = createPublicKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', x, y } })
  const isValid = (text: string) =>
    verify('sha256', Buffer.from(text), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature!, 'base64url'))
  assert.equal(isValid(`${head}.${claims}`), true)
  assert.equal(isValid(`${head}.${claims}x`), false)

  assert.equal(vapid('https://web.push.apple.com', start + 11 * 3_600_000), header)
  assert.notEqual(vapid('https://web.push.apple.com', start + 11 * 3_600_000 + 1000), header)
  assert.notEqual(vapid('https://fcm.googleapis.com', start), header)
})

const GOOD_ENDPOINTS = [
  'https://fcm.googleapis.com/fcm/send/abc:def',
  'https://FCM.googleapis.com/fcm/send/abc',
  'https://updates.push.services.mozilla.com/wpush/v2/abc',
  'https://web.push.apple.com/abc',
  'https://api.sandbox.push.apple.com/abc',
  'https://db5p.notify.windows.com/w/?token=abc',
]

const BAD_ENDPOINTS = [
  '',
  'not a url',
  'http://fcm.googleapis.com/fcm/send/abc',
  'https://fcm.googleapis.com:8443/fcm/send/abc',
  'https://user@fcm.googleapis.com/fcm/send/abc',
  'https://user:word@fcm.googleapis.com/fcm/send/abc',
  'https://fcm.googleapis.com.evil.example/abc',
  'https://fcm.googleapis.com./abc',
  'https://fcm.googleapis.com@evil.example/abc',
  'https://evil.example/fcm.googleapis.com',
  'https://evil.example\\.push.apple.com/abc',
  'https://x.fcm.googleapis.com/abc',
  'https://evilpush.apple.com/abc',
  'https://push.apple.com/abc',
  'https://.push.apple.com/abc',
  'https://notify.windows.com/abc',
  'https://evilnotify.windows.com/abc',
  'https://127.0.0.1/abc',
  'https://[::1]/abc',
  'https://169.254.169.254/abc',
  'https://localhost/abc',
  'https://web.push.apple.com/abc#part',
  'https://web.push.apple.com/abc#',
  'https://web.push.apple.com/a\nbc',
  ' https://web.push.apple.com/abc',
  `https://web.push.apple.com/${'a'.repeat(1000)}`,
]

test('only addresses of the known push services are accepted', async (t) => {
  for (const endpoint of GOOD_ENDPOINTS) assert.equal(isPushEndpoint(endpoint), true, endpoint)
  for (const endpoint of BAD_ENDPOINTS) assert.equal(isPushEndpoint(endpoint), false, endpoint)

  const board = await Board.create(t)
  const good = new Device('https://web.push.apple.com/abc').body()
  const offCurve = Buffer.alloc(65, 1)
  offCurve[0] = 4
  const compressed = Buffer.from(good.keys.p256dh, 'base64url')
  compressed[0] = 2
  const attempts: object[] = [
    ...BAD_ENDPOINTS.map((endpoint) => ({ ...good, endpoint })),
    { ...good, endpoint: 7 },
    { ...good, keys: null },
    { ...good, keys: { auth: good.keys.auth } },
    { ...good, keys: { ...good.keys, p256dh: offCurve.toString('base64url') } },
    { ...good, keys: { ...good.keys, p256dh: compressed.toString('base64url') } },
    { ...good, keys: { ...good.keys, p256dh: good.keys.p256dh.slice(0, -4) } },
    { ...good, keys: { ...good.keys, p256dh: `${good.keys.p256dh.slice(0, -1)}!` } },
    { ...good, keys: { ...good.keys, auth: good.keys.auth.slice(4) } },
    { ...good, keys: { ...good.keys, auth: '' } },
    { ...good, label: '' },
    { ...good, label: 'a'.repeat(61) },
    { ...good, label: 'two\nlines' },
  ]
  for (const body of attempts) {
    const { status } = await board.webRaw('POST', '/api/push/subscriptions', body)
    assert.equal(status, 400, JSON.stringify(body))
  }
  assert.equal(board.row<{ count: number }>('SELECT COUNT(*) AS count FROM push_subscriptions').count, 0)
})

test('the worker checks the address again before a request', async (t) => {
  const { app, service, push } = await setUp(t)
  push.subscribe(HUMAN, LOCAL, new Device('https://web.push.apple.com/abc').body())
  app.db.run("UPDATE push_subscriptions SET endpoint = 'https://localhost/abc'")
  ask(app)
  push.pump()
  await tried(app, 1)
  assert.equal(jobs(app)[0]!.state, 'failed')
  assert.equal(errorsOf(app)[0]!.last_error, 'This push service is not allowed')
  assert.equal(service.received.length, 0)
})

test('each notification goes to each device, with the address of its own origin', async (t) => {
  const { app, service, push } = await setUp(t)
  const phone = new Device('https://web.push.apple.com/phone')
  const mac = new Device('https://fcm.googleapis.com/fcm/send/mac')
  push.subscribe(HUMAN, PUBLIC, phone.body())
  push.subscribe(HUMAN, LOCAL, mac.body('Mac Chrome'))

  const key = ticket(app, `Dark mode ${'x'.repeat(100)}`)
  addComment(app, AGENT, key, { clientId: null, body: 'A comment', mediaIds: [] })
  moveTicket(app, HUMAN, key, { status: 'in_progress' })
  assert.equal(jobs(app).length, 0)

  const long = '👩‍🌾'.repeat(200)
  const question = ask(app, long)
  moveTicket(app, AGENT, key, { status: 'review' })
  notifyNotStarted(app, { ...ticketByKey(app, key), due_at: '2030-01-01T00:00:00.000Z' })
  const about = { messageId: 1, retries: 0, projectId: DEMO, error: 'SECRET-ERROR' }
  notifyNotDelivered(app, { ...about, ticketId: ticketByKey(app, key).id, title: 'x' })
  notifyNotDelivered(app, { ...about, messageId: 2, questionNumber: 1, title: 'x' })
  notifyNotDelivered(app, { ...about, messageId: 2, questionNumber: 1, title: 'x' })
  assert.equal(jobs(app).length, 10)
  push.pump()
  await tried(app, 1)
  assert.ok(jobs(app).every((job) => job.state === 'sent' && job.next_try_at === null))

  const cutTitle = `Dark mode ${'x'.repeat(69)}…`
  const cutQuestion = `${[...long].slice(0, 119).join('')}…`
  assert.equal([...cutTitle].length, 80)
  const texts: [string, string, string][] = [
    [`${question} Demo`, cutQuestion, `/q/${question}`],
    [`${key} ready for review`, cutTitle, `/t/${key}`],
    [`${key} not started`, cutTitle, `/t/${key}`],
    [`${key} not delivered`, cutTitle, `/t/${key}`],
    [`${question} not delivered`, cutQuestion, `/q/${question}`],
  ]
  for (const [device, origin] of [[phone, PUBLIC], [mac, LOCAL]] as const) {
    const messages = service.received.filter(({ url }) => url.endsWith(new URL(device.endpoint).pathname))
    const payloads = messages
      .map(({ body }) => device.read(body))
      .sort((a, b) => a.notification.tag.localeCompare(b.notification.tag))
    assert.deepEqual(
      payloads,
      texts.map(([title, body, path], index) => ({
        web_push: 8030,
        mutable: true,
        notification: {
          title,
          body,
          navigate: origin + path,
          tag: `n${index + 1}`,
          mutable: true,
          data: { unread: [5, 4, 3, 2, 1], from: 0, to: 5 },
        },
        app_badge: '5',
      })),
    )
    const { headers } = messages[0]!
    assert.equal(headers.ttl, '86400')
    assert.equal(headers.urgency, 'high')
    assert.equal(headers['content-encoding'], 'aes128gcm')
    const claims = /^vapid t=[\w-]+\.([\w-]+)\./.exec(headers.authorization as string)![1]!
    assert.equal(JSON.parse(Buffer.from(claims, 'base64url').toString()).aud, new URL(device.endpoint).origin)
  }
  assert.ok(push.state().subscriptions.every((device) => device.lastSuccessAt !== null))
})

test('a push lists only unread notifications and covers the newest hidden one', async (t) => {
  const { app, service, push } = await setUp(t)
  const phone = new Device('https://web.push.apple.com/phone')
  ask(app)
  ask(app)
  readNotifications(app, HUMAN, [1])
  push.subscribe(HUMAN, LOCAL, phone.body())
  ask(app)
  ask(app)
  deleteNotification(app, HUMAN, 4)
  push.pump()
  await waitFor('send', () => jobs(app)[0].state === 'sent')
  assert.equal(service.received.length, 1)
  const { notification } = phone.read(service.received[0].body)
  assert.deepEqual(notification.data, { unread: [3, 2], from: 0, to: 4 })
})

test('a retry has the unread ids at the time of the retry, even after 100 newer notifications', async (t) => {
  for (const newer of [1, 101]) {
    const { app, service, push } = await setUp(t)
    const phone = new Device('https://web.push.apple.com/phone')
    ask(app)
    push.subscribe(HUMAN, LOCAL, phone.body())
    ask(app)
    service.answer = (response) => response.writeHead(500).end()
    push.pump()
    await tried(app, 1)
    assert.deepEqual(phone.read(service.received[0].body).notification.data, { unread: [2, 1], from: 0, to: 2 })

    readNotifications(app, HUMAN, [1])
    makeDue(app)
    for (let i = 0; i < newer; i++) ask(app)
    app.db.run("UPDATE push_jobs SET next_try_at = '9999' WHERE attempts = 0")
    service.answer = (response) => response.writeHead(201).end()
    push.pump()
    await waitFor('retry', () => jobs(app)[0].state === 'sent')
    const { notification } = phone.read(service.received[1].body)
    assert.equal(notification.tag, 'n2')
    const to = 2 + newer
    const unread = Array.from({ length: Math.min(newer + 1, 100) }, (_, i) => to - i)
    assert.deepEqual(notification.data, { unread, from: newer === 1 ? 0 : 4, to })
  }
})

test('a push with long texts and seven-digit ids fits and has at most 100 unread ids', async (t) => {
  const { app, service, push } = await setUp(t)
  const phone = new Device('https://web.push.apple.com/phone')
  const project = '🌳'.repeat(20)
  const name = '🌱'.repeat(LIMITS.subProjectName / 2)
  app.db.run('UPDATE projects SET title = ? WHERE id = ?', project, DEMO)
  const input = { name, responsibility: 'Web', folders: [] }
  const part = app.db.tx(() => insertSubProject(app, projectById(app, DEMO), input))
  app.db.run(
    "INSERT INTO threads (thread_id, seen_at, chat_of, chat_sub_project_id) VALUES (?, '', ?, ?)",
    AGENT.threadId, DEMO, part.subProjectId,
  )
  app.db.run("INSERT INTO sqlite_sequence (name, seq) VALUES ('notifications', 1000000)")
  for (let i = 0; i < 98; i++) ask(app)
  push.subscribe(HUMAN, LOCAL, phone.body())
  for (const count of [99, 100, 101, 102]) {
    const question = '\u0001'.repeat(count === 102 ? 120 : LIMITS.question)
    const key = ask(app, question)
    push.pump()
    await tried(app, 1)
    assert.equal(jobs(app).at(-1)!.state, 'sent')
    const { body } = service.received.at(-1)!
    assert.ok(body.length < 4096)
    const { notification } = phone.read(body)
    assert.equal(notification.title, `${key} ${project} / ${name}`)
    assert.equal(notification.body, question.length === 120 ? question : '\u0001'.repeat(119) + '…')
    const to = 1_000_000 + count
    const unread = Array.from({ length: Math.min(count, 100) }, (_, i) => to - i)
    assert.deepEqual(notification.data, { unread, from: count < 100 ? 0 : to - 99, to })
  }
})

test('the push of a standing task', async (t) => {
  const { app, service, push } = await setUp(t)
  const phone = new Device('https://web.push.apple.com/phone')
  push.subscribe(HUMAN, PUBLIC, phone.body())
  const name = 'x'.repeat(100)
  createStanding(app, AGENT, DEMO, { name, instructions: 'SECRET', check: { kind: 'script', script: 'SECRET' } })
  notifyStandingFailed(app, { id: 1, project_id: DEMO, name }, 7, 3, 'Paused')
  notifyStandingLimit(app, { id: 1, project_id: DEMO, name }, 20, '2030-01-04')
  notifyStandingLimit(app, { id: 1, project_id: DEMO, name }, 20, '2030-01-04')
  push.pump()
  await tried(app, 1)
  const pushes = service.received.map(({ body }) => phone.read(body).notification)
  assert.deepEqual(
    pushes.map(({ title, body, navigate }) => [title, body, navigate]).sort(([, a], [, b]) => a.localeCompare(b)),
    ['20 starts today, the limit of the task', 'Paused after 3 failed runs', 'Ready to start'].map((body) => [
      `S-1 ${'x'.repeat(75)}…`,
      body,
      `${PUBLIC}/s/S-1`,
    ]),
  )
})

test('an expired subscription is deleted, and a read or deleted notification is not sent', async (t) => {
  const { app, service, push } = await setUp(t)
  push.subscribe(HUMAN, LOCAL, new Device('https://web.push.apple.com/abc').body())
  ask(app)
  readNotifications(app, HUMAN, 'all')
  ask(app)
  app.db.run('UPDATE notifications SET deleted_at = created_at WHERE id = 2')
  push.pump()
  assert.deepEqual(jobs(app).map(({ state }) => state), ['skipped', 'skipped'])
  assert.equal(service.received.length, 0)

  service.answer = (response) => response.writeHead(410).end('{"reason":"Unregistered"}')
  ask(app)
  push.pump()
  await waitFor('delete', () => push.state().subscriptions.length === 0)
  assert.equal(jobs(app).length, 0)
  assert.equal(service.received.length, 1)
})

test('a temporary error is tried again, and then the job fails', async (t) => {
  const { app, service, push } = await setUp(t)
  push.subscribe(HUMAN, LOCAL, new Device('https://web.push.apple.com/abc').body())
  const waitOf = () => Date.parse(jobs(app)[0]!.next_try_at!) - Date.now()
  const isNear = (ms: number) => assert.ok(Math.abs(waitOf() - ms) < 5000, `${waitOf()} instead of ${ms}`)

  ask(app)
  service.answer = (response) => response.writeHead(429, { 'Retry-After': '120' }).end('{"reason":"TooManyRequests"}')
  push.pump()
  await tried(app, 1)
  isNear(120_000)
  assert.equal(errorsOf(app)[0]!.last_error, '429 TooManyRequests')
  push.pump()
  assert.equal(service.received.length, 1)

  service.answer = (response) => response.writeHead(500).end('SECRET <b>text</b>')
  for (const [attempts, wait] of [[2, 60_000], [3, 300_000], [4, 1_800_000]] as const) {
    makeDue(app)
    push.pump()
    await tried(app, attempts)
    isNear(wait)
  }
  service.answer = (response) => response.writeHead(503, { 'Retry-After': '99999' }).end()
  makeDue(app)
  push.pump()
  await tried(app, 5)
  assert.deepEqual(jobs(app), [{ state: 'failed', attempts: 5, next_try_at: null }])
  assert.equal(errorsOf(app)[0]!.last_error, '503')

  ask(app)
  push.pump()
  await waitFor('second job', () => jobs(app)[1]!.attempts === 1)
  assert.ok(Date.parse(jobs(app)[1]!.next_try_at!) - Date.now() <= 3_600_000)

  service.answer = (response) => response.writeHead(201).end()
  makeDue(app)
  push.pump()
  await waitFor('success', () => jobs(app)[1]!.state === 'sent')
  assert.equal(errorsOf(app)[0]!.last_error, null)
})

test('a short Retry-After does not shorten the normal wait', async (t) => {
  const { app, service, push } = await setUp(t)
  push.subscribe(HUMAN, LOCAL, new Device('https://web.push.apple.com/abc').body())
  const values = ['0', '5', new Date(Date.now() - 60_000).toUTCString(), 'soon']
  for (const [index, value] of values.entries()) {
    service.answer = (response) => response.writeHead(429, { 'Retry-After': value }).end()
    ask(app)
    push.pump()
    await waitFor(value, () => jobs(app)[index]!.attempts === 1)
    const wait = Date.parse(jobs(app)[index]!.next_try_at!) - Date.now()
    assert.ok(wait > 5000 && wait <= 10_000, `${value}: ${wait}`)
  }
  assert.equal(service.received.length, values.length)
})

test('an old notification is not sent, and an old job is removed in each state', async (t) => {
  const { app, service, push } = await setUp(t)
  push.subscribe(HUMAN, LOCAL, new Device('https://web.push.apple.com/abc').body())
  const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString()
  for (let index = 0; index < 4; index++) ask(app)
  app.db.run('UPDATE notifications SET created_at = ? WHERE id = 1', hoursAgo(25))
  app.db.run('UPDATE notifications SET created_at = ? WHERE id = 2', hoursAgo(23))
  app.db.run('UPDATE push_jobs SET created_at = ? WHERE id IN (3, 4)', hoursAgo(7 * 24 + 1))
  app.db.run("UPDATE push_jobs SET state = 'failed' WHERE id = 4")
  push.tick()
  await waitFor('send', () => jobs(app).every((job) => job.state !== 'pending'))
  assert.deepEqual(jobs(app).map(({ state }) => state), ['skipped', 'sent'])
  assert.equal(service.received.length, 1)
})

test('an error before the send ends the job', async (t) => {
  const { app, service, push } = await setUp(t)
  push.subscribe(HUMAN, LOCAL, new Device('https://web.push.apple.com/abc').body())
  ask(app)
  const get = app.db.get.bind(app.db)
  t.mock.method(app.db, 'get', (query: string, ...values: []) => {
    if (query.includes('FROM notifications n')) throw new Error('No text')
    return get(query, ...values)
  })
  push.pump()
  await tried(app, 1)
  assert.equal(jobs(app)[0]!.state, 'failed')
  assert.equal(errorsOf(app)[0]!.last_error, 'Internal error')
  assert.equal(service.received.length, 0)
})

test('other answers of a push service', async (t) => {
  const { app, service, push } = await setUp(t)
  push.subscribe(HUMAN, LOCAL, new Device('https://web.push.apple.com/abc').body())
  const answers: [(response: ServerResponse) => unknown, string, string | null][] = [
    [(response) => response.writeHead(307, { Location: 'https://fcm.googleapis.com/other' }).end(), 'failed', '307'],
    [(response) => response.writeHead(403).end('{"reason":"BadJwtToken"}'), 'failed', '403 BadJwtToken'],
    [(response) => response.writeHead(400).end('{"reason":"<b>x</b>"}'), 'failed', '400'],
    // Longer than 2 KB and without an end.
    [(response) => response.writeHead(400).write(`{"reason":"Long"}${' '.repeat(5000)}`), 'failed', '400 Long'],
    [(response) => response.writeHead(201).write('no end'), 'sent', null],
    [() => {}, 'pending', 'No answer from the push service'],
    [(response) => response.destroy(), 'pending', 'No answer from the push service'],
  ]
  service.timeoutMs = 700
  for (const [index, [answer, state, error]] of answers.entries()) {
    service.answer = answer
    ask(app)
    push.pump()
    await waitFor(`answer ${index}`, () => jobs(app)[index]!.attempts === 1, 10_000)
    assert.equal(jobs(app)[index]!.state, state, `answer ${index}`)
    assert.equal(errorsOf(app)[0]!.last_error, error, `answer ${index}`)
  }
  assert.equal(service.received.length, answers.length)
})

test('a certificate of another host is refused', async (t) => {
  const { app, service, push } = await setUp(t)
  push.subscribe(HUMAN, LOCAL, new Device('https://updates.push.services.mozilla.com/abc').body())
  ask(app)
  push.pump()
  await tried(app, 1)
  assert.equal(jobs(app)[0]!.state, 'pending')
  assert.equal(service.received.length, 0)
})

test('two starts during a slow request send once, and at most 4 requests run at once', async (t) => {
  const { app, service, push } = await setUp(t)
  push.subscribe(HUMAN, LOCAL, new Device('https://web.push.apple.com/abc').body())
  const waiting: ServerResponse[] = []
  service.answer = (response) => waiting.push(response)
  for (let index = 0; index < 6; index++) ask(app)
  push.pump()
  push.pump()
  await waitFor('4 requests', () => waiting.length === 4)
  push.pump()
  await sleep(200)
  assert.equal(waiting.length, 4)
  service.answer = (response) => response.writeHead(201).end()
  waiting.forEach((response) => response.writeHead(201).end())
  await tried(app, 1)
  assert.equal(service.received.length, 6)
})

test('a new worker sends what the old one did not send, and removes old jobs', async (t) => {
  const { app, service, push } = await setUp(t)
  push.subscribe(HUMAN, LOCAL, new Device('https://web.push.apple.com/abc').body())
  ask(app)
  app.db.close()

  const next = { ...app, db: await openDatabase(app.home) }
  const nextPush = createPush(next, service.request, async () => false)
  nextPush.tick()
  await tried(next, 1)
  assert.equal(jobs(next)[0]!.state, 'sent')
  assert.equal(service.received.length, 1)

  next.db.run("UPDATE push_jobs SET created_at = '2000'")
  ask(next)
  nextPush.tick()
  await tried(next, 1)
  assert.equal(jobs(next).length, 1)
})

test('a request for a deleted device does not change the device that has its id now', async (t) => {
  const { app, service, push } = await setUp(t)
  push.subscribe(HUMAN, LOCAL, new Device('https://web.push.apple.com/old').body())
  let slow: ServerResponse | undefined
  service.answer = (response) => (slow = response)
  ask(app)
  push.pump()
  await waitFor('request', () => slow)
  push.unsubscribe(HUMAN, hashOf('https://web.push.apple.com/old'))
  push.subscribe(HUMAN, LOCAL, new Device('https://web.push.apple.com/new').body())
  assert.equal(app.db.get<{ id: number }>('SELECT id FROM push_subscriptions')!.id, 1)
  assert.throws(() => push.unsubscribe(HUMAN, hashOf('https://web.push.apple.com/old')), { code: 'not_found' })
  service.answer = (response) => response.writeHead(201).end()
  ask(app)
  push.pump()
  slow!.writeHead(410).end()
  await waitFor('new job', () => jobs(app)[0]?.state === 'sent')
  assert.equal(push.state().subscriptions.length, 1)
  assert.equal(service.received.at(-1)!.url.endsWith('/new'), true)
})

test('a failed push shows its error on the device and in the log', async (t) => {
  const { app, service, push } = await setUp(t)
  push.subscribe(HUMAN, PUBLIC, new Device('https://web.push.apple.com/good').body())
  push.subscribe(HUMAN, LOCAL, new Device('https://web.push.apple.com/bad').body('Mac Safari'))
  service.answer = (response) =>
    response.req.url === '/bad' ? response.writeHead(403).end('{"reason":"BadJwtToken"}') : response.writeHead(201).end()
  ask(app)
  push.pump()
  await tried(app, 1)
  const route = humanRoutes(app, new Events(), push).find(
    ({ method, segments }) => method === 'GET' && segments.join('/') === '/api/push',
  )!
  const { body } = (await route.handle({} as Call)) as { body: PushState }
  assert.deepEqual(
    body.subscriptions.map(({ label, lastError, lastSuccessAt }) => [label, lastError, lastSuccessAt !== null]),
    [['iPhone', null, true], ['Mac Safari', '403 BadJwtToken', false]],
  )
  const log = readFileSync(join(app.home, 'logs/server.log'), 'utf8')
  assert.match(log, / warn push\.failed subscription=2 error="403 BadJwtToken"\n/)
})

test('the connection check sends an empty request and takes any answer', async (t) => {
  const app = await createApp(t)
  const requests: Parameters<PushRequest>[] = []
  const send: PushRequest = async (...args) => {
    requests.push(args)
    if (requests.length > 1) throw new Error('Offline')
    return { status: 404, reason: null, retryAfter: null }
  }
  const push = createPush(app, send, async () => false)
  const address = 'https://fcm.googleapis.com/'
  assert.ok(isPushEndpoint(address))
  assert.equal(await push.isReachable(), true)
  assert.deepEqual(requests, [[address, {}, Buffer.alloc(0)]])
  assert.equal(await push.isReachable(), false)
  assert.equal(requests.length, 2)
  assert.deepEqual(jobs(app), [])
  assert.deepEqual(push.state().subscriptions, [])
})

test('the list of devices', async (t) => {
  const { app, push } = await setUp(t)
  const first = new Device('https://web.push.apple.com/0')
  push.subscribe(HUMAN, LOCAL, first.body())
  for (let index = 1; index < 20; index++) {
    push.subscribe(HUMAN, LOCAL, new Device(`https://web.push.apple.com/${index}`).body())
  }
  assert.throws(() => push.subscribe(HUMAN, LOCAL, new Device('https://web.push.apple.com/20').body()), {
    code: 'conflict',
  })
  push.subscribe(HUMAN, PUBLIC, first.body('iPad'))
  const { subscriptions } = push.state()
  assert.equal(subscriptions.length, 20)
  assert.equal(subscriptions[0]!.label, 'iPad')
  assert.equal(subscriptions[0]!.endpointHash, hashOf(first.endpoint))
  assert.equal(app.db.get<{ origin: string }>('SELECT origin FROM push_subscriptions WHERE id = 1')!.origin, PUBLIC)
  const [one, two] = subscriptions.map((device) => device.endpointHash)
  push.unsubscribe(HUMAN, one!)
  assert.throws(() => push.unsubscribe(HUMAN, one!), { code: 'not_found' })
  assert.throws(() => push.unsubscribe(AGENT, two!), { code: 'forbidden' })
})

test('a new key removes the subscriptions, and a broken key turns push off', async (t) => {
  const { app, service, push } = await setUp(t)
  const file = join(app.home, 'push-key.json')
  const device = new Device('https://web.push.apple.com/abc')
  push.subscribe(HUMAN, LOCAL, device.body())
  const { publicKey } = push.state()
  assert.equal(createPush(app, service.request, async () => false).state().publicKey, publicKey)

  const other = JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), publicKey: newKeyPair().publicKey })
  for (const content of ['', 'SECRET{', 'null', '{}', other]) {
    writeFileSync(file, content)
    const off = createPush(app, service.request, async () => false)
    assert.deepEqual({ ...off.state(), subscriptions: [] }, { available: false, publicKey: null, subscriptions: [] })
    assert.equal(off.state().subscriptions.length, 1)
    ask(app)
    off.tick()
    assert.throws(() => off.subscribe(HUMAN, LOCAL, device.body()), { code: 'unavailable' })
    assert.equal(readFileSync(file, 'utf8'), content)
  }
  assert.equal(service.received.length, 0)
  const log = readFileSync(join(app.home, 'logs/server.log'), 'utf8')
  assert.ok(log.includes(`push.key file=${JSON.stringify(file)}`))
  assert.doesNotMatch(log, /SECRET/)

  renameSync(file, join(app.home, 'old-key.json'))
  const renewed = createPush(app, service.request, async () => false).state()
  assert.notEqual(renewed.publicKey, publicKey)
  assert.deepEqual(renewed.subscriptions, [])
})

test('the routes, the key file and the service worker of a real server', async (t) => {
  const board = await Board.create(t, { config: { publicUrl: PUBLIC, allowedLogins: ['you@example.com'] } })
  const file = join(board.home, 'push-key.json')
  assert.equal(statSync(file).mode & 0o777, 0o600)
  const { publicKey, privateKey } = JSON.parse(readFileSync(file, 'utf8'))
  const tailnet = (method: string, path: string, body?: object) =>
    send(
      {
        host: '127.0.0.1',
        port: board.tailnetPort,
        method,
        path,
        headers: {
          Host: new URL(PUBLIC).host,
          Origin: PUBLIC,
          'Tailscale-User-Login': 'you@example.com',
          'X-Kanban': '1',
          'Content-Type': 'application/json',
        },
      },
      JSON.stringify(body ?? {}),
    )

  const check = (headers: Record<string, string>) => board.webRaw('POST', '/api/push/check', {}, headers)
  assert.equal((await check({ Origin: '' })).status, 403)
  assert.equal((await check({ 'X-Kanban': '' })).status, 403)
  assert.equal((await check({ 'Content-Type': 'text/plain' })).status, 415)

  // No notification in this test, because this server would use the real push services.
  const phone = new Device('https://web.push.apple.com/phone').body()
  const mac = new Device('https://web.push.apple.com/mac').body('Mac Safari')
  assert.equal((await tailnet('POST', '/api/push/subscriptions', phone)).status, 201)
  assert.equal((await board.webRaw('POST', '/api/push/subscriptions', mac)).status, 201)
  const origins = "SELECT group_concat(origin, ' ') AS origins FROM (SELECT origin FROM push_subscriptions ORDER BY id)"
  assert.equal(board.row<{ origins: string }>(origins).origins, `${PUBLIC} http://127.0.0.1:${board.port}`)

  await board.kill()
  await board.start()
  const state = await board.web<PushState>('GET', '/api/push')
  assert.equal(state.publicKey, publicKey)
  assert.deepEqual(state.subscriptions.map(({ label }) => label), ['iPhone', 'Mac Safari'])
  assert.ok(state.subscriptions.every((device) => !('id' in device)))
  const path = (endpoint: string) => `/api/push/subscriptions/${hashOf(endpoint)}`
  for (const wrong of ['1', hashOf(mac.endpoint).toUpperCase(), `${hashOf(mac.endpoint)}0`, hashOf('other')]) {
    assert.equal((await board.webRaw('DELETE', `/api/push/subscriptions/${wrong}`)).status, 404)
  }
  assert.equal((await board.webRaw('DELETE', path(phone.endpoint))).status, 204)
  assert.equal((await board.webRaw('DELETE', path(phone.endpoint))).status, 404)
  assert.equal((await board.web<PushState>('GET', '/api/push')).subscriptions.length, 1)

  const answers = [await board.webRaw('GET', '/api/push'), await board.webRaw('GET', '/api/state')]
  for (const { body } of answers) {
    for (const secret of [privateKey, mac.endpoint, mac.keys.auth]) assert.ok(!body.includes(secret))
  }
  const log = readFileSync(join(board.home, 'logs/server.log'), 'utf8')
  for (const secret of [privateKey, mac.endpoint, phone.endpoint]) assert.ok(!log.includes(secret))

  for (const [method, path] of [
    ['GET', '/push'],
    ['POST', '/push/check'],
    ['POST', '/push/subscriptions'],
    ['DELETE', `/push/subscriptions/${hashOf(mac.endpoint)}`],
  ] as const) {
    for (const prefix of ['/api', '/agent']) {
      assert.equal((await board.agentRaw('agent-1', method, prefix + path, mac)).status, 404, prefix + path)
    }
  }

  const headers = { 'Sec-Fetch-Site': 'same-origin', 'Sec-Fetch-Dest': 'serviceworker', 'Sec-Fetch-Mode': 'same-origin' }
  for (const worker of [await board.webRaw('GET', '/sw.js', undefined, headers), await tailnet('GET', '/sw.js')]) {
    assert.equal(worker.status, 200)
    assert.match(worker.headers['content-type']!, /^text\/javascript/)
    assert.equal(worker.headers['cache-control'], 'no-cache')
    assert.match(worker.body.toString(), /showNotification/)
  }
})

test('the name of a device', () => {
  const mac = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)'
  const names: [string, string, number][] = [
    ['iPhone', 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) Version/26.0 Mobile/15E148 Safari/604.1', 5],
    ['iPad', `${mac} Version/26.0 Safari/605.1.15`, 5],
    ['Mac Safari', `${mac} Version/26.0 Safari/605.1.15`, 0],
    ['Mac Chrome', `${mac} Chrome/143.0.0.0 Safari/537.36`, 0],
    ['Mac Edge', `${mac} Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0`, 0],
    ['Mac Firefox', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:146.0) Gecko/20100101 Firefox/146.0', 0],
    ['Android Chrome', 'Mozilla/5.0 (Linux; Android 10; K) Chrome/143.0.0.0 Mobile Safari/537.36', 5],
    ['Device', 'Unknown', 0],
  ]
  for (const [name, userAgent, maxTouchPoints] of names) {
    assert.equal(deviceLabel({ userAgent, maxTouchPoints }), name)
    assert.equal(isIos({ userAgent, maxTouchPoints }), /^iP/.test(name))
  }
})
