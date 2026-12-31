// Starts a demo board with its own data folder, its own port and a fixed time.
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const REPO = join(import.meta.dirname, '../..')
const NO_WARNING = '--disable-warning=ExperimentalWarning'

/** The present of all pictures, a Tuesday. */
export const NOW = '2027-03-09T09:41:00Z'
export const TIME_ZONE = 'Europe/London'

export async function startBoard() {
  if (!existsSync(join(REPO, 'dist/web/index.html'))) throw new Error('Run npm run build first.')
  const folder = mkdtempSync(join(tmpdir(), 't3-pictures-'))
  const home = join(folder, 'board')
  const port = await freePorts()
  const env = {
    HOME: process.env.HOME,
    PATH: process.env.PATH,
    TMPDIR: tmpdir(),
    TZ: TIME_ZONE,
    KANBAN_HOME: home,
    KANBAN_SEED: 'pictures',
    KANBAN_DEMO_NOW: NOW,
    KANBAN_DEMO_PORT: String(port),
  }
  const seed = spawnSync(process.execPath, [NO_WARNING, 'scripts/seed.ts'], { cwd: REPO, env, stdio: 'inherit' })
  if (seed.status !== 0) throw new Error('The demo data failed.')

  const args = [NO_WARNING, '--import', './scripts/demo/clock.ts', 'src/server/main.ts']
  const server = spawn(process.execPath, args, { cwd: REPO, env, stdio: ['ignore', 'pipe', 'inherit'] })
  const ended = new Promise((resolve) => server.once('exit', resolve))
  process.once('exit', () => server.kill())
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => process.exit(1))
  await new Promise((resolve, reject) => {
    server.stdout.on('data', (text) => String(text).includes('kanban runs on') && resolve())
    ended.then(() => reject(new Error('The demo board ended.')))
  })
  const url = `http://127.0.0.1:${port}`
  await previews(url)
  return {
    url,
    async stop() {
      server.kill()
      await ended
      rmSync(folder, { recursive: true })
    },
  }
}

/** Two free ports next to each other, because the board also opens the one for the tailnet. */
async function freePorts() {
  for (let port = 4300; port < 4400; port += 2) {
    if ((await isFree(port)) && (await isFree(port + 1))) return port
  }
  throw new Error('No free port')
}

function isFree(port) {
  return new Promise((resolve) => {
    const server = createServer()
    server.once('error', () => resolve(false))
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)))
  })
}

/** The board makes the small pictures of the covers after its start. */
async function previews(url) {
  const end = Date.now() + 60_000
  while (Date.now() < end) {
    const { tickets } = await (await fetch(`${url}/api/state`)).json()
    const covers = tickets.map((ticket) => ticket.cover).filter(Boolean)
    if (covers.length > 0 && covers.every((cover) => cover.previewUrl)) return
    await new Promise((resolve) => setTimeout(resolve, 300))
  }
  throw new Error('The previews of the covers are not ready.')
}
