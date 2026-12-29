import { execFile, spawn } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import type { Config, Model } from './config.ts'
import { messageOf } from './errors.ts'

const MAX_PROCESSES = 3
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024
const KILL_DELAY_MS = 3000
const OLD_PROCESS_CHECK_MS = 1000
const PASSED_VARIABLES = ['HOME', 'USER', 'LOGNAME', 'TMPDIR', 'LANG']

export type T3Result<T> = { ok: true; data: T } | { ok: false; error: string; exitCode: number | null; timedOut: boolean }

export interface T3Thread {
  threadId: string
  projectId: string
  title: string
  link: string | null
  status: string
  latestRunId: string | null
  pendingRequestCount: number
  updatedAt: string
  /** Error of the last run, only from `thread show`. */
  error: string | null
}

export interface ListedThread {
  threadId: string
  title: string
  createdBy: string
  createdAt: string
}

type Fields = Record<string, unknown>

/** A thread id also comes from agents. It must not look like an option of the t3 command. */
export function isThreadId(value: string): boolean {
  return /^[A-Za-z0-9][\x21-\x7e]{0,999}$/.test(value)
}

export class T3Cli {
  readonly #config: Config
  #running = 0
  readonly #waiting: (() => void)[] = []
  #stopped = false
  #onIdle: () => void = () => {}

  constructor(config: Config) {
    this.#config = config
  }

  startThread(projectId: string, title: string, model: Model | null, message: string): Promise<T3Result<string>> {
    const modelArgs = model
      ? ['--provider', model.provider, '--model', model.model].concat(
          Object.entries(model.options).flatMap(([key, value]) => ['--option', `${key}=${value}`]),
        )
      : []
    const args = ['start', projectId, '-', '--title', title, ...modelArgs, '--json']
    return this.#call(args, message, (output) => text(record(output).threadId))
  }

  sendMessage(threadId: string, message: string): Promise<T3Result<null>> {
    return this.#call(['send', threadId, '-', '--json'], message, null)
  }

  showThread(threadId: string): Promise<T3Result<T3Thread>> {
    return this.#call(['show', threadId, '--json', '--messages', '0'], '', (output) => {
      const thread = record(record(output).thread)
      return {
        threadId: text(thread.threadId),
        projectId: text(thread.projectId),
        title: text(thread.title),
        link: webLink(thread.link),
        status: text(thread.status),
        latestRunId: typeof thread.latestRunId === 'string' ? thread.latestRunId : null,
        pendingRequestCount: count(thread.pendingRequestCount),
        updatedAt: text(thread.updatedAt),
        error: errorText(record(output).error),
      }
    })
  }

  listThreads(projectId: string): Promise<T3Result<ListedThread[]>> {
    return this.#call(['list', '--project', projectId, '--json'], '', (output) => {
      if (!Array.isArray(output)) throw new Error('not a list')
      return output.map((item) => {
        const thread = record(item)
        return {
          threadId: text(thread.threadId),
          title: text(thread.title),
          createdBy: text(thread.createdBy),
          createdAt: text(thread.createdAt),
        }
      })
    })
  }

  /** Waits for a start that a killed server left behind. After the time of a call it stops the process. */
  waitForOldStart(projectId: string, key: string, startedAt: string): Promise<void> {
    const part = `thread start ${projectId} - --title ${key} `
    return this.#waitForOld((command) => command.includes(part), startedAt)
  }

  waitForOldSend(threadId: string, startedAt: string): Promise<void> {
    const end = `thread send ${threadId} - --json`
    return this.#waitForOld((command) => command.endsWith(end), startedAt)
  }

  /** Starts no new call. Resolves when the running calls are done and their results are saved. */
  async stop(): Promise<void> {
    this.#stopped = true
    if (this.#running > 0) await new Promise<void>((resolve) => (this.#onIdle = resolve))
    await new Promise((resolve) => setImmediate(resolve))
  }

  async #waitForOld(matches: (command: string) => boolean, startedAt: string): Promise<void> {
    const deadline = Date.parse(startedAt) + this.#config.timing.t3CallMs
    for (;;) {
      const pids = await findProcesses(matches)
      if (pids.length === 0) return
      if (Date.now() >= deadline) pids.forEach(killProcess)
      await sleep(OLD_PROCESS_CHECK_MS)
    }
  }

  /** Without a parser, exit code 0 is the whole result. */
  async #call<T>(args: string[], input: string, parse: ((output: unknown) => T) | null): Promise<T3Result<T>> {
    await this.#enter()
    let result: T3Result<string>
    try {
      result = await this.#spawn(args, input)
    } finally {
      this.#leave()
    }
    if (!result.ok) return result
    if (!parse) return { ok: true, data: null as T }
    try {
      return { ok: true, data: parse(JSON.parse(result.data)) }
    } catch {
      return { ok: false, error: `Unexpected output of t3 thread ${args[0]}`, exitCode: 0, timedOut: false }
    }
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

  #spawn(args: string[], input: string): Promise<T3Result<string>> {
    return new Promise((resolve) => {
      const child = spawn(this.#config.t3Command, ['thread', ...args], { shell: false, env: childEnvironment() })
      const output: Buffer[] = []
      let size = 0
      let errorOutput = ''
      let timedOut = false
      let killTimer: NodeJS.Timeout | undefined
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
        resolve(result)
      }

      child.stdout.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size <= MAX_OUTPUT_BYTES) output.push(chunk)
        else if (!killTimer) kill()
      })
      child.stderr.on('data', (chunk: Buffer) => (errorOutput = (errorOutput + chunk.toString('utf8')).slice(-8000)))
      // The child can end before it reads all input. The exit code tells the result.
      child.stdin.on('error', () => {})
      child.stdin.end(input)
      child.on('error', (error) => finish({ ok: false, error: messageOf(error), exitCode: null, timedOut: false }))
      child.on('close', (exitCode) => {
        if (exitCode === 0 && size <= MAX_OUTPUT_BYTES) {
          finish({ ok: true, data: Buffer.concat(output).toString('utf8') })
          return
        }
        const fallback = timedOut ? `t3 thread ${args[0]} took too long` : `t3 thread ${args[0]} ended with ${exitCode}`
        finish({ ok: false, error: lastPart(errorOutput) || fallback, exitCode, timedOut })
      })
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

async function findProcesses(matches: (command: string) => boolean): Promise<number[]> {
  const { stdout } = await promisify(execFile)('/bin/ps', ['-axww', '-o', 'pid=,command='], {
    maxBuffer: 64 * 1024 * 1024,
  })
  return stdout
    .split('\n')
    .map((line) => /^\s*(\d+) (.*)$/.exec(line))
    .filter((match) => match !== null && matches(match[2]!.trimEnd()))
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

function errorText(value: unknown): string | null {
  if (typeof value === 'string') return value.slice(0, 500)
  if (typeof value === 'object' && value !== null) {
    const message = (value as Fields).message
    if (typeof message === 'string') return message.slice(0, 500)
  }
  return null
}
