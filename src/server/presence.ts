import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { messageOf } from './errors.ts'
import type { Log } from './log.ts'

/** Never rejects. */
export type IsAtComputer = () => Promise<boolean>
type Run = (file: string, args: string[]) => Promise<string>

const IOREG = '/usr/sbin/ioreg'

const execute: Run = async (file, args) => {
  const { stdout } = await promisify(execFile)(file, args, { timeout: 5000, killSignal: 'SIGKILL' })
  return stdout
}

export async function readPresence(run: Run) {
  let output: string[]
  try {
    output = await Promise.all([
      run(IOREG, ['-r', '-d', '1', '-w', '0', '-c', 'IOHIDSystem', '-k', 'HIDIdleTime']),
      run(IOREG, ['-d', '1', '-w', '0', '-k', 'IOConsoleLocked']),
    ])
  } catch {
    // The output can contain the name of the user.
    throw new Error('ioreg failed')
  }
  const idle = /^ *"HIDIdleTime" = (\d+)$/m.exec(output[0])
  if (!idle) throw new Error('No idle time')
  const lock = /^ *"IOConsoleLocked" = (Yes|No)$/m.exec(output[1])
  if (!lock) throw new Error('No lock state')
  return { idleMs: Number(idle[1]) / 1_000_000, isLocked: lock[1] === 'Yes' }
}

export function createPresence(log: Log, run: Run = execute): IsAtComputer {
  let readable = true
  return async () => {
    try {
      const { idleMs, isLocked } = await readPresence(run)
      readable = true
      return !isLocked && idleMs < 120_000
    } catch (error) {
      if (readable) log('warn', 'presence.unreadable', { reason: messageOf(error) })
      readable = false
      return false
    }
  }
}
