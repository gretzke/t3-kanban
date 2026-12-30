import { readFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { TestContext } from 'node:test'
import type { Timing } from '../src/server/config.ts'
import { Board, waitFor } from './harness.ts'

/** A real server whose watch has short times. */

const SHORT = { agentCheckMs: 100, agentStartMs: 500, agentQuietMs: 500, agentBusyMs: 1500, agentLostMs: 500 }
/** More than each of the times, and one check. */
export const ALL_TIMES_MS = 2000

export async function watchBoard(t: TestContext, timing: Partial<Timing> = {}): Promise<Board> {
  const board = await Board.create(t, { timing: { ...SHORT, ...timing } })
  await board.registerChat()
  return board
}

export const states = (board: Board) => board.row<{ states: string }>('SELECT group_concat(state) AS states FROM messages').states
export const stateIs = (board: Board, state: string) => waitFor(state, () => states(board) === state)
export const errorOf = (board: Board) => board.row<{ error: string | null }>('SELECT error FROM messages').error
export const waitsForInput = (board: Board) =>
  waitFor('a waiting message', () => board.row<{ waits_for_input: number } | undefined>('SELECT * FROM messages')?.waits_for_input)
export const logLines = (board: Board, event: string) =>
  readFileSync(join(board.home, 'logs/server.log'), 'utf8').split('\n').filter((line) => line.includes(` ${event} `))

export function hideT3(board: Board): () => void {
  const file = board.t3.t3Database
  renameSync(file, `${file}.away`)
  return () => renameSync(`${file}.away`, file)
}

export function change(board: Board, sql: string): void {
  const database = new DatabaseSync(board.t3.t3Database)
  database.exec(`PRAGMA busy_timeout=5000; ${sql}`)
  database.close()
}
