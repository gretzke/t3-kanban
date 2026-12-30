// Runs a demo board: invented data, a fake T3 Code, the board server and the web app with live reload.
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import { DEV_PORT, devHome } from './dev-home.ts'

const home = devHome()
const script = (path: string) => [
  '--disable-warning=ExperimentalWarning',
  fileURLToPath(new URL(`../${path}`, import.meta.url)),
]
const env = { ...process.env, KANBAN_HOME: home }

/** Without its own paths for the theme an older demo board would read the storage of the user. */
function isSeeded(): boolean {
  if (!existsSync(join(home, 'kanban.db'))) return false
  return 't3DesktopStorage' in JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'))
}

if (!isSeeded()) {
  const seed = spawnSync(process.execPath, script('scripts/seed.ts'), { env, stdio: 'inherit' })
  if (seed.status !== 0) process.exit(1)
}

const board = spawn(process.execPath, script('src/server/main.ts'), { env, stdio: 'inherit' })
board.on('exit', (code) => process.exit(code ?? 1))
process.on('exit', () => board.kill())
process.env.KANBAN_DEV_PORT = String(DEV_PORT)
const web = await createServer()
await web.listen()
web.printUrls()
