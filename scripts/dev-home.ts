import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

export const DEV_PORT = 4180

/** Data folder of the demo board. It is never the folder of the installed board. */
export function devHome(): string {
  return resolve(process.env.KANBAN_HOME ?? join(tmpdir(), 't3-kanban-dev'))
}
