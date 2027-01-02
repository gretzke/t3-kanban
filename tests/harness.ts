import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { request, type IncomingHttpHeaders, type RequestOptions } from 'node:http'
import { createServer, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import type { Timing } from '../src/server/config.ts'
import type { BoardState, Delivery, DeliveryState, Media, Notification, Question, TicketDetail } from '../src/shared/types.ts'
import { FakeT3, type FakeProject } from './fake-t3-store.ts'

export const REPO = fileURLToPath(new URL('..', import.meta.url))
export const NODE = [process.execPath, '--disable-warning=ExperimentalWarning'] as const
export const DEMO = 'project-demo'
export const GARDEN = 'project-garden'
export const CHAT = 'orchestrator-chat'

const FAST_TIMING = {
  t3CallMs: 30_000,
  settleMs: 150,
  quietMs: 150,
  quietMaxMs: 600,
  retry1Ms: 150,
  retry2Ms: 150,
  retry3Ms: 150,
  inputRetryMs: 200,
  startCheckMs: 100,
  chatCheckMs: 100,
  standingMs: 100,
  loginRetryMs: 300,
}

export interface Response {
  status: number
  headers: IncomingHttpHeaders
  body: Buffer
}

export interface BoardOptions {
  config?: Record<string, unknown>
  timing?: Partial<Timing>
  projects?: FakeProject[]
  /** The board may start an orchestrator chat. */
  allowStart?: boolean
}

export async function freePorts(count: number): Promise<number[]> {
  const servers = await Promise.all(
    Array.from(
      { length: count },
      () =>
        new Promise<ReturnType<typeof createServer>>((resolve) => {
          const server = createServer().listen(0, '127.0.0.1', () => resolve(server))
        }),
    ),
  )
  const ports = servers.map((server) => (server.address() as AddressInfo).port)
  await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))))
  return ports
}

export async function waitFor<T>(what: string, find: () => T | Promise<T>, timeoutMs = 60_000): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await find()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`Timed out: ${what}`)
    await sleep(30)
  }
}

export function send(options: RequestOptions, body?: string | Buffer): Promise<Response> {
  return new Promise((resolve, reject) => {
    // Node adds no length to the body of a DELETE. The client closes the connection, because a server that
    // closes it directly after the answer can make the last write of the client fail on macOS.
    const length = body === undefined ? {} : { 'Content-Length': Buffer.byteLength(body) }
    const headers = { Connection: 'keep-alive', ...length, ...options.headers }
    const call = request({ agent: false, ...options, headers }, (response) => {
      const chunks: Buffer[] = []
      response.on('data', (chunk: Buffer) => chunks.push(chunk))
      response.on('error', reject)
      response.on('end', () =>
        resolve({ status: response.statusCode!, headers: response.headers, body: Buffer.concat(chunks) }),
      )
    })
    call.on('error', reject)
    call.end(body)
  })
}

/** The folder disappears after the test, when the given work is done. */
export function temporaryFolder(t: TestContext, before: () => Promise<void> = async () => {}): string {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'kb-')))
  t.after(async () => {
    await before()
    // rmSync does not list a folder again for its retries, so a process that still writes breaks it.
    await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  })
  return folder
}

/** Writes the wrapper that gives the fake its state folder, because the server clears the environment. */
export function createFakeT3(folder: string, projects: FakeProject[]): { t3: FakeT3; command: string } {
  mkdirSync(folder, { recursive: true })
  const t3 = new FakeT3(folder)
  t3.create(projects)
  const command = join(folder, 't3')
  const fake = join(REPO, 'tests/fake-t3.mjs')
  writeFileSync(
    command,
    `#!/bin/sh\nFAKE_T3_FOLDER='${folder}' exec '${NODE[0]}' ${NODE[1]} '${fake}' "$@"\n`,
  )
  chmodSync(command, 0o755)
  return { t3, command }
}

/** The processes that make previews for the server of this folder. They outlive a server that is killed. */
export function previewTools(home: string): number[] {
  const { stdout } = spawnSync('/bin/ps', ['-axww', '-o', 'pid=,command='], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  return stdout
    .split('\n')
    .filter((line) => /^\s*\d+ \/usr\/bin\/(qlmanage|sips) /.test(line) && line.includes(`${home}/`))
    .map((line) => Number.parseInt(line, 10))
}

/**
 * Kills each process that has the folder in its command line, with its group. A command of a standing task outlives a
 * server that is killed.
 */
export function killLeftCommands(folder: string): void {
  const { stdout } = spawnSync('/bin/ps', ['-axww', '-o', 'pid=,pgid=,command='], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  const processes = stdout.split('\n').flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line)
    return match ? [{ pid: Number(match[1]), group: Number(match[2]), command: match[3]! }] : []
  })
  const ownGroup = processes.find(({ pid }) => pid === process.pid)?.group
  const left = processes.filter(({ command }) => command.includes(folder))
  const groups = new Set(left.map(({ group }) => group).filter((group) => group !== ownGroup))
  for (const { pid, group } of processes) {
    if (!groups.has(group) && !left.some((process) => process.pid === pid)) continue
    try {
      process.kill(pid, 'SIGKILL')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
    }
  }
}

/** A real server process with its own data folder, ports and fake T3 Code. */
export class Board {
  readonly home: string
  readonly t3: FakeT3
  readonly port: number
  readonly tailnetPort: number
  #server: ChildProcess | undefined
  #output = ''

  private constructor(home: string, t3: FakeT3, port: number, tailnetPort: number) {
    this.home = home
    this.t3 = t3
    this.port = port
    this.tailnetPort = tailnetPort
  }

  static async create(t: TestContext, options: BoardOptions = {}): Promise<Board> {
    let board: Board | undefined
    const home = temporaryFolder(t, async () => {
      await board?.kill()
      killLeftCommands(home)
      for (const pid of previewTools(home)) {
        try {
          process.kill(pid, 'SIGKILL')
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
        }
      }
      const starts = board?.t3.calls('start').length ?? 0
      if (starts > 0 && !options.allowStart) throw new Error('The board called t3 thread start')
    })
    const roots = { demo: join(home, 'work/demo'), garden: join(home, 'work/garden') }
    Object.values(roots).forEach((root) => mkdirSync(root, { recursive: true }))
    const projects = options.projects ?? [
      { id: DEMO, title: 'Demo', root: roots.demo },
      { id: GARDEN, title: 'Garden planner', root: roots.garden },
    ]
    const { t3, command } = createFakeT3(join(home, 'fake-t3'), projects)
    if (options.allowStart) t3.allowStart()
    const [port, tailnetPort] = await freePorts(2)
    const config = {
      localPort: port,
      tailnetPort,
      t3Command: command,
      t3Database: t3.t3Database,
      t3Caches: join(home, 'caches'),
      t3DesktopStorage: join(home, 't3-desktop'),
      macPreferences: join(home, 'mac.plist'),
      connectionChecks: [],
      timing: { ...FAST_TIMING, ...options.timing },
      ...options.config,
    }
    writeFileSync(join(home, 'config.json'), JSON.stringify(config))
    board = new Board(home, t3, port!, tailnetPort!)
    await board.start()
    return board
  }

  async start(): Promise<void> {
    const server = spawn(NODE[0], [NODE[1], join(REPO, 'src/server/main.ts')], {
      env: { ...process.env, KANBAN_HOME: this.home },
    })
    this.#server = server
    this.#output = ''
    server.stdout.on('data', (chunk: Buffer) => (this.#output += chunk.toString()))
    server.stderr.on('data', (chunk: Buffer) => (this.#output += chunk.toString()))
    await waitFor('server start', () => {
      if (server.exitCode !== null) throw new Error(`The server ended: ${this.#output}`)
      return this.#output.includes('kanban runs on')
    })
  }

  get pid(): number {
    return this.#server!.pid!
  }

  /** Ends the server without a chance to save anything. */
  async kill(signal: NodeJS.Signals = 'SIGKILL'): Promise<void> {
    const server = this.#server
    if (!server || server.exitCode !== null || server.signalCode !== null) return
    const ended = new Promise((resolve) => server.once('exit', resolve))
    server.kill(signal)
    await ended
  }

  /** A request as the web app on this Mac sends it. */
  async web<T>(method: string, path: string, body?: object): Promise<T> {
    return expectOk<T>(`${method} ${path}`, await this.webRaw(method, path, body))
  }

  webRaw(method: string, path: string, body?: object, headers: Record<string, string> = {}): Promise<Response> {
    const isChange = method !== 'GET' && method !== 'HEAD'
    const changeHeaders = {
      Origin: `http://127.0.0.1:${this.port}`,
      'X-Kanban': '1',
      'Content-Type': 'application/json',
    }
    return send(
      {
        host: '127.0.0.1',
        port: this.port,
        method,
        path,
        headers: { ...(isChange ? changeHeaders : {}), ...headers },
      },
      isChange ? JSON.stringify(body ?? {}) : undefined,
    )
  }

  async upload(name: string, content: Buffer | string): Promise<Media> {
    const response = await this.uploadRaw(name, content)
    return expectOk('upload', response)
  }

  uploadRaw(name: string, content: Buffer | string, type = 'application/octet-stream'): Promise<Response> {
    return send(
      {
        host: '127.0.0.1',
        port: this.port,
        method: 'POST',
        path: '/api/media',
        headers: {
          Origin: `http://127.0.0.1:${this.port}`,
          'X-Kanban': '1',
          'Content-Type': type,
          'X-File-Name': encodeURIComponent(name),
        },
      },
      Buffer.from(content),
    )
  }

  /** A request of an agent in a T3 thread through the socket. */
  async agent<T>(thread: string | null, method: string, path: string, body?: object): Promise<T> {
    return expectOk<T>(`${method} ${path}`, await this.agentRaw(thread, method, path, body))
  }

  agentRaw(thread: string | null, method: string, path: string, body?: object, project = 'DEMO'): Promise<Response> {
    const headers: Record<string, string> = { 'X-Kanban-Project': project, 'Content-Type': 'application/json' }
    if (thread) headers['X-Kanban-Thread'] = thread
    return send({ socketPath: join(this.home, 'run/agent.sock'), method, path, headers }, JSON.stringify(body ?? {}))
  }

  createTicket(title: string, fields: object = {}): Promise<TicketDetail> {
    return this.web('POST', '/api/tickets', { clientId: crypto.randomUUID(), projectId: DEMO, title, ...fields })
  }

  comment(key: string, body: string, fields: object = {}): Promise<unknown> {
    return this.web('POST', `/api/tickets/${key}/comments`, { clientId: crypto.randomUUID(), body, ...fields })
  }

  move(key: string, status: string, fields: object = {}): Promise<TicketDetail> {
    return this.web('POST', `/api/tickets/${key}/move`, { status, ...fields })
  }

  ticket(key: string): Promise<TicketDetail> {
    return this.web('GET', `/api/tickets/${key}`)
  }

  question(key: string): Promise<Question> {
    return this.web('GET', `/api/questions/${key}`)
  }

  state(): Promise<BoardState> {
    return this.web('GET', '/api/state')
  }

  notifications(): Promise<Notification[]> {
    return this.web('GET', '/api/notifications')
  }

  ticketWhere(key: string, what: string, matches: (ticket: TicketDetail) => boolean): Promise<TicketDetail> {
    return waitFor(`${key} ${what}`, async () => {
      const ticket = await this.ticket(key)
      return matches(ticket) ? ticket : null
    })
  }

  /** A thread of the fake T3 Code that is registered as the orchestrator chat. */
  async registerChat(id = CHAT, projectId = DEMO): Promise<void> {
    this.t3.addThread({ id, projectId, title: 'Orchestrator' })
    await this.web('PUT', `/api/projects/${projectId}/orchestrator`, { threadId: id })
  }

  /** Waits until the thread has this number of messages, and then for one that must not come. */
  async messages(count: number, threadId = CHAT): Promise<string[]> {
    await waitFor(`${count} messages`, () => this.t3.messages(threadId).length >= count)
    await settle()
    const messages = this.t3.messages(threadId)
    if (messages.length !== count) throw new Error(`${messages.length} messages instead of ${count}`)
    return messages
  }

  /** The delivery of the message that has the ticket itself. */
  async ticketDelivery(key: string, what: string, matches: (delivery: Delivery) => boolean): Promise<Delivery> {
    const ticket = await this.ticketWhere(key, what, ({ delivery }) => delivery !== null && matches(delivery))
    return ticket.delivery!
  }

  ticketState(key: string, state: DeliveryState): Promise<Delivery> {
    return this.ticketDelivery(key, state, (delivery) => delivery.state === state)
  }

  /** The reference in the text of the first message. */
  firstRef(): string {
    return this.row<{ ref: string }>('SELECT ref FROM messages ORDER BY id').ref
  }

  row<T>(query: string): T {
    const database = new DatabaseSync(join(this.home, 'kanban.db'), { readOnly: true })
    try {
      return database.prepare(query).get() as T
    } finally {
      database.close()
    }
  }
}

function expectOk<T>(what: string, response: Response): T {
  const text = response.body.toString('utf8')
  if (response.status >= 400) throw new Error(`${what}: ${response.status} ${text}`)
  return (text === '' ? undefined : JSON.parse(text)) as T
}

export function errorOf(response: Response): { code: string; message: string; hint?: string } {
  return JSON.parse(response.body.toString('utf8')).error
}

/** Time for a message that must not come to show up. */
export const settle = () => sleep(800)
