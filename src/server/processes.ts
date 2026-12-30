import { execFile } from 'node:child_process'
import { openSync, rmSync, writeFileSync } from 'node:fs'
import { promisify } from 'node:util'

/** What the runners of other programs share. */

export interface Process {
  pid: number
  parent: number
  group: number
  /** As ps writes it. With the pid it identifies a process. */
  started: string
  command: string
}

const LINE = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\S+\s+\S+\s+\S+)\s+(.*)$/

/** All processes of the Mac. ps escapes a line break in a command, so a line is always one process. */
export async function listProcesses(): Promise<Process[]> {
  const { LC_ALL, LC_CTYPE = LC_ALL ?? process.env.LANG } = process.env
  const { stdout } = await promisify(execFile)(
    '/bin/ps',
    ['-axww', '-o', 'pid=,ppid=,pgid=,lstart=,command='],
    { maxBuffer: 64 * 1024 * 1024, env: { ...process.env, LC_ALL: '', LC_CTYPE, LC_TIME: 'C' } },
  )
  return stdout.split('\n').flatMap((line) => {
    const match = LINE.exec(line)
    if (!match) return []
    const [pid, parent, group] = match.slice(1, 4).map(Number) as [number, number, number]
    return [{ pid, parent, group, started: match[4]!, command: match[5]!.trimEnd() }]
  })
}

/** A negative id is a process group. Returns false if it is gone. */
export function sendSignal(id: number, signal: NodeJS.Signals | 0): boolean {
  try {
    return process.kill(id, signal)
  } catch {
    return false
  }
}

/** The last paragraph, because the reason of an error stands at the end. */
export function lastPart(output: string): string {
  return output.trim().split(/\n\s*\n/).at(-1)!.trim().slice(0, 500)
}

/** The variables of the server that another program gets. */
export function passedEnvironment(): Record<string, string> {
  const names = ['HOME', 'USER', 'LOGNAME', 'TMPDIR', 'LANG']
  return Object.fromEntries(names.flatMap((name) => (process.env[name] === undefined ? [] : [[name, process.env[name]]])))
}

/** Opens the text as the standard input of a program, from a complete file that is gone at once. */
export function openText(file: string, text: string): number {
  try {
    writeFileSync(file, text, { mode: 0o600, flag: 'wx' })
    return openSync(file, 'r')
  } finally {
    rmSync(file, { force: true })
  }
}
