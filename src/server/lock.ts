import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { StartupError } from './errors.ts'

/** The lock lives as long as the process, because SQLite holds it with an open file. */
export function takeLock(home: string): DatabaseSync {
  mkdirSync(join(home, 'run'), { recursive: true, mode: 0o700 })
  const lock = new DatabaseSync(join(home, 'run', 'lock.db'))
  try {
    lock.exec('PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE')
  } catch {
    lock.close()
    throw new StartupError(`Another kanban server uses ${home}`)
  }
  return lock
}
