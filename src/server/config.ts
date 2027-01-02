import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { LIMITS } from '../shared/types.ts'
import { StartupError } from './errors.ts'

const DEFAULT_TIMING = {
  t3CallMs: 60_000,
  settleMs: 15_000,
  /** Quiet time after a new ticket or comment, so that close ones share a message. */
  quietMs: 10_000,
  /** Longest wait since the first one of the message. */
  quietMaxMs: 30_000,
  /** Wait before the second, the third and each later try of a message. */
  retry1Ms: 15_000,
  retry2Ms: 60_000,
  retry3Ms: 300_000,
  /** Wait while the thread has an open T3 request. */
  inputRetryMs: 60_000,
  /** Between two checks for start times. */
  startCheckMs: 10_000,
  /** Between two checks for agents that stalled. */
  agentCheckMs: 60_000,
  /** Time without activity until an agent counts as stalled: its run did not start, */
  agentStartMs: 600_000,
  /** it runs without open work, */
  agentQuietMs: 1_200_000,
  /** it runs with open work, */
  agentBusyMs: 21_600_000,
  /** or it lost the background task for which it ended its turn. */
  agentLostMs: 300_000,
  /** Time after the failed turn of a dispatcher or after its handover until the board wakes it. */
  dispatcherLostMs: 600_000,
  /** Between two renewals of a dispatcher, so that a command with little effect causes no loop. */
  renewalPauseMs: 1_800_000,
  /** Between two looks at the state of the orchestrator chats. */
  chatCheckMs: 10_000,
  /** How long the board waits for a dialog before it asks the user itself. */
  dialogMs: 300_000,
  /** How long reports of an ended sign-in share one request. */
  signInMs: 28_800_000,
  /** Between two looks at the standing tasks. */
  standingMs: 10_000,
  /** Wait before the one retry after a login problem of a check or a worker. */
  loginRetryMs: 60_000,
  /** Between two looks at the theme of T3 Code. */
  themeCheckMs: 20_000,
}

export type Timing = typeof DEFAULT_TIMING

export interface Config {
  localPort: number
  tailnetPort: number
  publicUrl: string | null
  allowedLogins: string[]
  t3Command: string
  t3Database: string
  t3Caches: string
  /** The localStorage of the desktop app, a LevelDB folder. */
  t3DesktopStorage: string
  /** The file with the appearance of the Mac. */
  macPreferences: string
  maxUploadMB: number
  /** Longest wait of a push while the user is at the computer. 0 is off. */
  pushHoldMinutes: number
  /** Only for tests: a delegated thread can be the orchestrator chat. */
  allowChildOrchestrator: boolean
  /** With offer the board asks each orchestrator chat that never had a dispatcher to set one up. */
  dispatcher: 'off' | 'offer'
  /** Size of the context at which the board asks a dispatcher to renew itself. */
  dispatcherMaxTokens: number
  /** Asked before a due ticket goes out. One answer means that the Mac is online. Empty: always online. */
  connectionChecks: string[]
  /** For new standing tasks. A version keeps the values that it got. */
  workerCommand: string[]
  workerModel: string
  workerEnv: Record<string, string>
  timing: Timing
}

type Reader<T> = (value: unknown) => T

class ConfigValueError extends Error {}

function fail(reason: string): never {
  throw new ConfigValueError(reason)
}

function integer(min: number, max: number): Reader<number> {
  return (value) => {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
      fail(`must be a whole number from ${min} to ${max}`)
    }
    return value
  }
}

function text(value: unknown): string {
  if (typeof value !== 'string' || value === '') fail('must be a text that is not empty')
  return value
}

function path(value: unknown): string {
  return expandHome(text(value))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function publicUrl(value: unknown): string | null {
  if (value === null) return null
  const raw = text(value)
  if (!URL.canParse(raw)) fail('must be an https URL, for example https://my-mac.example.ts.net:8443')
  const url = new URL(raw)
  if (url.protocol !== 'https:') fail('must start with https://')
  if (url.username || url.password) fail('must not contain credentials')
  if (url.pathname !== '/' || url.search || url.hash) fail('must not contain a path')
  return url.origin
}

function logins(value: unknown): string[] {
  if (!Array.isArray(value)) fail('must be a list of logins')
  return value.map((login) => {
    const trimmed = text(login).trim().toLowerCase()
    return trimmed === '' ? fail('must not contain an empty login') : trimmed
  })
}

function webUrls(value: unknown): string[] {
  if (!Array.isArray(value)) fail('must be a list of URLs')
  return value.map((item) => {
    const raw = text(item)
    if (!URL.canParse(raw)) fail('must contain only http or https URLs')
    const url = new URL(raw)
    if (!/^https?:$/.test(url.protocol)) fail('must contain only http or https URLs')
    if (url.username || url.password) fail('must not contain credentials')
    return url.href
  })
}

function command(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0) fail('must be a list with a program and its arguments')
  if (value.length > LIMITS.workerCommand) fail(`must not have more than ${LIMITS.workerCommand} entries`)
  const words = value.map((word) => {
    if (typeof word !== 'string' || word.includes('\0')) fail('must contain only texts')
    return word.length > LIMITS.workerArgument ? fail(`must not contain a text above ${LIMITS.workerArgument} characters`) : word
  })
  return words[0] === '' ? fail('must start with a program') : words
}

function environment(value: unknown): Record<string, string> {
  if (!isRecord(value)) fail('must be an object with texts')
  const problem = environmentProblem(value)
  return problem ? fail(problem) : (value as Record<string, string>)
}

/** Null if the names and values can be an environment. */
export function environmentProblem(values: Record<string, unknown>): string | null {
  const entries = Object.entries(values)
  if (entries.length > LIMITS.env) return `must not have more than ${LIMITS.env} entries`
  for (const [name, value] of entries) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return `has a wrong name "${name.slice(0, 40)}"`
    if (typeof value !== 'string' || value.includes('\0')) return `must have a text for ${name}`
    if (value.length > LIMITS.envValue) return `has a value for ${name} above ${LIMITS.envValue} characters`
  }
  return null
}

function boolean(value: unknown): boolean {
  return typeof value === 'boolean' ? value : fail('must be true or false')
}

function offer(value: unknown): Config['dispatcher'] {
  return value === 'off' || value === 'offer' ? value : fail('must be "off" or "offer"')
}

function timing(value: unknown): Timing {
  if (!isRecord(value)) fail('must be an object')
  const result = { ...DEFAULT_TIMING }
  for (const [key, ms] of Object.entries(value)) {
    if (!Object.hasOwn(result, key)) fail(`has an unknown interval "${key}"`)
    result[key as keyof Timing] = integer(1, 2 ** 31 - 1)(ms)
  }
  return result
}

const READERS: { [K in keyof Config]: Reader<Config[K]> } = {
  localPort: integer(1, 65_535),
  tailnetPort: integer(1, 65_535),
  publicUrl,
  allowedLogins: logins,
  t3Command: path,
  t3Database: path,
  t3Caches: path,
  t3DesktopStorage: path,
  macPreferences: path,
  maxUploadMB: integer(1, 1_000_000),
  pushHoldMinutes: integer(0, 720),
  allowChildOrchestrator: boolean,
  dispatcher: offer,
  // A fresh dispatcher can have 75000 after one small ticket. A smaller limit would replace each one at once.
  dispatcherMaxTokens: integer(80_000, 10_000_000),
  connectionChecks: webUrls,
  workerCommand: command,
  workerModel: text,
  workerEnv: environment,
  timing,
}

/** The content of a new config.json. The installer writes it. */
export const DEFAULT_CONFIG = {
  localPort: 4170,
  tailnetPort: 4171,
  publicUrl: null,
  allowedLogins: [],
  t3Command: '~/.t3/bin/t3',
  t3Database: '~/.t3/userdata/statev2.sqlite',
  t3Caches: '~/.t3/caches',
  t3DesktopStorage: '~/Library/Application Support/t3code-v2/Local Storage/leveldb',
  macPreferences: '~/Library/Preferences/.GlobalPreferences.plist',
  maxUploadMB: 4096,
  pushHoldMinutes: 5,
  allowChildOrchestrator: false,
  dispatcher: 'off',
  dispatcherMaxTokens: 100_000,
  connectionChecks: ['http://captive.apple.com/hotspot-detect.html', 'http://www.gstatic.com/generate_204'],
  workerCommand: [
    ...['claude', '-p', '--safe-mode', '--restricted', '--strict-mcp-config', '--no-session-persistence'],
    ...['--permission-mode', 'dontAsk', '--model', '{model}', '--tools', '{tools}', '--settings', '{settings}'],
    ...['--output-format', 'json', '--json-schema', '{schema}'],
  ],
  workerModel: 'sonnet',
  workerEnv: {},
  timing: {},
}

export function expandHome(value: string): string {
  return value.startsWith('~/') ? join(homedir(), value.slice(2)) : value
}

export function defaultHome(): string {
  return join(homedir(), '.kanban')
}

export function kanbanHome(): string {
  return process.env.KANBAN_HOME ? resolve(expandHome(process.env.KANBAN_HOME)) : defaultHome()
}

export function loadConfig(
  home: string,
  file: string = join(home, 'config.json'),
): { config: Config; warnings: string[] } {
  const values: Record<string, unknown> = { ...DEFAULT_CONFIG, ...readConfigFile(file) }
  const warnings = Object.keys(values)
    .filter((key) => !Object.hasOwn(READERS, key))
    .map((key) => `Unknown key "${key}" in ${file}`)
  const config = Object.fromEntries(
    Object.entries(READERS).map(([key, read]) => [key, readValue(file, key, read, values[key])]),
  ) as unknown as Config
  if (config.localPort === config.tailnetPort) {
    throw new StartupError(`${file}: "tailnetPort" must be different from "localPort"`)
  }
  return { config, warnings }
}

function readConfigFile(file: string): Record<string, unknown> {
  let content: string
  try {
    content = readFileSync(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw error
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(content)
  } catch {
    throw new StartupError(`${file} is not valid JSON`)
  }
  if (!isRecord(parsed)) throw new StartupError(`${file} must contain a JSON object`)
  return parsed
}

function readValue(file: string, key: string, read: Reader<unknown>, value: unknown): unknown {
  try {
    return read(value)
  } catch (error) {
    if (error instanceof ConfigValueError) throw new StartupError(`${file}: "${key}" ${error.message}`)
    throw error
  }
}
