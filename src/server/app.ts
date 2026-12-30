import type { Config } from './config.ts'
import type { Connection } from './connection.ts'
import type { Db } from './db.ts'
import { AppError } from './errors.ts'
import type { Log } from './log.ts'
import type { WatchState } from './stalls.ts'
import type { T3Cli } from './t3-cli.ts'
import type { T3Db } from './t3-db.ts'

/** What the domain functions and the workers share. */
export interface App {
  home: string
  /** The kanban command as an agent has to type it. */
  command: string
  config: Config
  db: Db
  log: Log
  t3: T3Cli
  t3db: T3Db
  connection: Connection
  agentWatch: WatchState
}

/** The listener decides who acts, never a header or a flag. */
export type Actor = { type: 'human' } | { type: 'agent'; threadId: string | null }

export const HUMAN: Actor = { type: 'human' }

/** Second line of defense. The agent routes do not reach these functions. */
export function requireHuman(actor: Actor): void {
  if (actor.type !== 'human') throw new AppError('forbidden', 'Only the user can do this, on the board')
}

export function requireThread(actor: Actor): string {
  if (actor.type === 'agent' && actor.threadId) return actor.threadId
  throw new AppError('bad_request', 'T3CODE_THREAD_ID is not set. Run the command in a T3 thread or add --thread <id>.')
}
