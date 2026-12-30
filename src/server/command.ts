import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { closeSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import { messageOf } from './errors.ts'
import { lastPart, listProcesses, openText, passedEnvironment, sendSignal, type Process } from './processes.ts'

/** Runs one command with all its processes under control. It knows nothing about tasks. */

/** The time for a cleanup between SIGTERM and SIGKILL. */
const END_DELAY_MS = 3000
/** A killed process is gone after this time, or it never will be. */
const GONE_MS = 2000
/** After the end of the command a process outside of its group can keep the output open. */
const CLOSE_DELAY_MS = 1000
const CHECK_MS = 50
/** The shell stays the leader of the group. The reference in its command line identifies it after a crash. */
const SCRIPT = '"$@"; exit $?'

export interface CommandInput {
  /** From newRunReference. */
  ref: string
  argv: string[]
  env: Record<string, string>
  folder: string
  /** The standard input. */
  input: string | null
  limitMs: number
  maxOutputBytes: number
}

export type CommandResult =
  | { kind: 'ended'; code: number; output: Buffer; errorText: string }
  | { kind: 'time_limit' }
  | { kind: 'too_large' }
  | { kind: 'stopped' }
  | { kind: 'not_started'; error: string }

export interface RunningCommand {
  /** The process group. Null if the command did not start. */
  group: number | null
  result: Promise<CommandResult>
  stop(): void
}

export function newRunReference(): string {
  return `kanban-run-${randomBytes(16).toString('hex')}`
}

export function runCommand(input: CommandInput): RunningCommand {
  let child: ChildProcess
  try {
    child = startShell(input)
  } catch (error) {
    return { group: null, result: Promise.resolve({ kind: 'not_started', error: messageOf(error) }), stop() {} }
  }
  const { resolve, promise } = Promise.withResolvers<CommandResult>()
  const { limitMs, maxOutputBytes, ref } = input
  const group = child.pid ?? null
  const output: Buffer[] = []
  let size = 0
  let errorOutput = ''
  let isEnding = false
  let hasExited = false

  const settle = (result: CommandResult) => {
    clearTimeout(timer)
    child.stdout!.destroy()
    child.stderr!.destroy()
    resolve(result)
  }
  /** The board ends the command. */
  const end = (kind: 'time_limit' | 'too_large' | 'stopped') => {
    if (isEnding || group === null) return
    isEnding = true
    void endGroup(group).finally(() => settle({ kind }))
  }
  const timer = setTimeout(() => end('time_limit'), limitMs)

  child.stdout!.on('data', (chunk: Buffer) => {
    size += chunk.length
    if (size > maxOutputBytes) end('too_large')
    else output.push(chunk)
  })
  child.stderr!.on('data', (chunk: Buffer) => (errorOutput = (errorOutput + chunk.toString('utf8')).slice(-8000)))
  child.on('error', (error) => settle({ kind: 'not_started', error: messageOf(error) }))
  child.on('exit', (code) => {
    if (isEnding) return
    hasExited = true
    clearTimeout(timer)
    sendSignal(-group!, 'SIGKILL')
    const closed = new Promise((done) => child.once('close', done))
    void Promise.race([closed, sleep(CLOSE_DELAY_MS)]).then(() => {
      if (isEnding) return
      isEnding = true
      const errorText = lastPart(errorOutput.replaceAll(`${ref}: `, ''))
      settle({ kind: 'ended', code: code ?? 1, output: Buffer.concat(output), errorText })
    })
  })
  return {
    group,
    result: promise,
    // The result of a command that already ended counts.
    stop: () => {
      if (!hasExited) end('stopped')
    },
  }
}

function startShell({ ref, argv, env, folder, input }: CommandInput): ChildProcess {
  const stdin = input === null ? 'ignore' : openText(join(folder, 'input'), input)
  try {
    return spawn('/bin/sh', ['-c', SCRIPT, ref, ...argv], {
      shell: false,
      detached: true,
      cwd: folder,
      env: { ...passedEnvironment(), ...env },
      stdio: [stdin, 'pipe', 'pipe'],
    })
  } finally {
    if (stdin !== 'ignore') closeSync(stdin)
  }
}

/** Ends the processes of a command that a killed server left behind. Resolves when they are gone. */
export async function endLeftCommand(left: { ref: string; group: number | null; startedAt: string }): Promise<void> {
  const processes = await listProcesses()
  const start = `/bin/sh -c ${SCRIPT} ${left.ref}`
  // A child of the shell has the same command line until it starts its program.
  const shell = processes.find(({ pid, group, command }) => pid === group && `${command} `.startsWith(`${start} `))
  if (shell) return endGroup(shell.pid)
  const { group } = left
  if (group === null || !processes.some((process) => process.group === group)) return
  // The group lives on without its leader. With a leader, or after a restart of the Mac, the number is a new group.
  if (processes.some(({ pid }) => pid === group) || (await bootTime()) >= Date.parse(left.startedAt)) return
  await endGroup(group)
}

async function bootTime(): Promise<number> {
  const { stdout } = await promisify(execFile)('/usr/sbin/sysctl', ['-n', 'kern.boottime'])
  const seconds = /sec = (\d+)/.exec(stdout)?.[1]
  // Without the time it is not known whose group it is.
  return seconds === undefined ? Infinity : Number(seconds) * 1000
}

/** Ends the group and all descendants of its processes, also those in a group of their own. */
async function endGroup(group: number): Promise<void> {
  // Without the list at least the group ends.
  const found = familyOf(group, await listProcesses().catch(() => []))
  sendSignal(-group, 'SIGTERM')
  await waitUntilGone(group, found, END_DELAY_MS)
  sendSignal(-group, 'SIGKILL')
  if (found.some(isAlive)) {
    const left = await listProcesses().catch(() => [])
    const isSame = (a: Process) => left.some((b) => a.pid === b.pid && a.started === b.started)
    for (const process of found.filter(isSame)) sendSignal(process.pid, 'SIGKILL')
  }
  await waitUntilGone(group, found, GONE_MS)
}

function familyOf(group: number, processes: Process[]): Process[] {
  const family = new Set(processes.filter((process) => process.group === group))
  // A set also visits the entries that are added during the loop.
  for (const { pid } of family) {
    for (const process of processes) if (process.parent === pid) family.add(process)
  }
  return [...family]
}

function isAlive({ pid }: Process): boolean {
  return sendSignal(pid, 0)
}

async function waitUntilGone(group: number, found: Process[], limitMs: number): Promise<void> {
  const deadline = performance.now() + limitMs
  while ((sendSignal(-group, 0) || found.some(isAlive)) && performance.now() < deadline) await sleep(CHECK_MS)
}
