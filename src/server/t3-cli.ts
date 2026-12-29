import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { closeSync, openSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import type { Config } from './config.ts'
import { messageOf } from './errors.ts'

const MAX_PROCESSES = 3
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024
const KILL_DELAY_MS = 3000
const CLOSE_DELAY_MS = 3000
const OLD_PROCESS_CHECK_MS = 1000
const MESSAGE_FILE = /^message-.+\.txt$/
const PASSED_VARIABLES = ['HOME', 'USER', 'LOGNAME', 'TMPDIR', 'LANG']

export type T3Result<T> = { ok: true; data: T } | { ok: false; error: string }

export interface T3Thread {
  projectId: string
  title: string
  link: string | null
  /** Another thread started it as its subagent. Null if this T3 Code version does not say it. */
  isDelegated: boolean | null
  pendingRequestCount: number
}

export interface ListedThread {
  id: string
  title: string
  link: string | null
  status: string
  updatedAt: string
}

/** The calls that can share one place in the process limit. */
export interface T3Calls {
  showThread(threadId: string): Promise<T3Result<T3Thread>>
  sendMessage(threadId: string, message: string): Promise<T3Result<null>>
  listThreads(projectId: string): Promise<T3Result<ListedThread[]>>
  /** Only chat.ts calls it. */
  startThread(projectId: string, title: string, message: string): Promise<T3Result<{ threadId: string }>>
}

type Fields = Record<string, unknown>

/** A thread id also comes from agents. It must not look like an option of the t3 command. */
export function isThreadId(value: string): boolean {
  return /^[A-Za-z0-9][\x21-\x7e]{0,999}$/.test(value)
}

export class T3Cli {
  readonly #config: Config
  readonly #runFolder: string
  #running = 0
  readonly #waiting: (() => void)[] = []
  #stopped = false
  #onIdle: () => void = () => {}

  constructor(config: Config, runFolder: string) {
    this.#config = config
    this.#runFolder = runFolder
  }

  /** Runs several calls without a wait for a free place between them. */
  async inOnePlace<T>(work: (t3: T3Calls) => Promise<T>): Promise<T> {
    await this.#enter()
    try {
      return await work({
        showThread: (threadId) => this.#unlessStopped(this.#showThread(threadId)),
        listThreads: (projectId) => this.#unlessStopped(this.#listThreads(projectId)),
        sendMessage: (threadId, message) =>
          this.#withMessage(message, (input) => this.#call(['send', threadId, '-', '--json'], null, input)),
        startThread: (projectId, title, message) =>
          this.#withMessage(message, (input) =>
            this.#call(['start', '--title', title, '--json', projectId, '-'], startedThread, input),
          ),
      })
    } finally {
      this.#leave()
    }
  }

  showThread(threadId: string): Promise<T3Result<T3Thread>> {
    return this.inOnePlace((t3) => t3.showThread(threadId))
  }

  listThreads(projectId: string): Promise<T3Result<ListedThread[]>> {
    return this.inOnePlace((t3) => t3.listThreads(projectId))
  }

  /** A server that ended between the write and the unlink of a message leaves its file behind. */
  removeLeftMessages(): void {
    for (const name of readdirSync(this.#runFolder)) {
      if (MESSAGE_FILE.test(name)) rmSync(join(this.#runFolder, name))
    }
  }

  waitForOldSend(threadId: string, startedAt: string): Promise<void> {
    return this.#waitForOld(`thread send ${threadId} - --json`, startedAt)
  }

  waitForOldStart(projectId: string, title: string, startedAt: string): Promise<void> {
    return this.#waitForOld(`thread start --title ${title} --json ${projectId} -`, startedAt)
  }

  /** Waits for a call that a killed server left behind. After the time of a call it stops the process. */
  async #waitForOld(commandEnd: string, startedAt: string): Promise<void> {
    const deadline = Date.parse(startedAt) + this.#config.timing.t3CallMs
    for (;;) {
      const pids = await findProcesses(commandEnd)
      if (pids.length === 0) return
      if (Date.now() >= deadline) pids.forEach(killProcess)
      await sleep(OLD_PROCESS_CHECK_MS)
    }
  }

  /** Starts no new call. Resolves when the running calls are done and their results are saved. */
  async stop(): Promise<void> {
    this.#stopped = true
    if (this.#running > 0) await new Promise<void>((resolve) => (this.#onIdle = resolve))
    await new Promise((resolve) => setImmediate(resolve))
  }

  /**
   * T3 reads the message from a complete file and not from a pipe. A pipe would end in the middle of a
   * long message if the server dies, and T3 would send the first part without its reference.
   */
  async #withMessage<T>(message: string, call: (input: number) => Promise<T3Result<T>>): Promise<T3Result<T>> {
    let input: number
    try {
      input = this.#openMessage(message)
    } catch (error) {
      return { ok: false, error: messageOf(error) }
    }
    try {
      return await call(input)
    } finally {
      closeSync(input)
    }
  }

  #openMessage(message: string): number {
    const file = join(this.#runFolder, `message-${randomUUID()}.txt`)
    try {
      writeFileSync(file, message, { mode: 0o600, flag: 'wx' })
      return openSync(file, 'r')
    } finally {
      rmSync(file, { force: true })
    }
  }

  #showThread(threadId: string): Promise<T3Result<T3Thread>> {
    return this.#call(['show', threadId, '--json', '--messages', '0'], (output) => {
      const thread = record(record(output).thread)
      return {
        projectId: text(thread.projectId),
        title: text(thread.title),
        link: webLink(thread.link),
        isDelegated:
          thread.relationshipToParent === undefined ? null : thread.relationshipToParent === 'subagent',
        pendingRequestCount: count(thread.pendingRequestCount),
      }
    })
  }

  #listThreads(projectId: string): Promise<T3Result<ListedThread[]>> {
    return this.#call(['list', '--project', projectId, '--json'], (output) => {
      if (!Array.isArray(output)) throw new Error('not a list')
      return output.map((item) => {
        const thread = record(item)
        return {
          id: text(thread.threadId),
          title: text(thread.title),
          link: webLink(thread.link),
          status: text(thread.status),
          updatedAt: text(thread.updatedAt),
        }
      })
    })
  }

  /** Without a parser, exit code 0 is the whole result. */
  async #call<T>(
    args: string[],
    parse: ((output: unknown) => T) | null,
    input: number | 'ignore' = 'ignore',
  ): Promise<T3Result<T>> {
    const result = await this.#spawn(args, input)
    if (!result.ok) return result
    if (!parse) return { ok: true, data: null as T }
    try {
      return { ok: true, data: parse(JSON.parse(result.data)) }
    } catch {
      return { ok: false, error: `Unexpected output of t3 thread ${args[0]}` }
    }
  }

  async #unlessStopped<T>(call: Promise<T>): Promise<T> {
    const result = await call
    if (this.#stopped) await this.#freeze()
    return result
  }

  /** A stopped server sends nothing after the check of a thread. */
  #freeze(): Promise<never> {
    this.#leave()
    return new Promise(() => {})
  }

  /** After a stop it never resolves. The worker leaves its state on disk for the recovery at the next start. */
  async #enter(): Promise<void> {
    if (this.#stopped) await new Promise<never>(() => {})
    if (this.#running < MAX_PROCESSES) this.#running++
    else await new Promise<void>((resolve) => this.#waiting.push(resolve))
  }

  /** Gives the place to the next waiting call, or frees it. */
  #leave(): void {
    const next = this.#stopped ? undefined : this.#waiting.shift()
    if (next) {
      next()
      return
    }
    this.#running--
    if (this.#running === 0) this.#onIdle()
  }

  /**
   * It ends with `close`, when all output is read. A child of t3 can keep the output open after the end
   * of t3, so after `exit` the call waits only a short time for that.
   */
  #spawn(args: string[], input: number | 'ignore'): Promise<T3Result<string>> {
    return new Promise((resolve) => {
      const child = spawn(this.#config.t3Command, ['thread', ...args], {
        shell: false,
        env: childEnvironment(),
        stdio: [input, 'pipe', 'pipe'],
      })
      const stdout = child.stdout!
      const stderr = child.stderr!
      const output: Buffer[] = []
      let size = 0
      let errorOutput = ''
      let timedOut = false
      let killTimer: NodeJS.Timeout | undefined
      let exitTimer: NodeJS.Timeout | undefined
      const kill = () => {
        child.kill('SIGTERM')
        killTimer = setTimeout(() => child.kill('SIGKILL'), KILL_DELAY_MS)
      }
      const timer = setTimeout(() => {
        timedOut = true
        kill()
      }, this.#config.timing.t3CallMs)
      const finish = (result: T3Result<string>) => {
        clearTimeout(timer)
        clearTimeout(killTimer)
        clearTimeout(exitTimer)
        resolve(result)
      }
      const end = (exitCode: number | null) => {
        stdout.destroy()
        stderr.destroy()
        if (exitCode === 0 && size <= MAX_OUTPUT_BYTES) {
          finish({ ok: true, data: Buffer.concat(output).toString('utf8') })
          return
        }
        const fallback = timedOut ? `t3 thread ${args[0]} took too long` : `t3 thread ${args[0]} ended with ${exitCode}`
        finish({ ok: false, error: lastPart(errorOutput) || fallback })
      }

      stdout.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size <= MAX_OUTPUT_BYTES) output.push(chunk)
        else if (!killTimer) kill()
      })
      stderr.on('data', (chunk: Buffer) => (errorOutput = (errorOutput + chunk.toString('utf8')).slice(-8000)))
      child.on('error', (error) => finish({ ok: false, error: messageOf(error) }))
      child.on('exit', (exitCode) => {
        exitTimer = setTimeout(() => end(exitCode), CLOSE_DELAY_MS)
      })
      child.on('close', end)
    })
  }
}

function childEnvironment(): NodeJS.ProcessEnv {
  const passed = PASSED_VARIABLES.filter((name) => process.env[name] !== undefined)
  return {
    ...Object.fromEntries(passed.map((name) => [name, process.env[name]])),
    PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
  }
}

async function findProcesses(commandEnd: string): Promise<number[]> {
  const { stdout } = await promisify(execFile)('/bin/ps', ['-axww', '-o', 'pid=,command='], {
    maxBuffer: 64 * 1024 * 1024,
  })
  return stdout
    .split('\n')
    .map((line) => /^\s*(\d+) (.*)$/.exec(line))
    .filter((match) => match !== null && match[2]!.trimEnd().endsWith(commandEnd))
    .map((match) => Number(match![1]))
}

function killProcess(pid: number): void {
  try {
    process.kill(pid, 'SIGKILL')
  } catch {
    // The process ended between the list and the kill.
  }
}

function lastPart(output: string): string {
  return output.trim().split(/\n\s*\n/).at(-1)!.trim().slice(0, 500)
}

function startedThread(output: unknown): { threadId: string } {
  const threadId = text(record(output).threadId)
  if (!isThreadId(threadId)) throw new Error('not a thread id')
  return { threadId }
}

function record(value: unknown): Fields {
  if (typeof value !== 'object' || value === null) throw new Error('not an object')
  return value as Fields
}

function text(value: unknown): string {
  if (typeof value !== 'string') throw new Error('not a text')
  return value
}

function count(value: unknown): number {
  if (typeof value !== 'number') throw new Error('not a number')
  return value
}

/** The board shows it as a link, so it must not be a javascript: URL. */
function webLink(value: unknown): string | null {
  return typeof value === 'string' && /^https?:\/\//.test(value) ? value : null
}
