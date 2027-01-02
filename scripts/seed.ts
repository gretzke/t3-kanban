// Fills a data folder with invented demo data and a fake T3 Code.
// KANBAN_SEED=pictures leaves out the rare states. KANBAN_SEED_TICKETS adds many tickets.
import { DEMO_NOW } from './demo/clock.ts'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { HUMAN, type App } from '../src/server/app.ts'
import { defaultHome, loadConfig } from '../src/server/config.ts'
import { createConnection } from '../src/server/connection.ts'
import { openDatabase } from '../src/server/db.ts'
import { takeLock } from '../src/server/lock.ts'
import { createLog } from '../src/server/log.ts'
import { setOrchestrator } from '../src/server/orchestrator.ts'
import { openProject, refreshProjects } from '../src/server/projects.ts'
import { newWatchState } from '../src/server/stalls.ts'
import { T3Cli } from '../src/server/t3-cli.ts'
import { T3Db } from '../src/server/t3-db.ts'
import type { FakeT3 } from '../tests/fake-t3-store.ts'
import { createFakeT3 } from '../tests/harness.ts'
import { HOUR, Player } from './demo/player.ts'
import { PROJECTS, STATE_PROJECTS, THREADS } from './demo/projects.ts'
import { tellMany, tellStates } from './demo/states.ts'
import { tellStairwayDraft, tellStories } from './demo/stories.ts'
import { DEV_PORT, devHome } from './dev-home.ts'

const isForPictures = process.env.KANBAN_SEED === 'pictures'
const projects = isForPictures ? PROJECTS : [...PROJECTS, ...STATE_PROJECTS]
const port = Number(process.env.KANBAN_DEMO_PORT ?? DEV_PORT)

const home = devHome()
const fake = prepareFolder()
const app = await openApp()
for (const { id } of projects) {
  if (id !== 'attic') await setOrchestrator(app, HUMAN, id, `${id}-chat-1`)
}
nameThreads()

const player = new Player(app)
tellStories(player)
if (isForPictures) tellStairwayDraft(player)
else tellStates(player, fake)
projects.forEach(({ id }, index) => player.at((index + 1) * HOUR, () => openProject(app, HUMAN, id)))
tellMany(player, Number(process.env.KANBAN_SEED_TICKETS ?? 0))
await player.play()
// The user read the older notifications.
app.db.run(
  'UPDATE notifications SET read_at = created_at WHERE created_at < ?',
  new Date(DEMO_NOW - 2 * HOUR * 60_000).toISOString(),
)
app.db.close()
console.log(`Demo data is in ${home}`)

function prepareFolder(): FakeT3 {
  if (home === defaultHome()) throw new Error('This is the folder of the installed board. Set KANBAN_HOME.')
  const folder = join(home, 'fake-t3')
  if (existsSync(home)) {
    if (!existsSync(folder)) throw new Error(`${home} exists and has no demo data. Set KANBAN_HOME to a new folder.`)
    takeLock(home).close()
    rmSync(home, { recursive: true })
  }
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  // The folder picker can browse a real directory tree without leaving the demo home.
  const root = join(home, 'projects', 'sideband')
  if (!isForPictures) {
    for (const path of ['apps/editor', 'apps/player', 'audio', 'docs']) mkdirSync(join(root, path), { recursive: true })
  }
  const { t3 } = createFakeT3(
    folder,
    projects.map(({ id, title, icon, color }) => ({
      id,
      title,
      root: !isForPictures && id === 'sideband' ? root : `/home/you/projects/${id}`,
      icon: { kind: 'lucide', name: icon, color },
    })),
  )
  for (const project of projects) {
    THREADS.forEach(({ title, status }, index) =>
      t3.addThread({
        id: `${project.id}-chat-${index + 1}`,
        projectId: project.id,
        title: index === 0 ? `${project.title} ${title}` : title,
        status,
        updatedAt: new Date(DEMO_NOW - index * 7 * HOUR * 60_000).toISOString(),
      }),
    )
    t3.addThread({ id: `${project.id}-subagent`, projectId: project.id, title: 'Subagent', delegated: true })
  }
  // The board shows each message as "sending" for this time.
  t3.behave({ send: { beforeMs: 1500 } })
  t3.allowStart()
  return t3
}

async function openApp(): Promise<App> {
  const settings = {
    localPort: port,
    tailnetPort: port + 1,
    t3Command: join(fake.folder, 't3'),
    t3Database: fake.t3Database,
    t3Caches: join(home, 'caches'),
    // Without these paths the board would read the theme of the user.
    t3DesktopStorage: join(home, 't3-desktop'),
    macPreferences: join(home, 'mac.plist'),
    connectionChecks: [],
  }
  writeFileSync(join(home, 'config.json'), `${JSON.stringify(settings, null, 2)}\n`)
  const { config } = loadConfig(home)
  const log = createLog(home)
  const created: App = {
    home,
    command: 'kanban',
    config,
    db: await openDatabase(home),
    log,
    t3: new T3Cli(config, join(home, 'run')),
    t3db: new T3Db(config.t3Database, log),
    connection: createConnection(config, log),
    agentWatch: newWatchState(),
  }
  refreshProjects(created)
  return created
}

function nameThreads(): void {
  for (const { id: projectId } of projects) {
    for (const { thread_id: id, title } of fake.threads(projectId)) {
      app.db.run(
        'INSERT OR IGNORE INTO threads (thread_id, project_id, link, title, seen_at) VALUES (?, ?, ?, ?, ?)',
        id,
        projectId,
        `https://app.example.com/threads/${id}`,
        title,
        new Date().toISOString(),
      )
    }
  }
}
