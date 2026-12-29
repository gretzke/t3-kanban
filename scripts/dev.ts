// Runs a demo board: invented data, a fake T3 Code, the board server and the web app with live reload.
import { spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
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

if (!existsSync(join(home, 'kanban.db'))) {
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
