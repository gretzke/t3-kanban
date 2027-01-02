import { chmodSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { themeHead } from '../shared/theme.ts'
import { createAgentWatch } from './agents.ts'
import type { App } from './app.ts'
import { archiveDue } from './archive.ts'
import { defaultHome, kanbanHome, loadConfig } from './config.ts'
import { hasOrderedChat } from './chat-orders.ts'
import { createConnection } from './connection.ts'
import { openDatabase } from './db.ts'
import { messageOf, StartupError } from './errors.ts'
import { Events } from './events.ts'
import { listen, type Rewrites } from './http.ts'
import { takeLock } from './lock.ts'
import { createLog } from './log.ts'
import { resumePreviews, stopPreviews, sweepMedia } from './media.ts'
import { shellWord } from './messages.ts'
import { createOutboxWorker, refreshChats } from './outbox.ts'
import { createPresence } from './presence.ts'
import { refreshProjects } from './projects.ts'
import { createPush, requestPush } from './push.ts'
import { agentRoutes } from './routes-agent.ts'
import { humanRoutes } from './routes-human.ts'
import { createSchedule } from './schedule.ts'
import { newWatchState } from './stalls.ts'
import { createStandingRunner } from './standing-runs.ts'
import { T3Cli } from './t3-cli.ts'
import { T3Db } from './t3-db.ts'
import { boardTheme, createThemeWatch } from './theme.ts'
import { checkTokenSaver } from './token-saver.ts'

const MAX_SOCKET_PATH_BYTES = 100
const PROJECTS_INTERVAL_MS = 60_000
const ARCHIVE_INTERVAL_MS = 600_000
const SWEEP_INTERVAL_MS = 3_600_000
const PUSH_INTERVAL_MS = 30_000
const STOP_TIMEOUT_MS = 5000

async function main(): Promise<void> {
  const home = kanbanHome()
  const [option, checkedFile] = process.argv.slice(2)
  if (option === '--check-config') {
    for (const warning of loadConfig(home, checkedFile).warnings) console.error(`Warning: ${warning}`)
    return
  }
  const { config, warnings } = loadConfig(home)
  const socketPath = join(home, 'run', 'agent.sock')
  if (Buffer.byteLength(socketPath) > MAX_SOCKET_PATH_BYTES) {
    throw new StartupError(`The path ${socketPath} is too long for a socket. Set KANBAN_HOME to a shorter folder.`)
  }

  for (const name of ['', 'run', 'media', 'previews', 'standing']) {
    const folder = join(home, name)
    mkdirSync(folder, { recursive: true, mode: 0o700 })
    chmodSync(folder, 0o700)
  }
  const lock = takeLock(home)
  const t3 = new T3Cli(config, join(home, 'run'))
  t3.removeLeftMessages()
  const log = createLog(home)
  for (const warning of warnings) log('warn', 'config', { warning })
  const db = await openDatabase(home)
  const app: App = {
    home,
    command: home === defaultHome() ? 'kanban' : shellWord(join(home, 'bin', 'kanban')),
    config,
    db,
    log,
    t3,
    t3db: new T3Db(config.t3Database, log),
    connection: createConnection(config, log),
    agentWatch: newWatchState(),
  }

  const push = createPush(app, requestPush, createPresence(log))
  const events = new Events()
  const listeners = await listen({
    config,
    webFolder: webFolder(),
    rewrites: themeRewrites(app),
    socketPath,
    humanRoutes: humanRoutes(app, events, push),
    agentRoutes: agentRoutes(app),
    log,
  })
  refreshProjects(app)
  refreshChats(app)

  const outbox = createOutboxWorker(app)
  const runner = createStandingRunner(app)
  const schedule = createSchedule(app)
  let isPlanned = false
  db.onChange = (event) => {
    events.send(event)
    // The user waits for a chat that somebody ordered.
    if (event.topics.includes('projects') && hasOrderedChat(app)) setImmediate(() => void schedule.check(new Date()))
    if (isPlanned) return
    isPlanned = true
    setImmediate(() => {
      isPlanned = false
      outbox.pump()
      push.pump()
      runner.pump()
    })
  }
  archiveDue(app, new Date())
  const checkLimits = () => {
    try {
      checkTokenSaver(app, new Date())
    } catch (error) {
      log('error', 'token-saver.check', { error: messageOf(error) })
    }
  }
  checkLimits()
  outbox.recover()
  void runner.recover()
  void schedule.check(new Date())
  const agentWatch = createAgentWatch(app)
  const checkAgents = () => {
    agentWatch.check(new Date())
    // A new stall is no change on the board, so nothing else wakes the outbox.
    outbox.pump()
  }
  checkAgents()
  push.tick()
  resumePreviews(app)
  const themeWatch = createThemeWatch(app)
  void themeWatch.check()
  const sweep = () => void sweepMedia(app).catch((error) => log('error', 'media.sweep', { error: messageOf(error) }))
  sweep()
  const timers = [
    setInterval(checkLimits, 60_000),
    setInterval(() => refreshProjects(app), PROJECTS_INTERVAL_MS),
    setInterval(() => refreshChats(app), config.timing.chatCheckMs),
    setInterval(() => archiveDue(app, new Date()), ARCHIVE_INTERVAL_MS),
    setInterval(sweep, SWEEP_INTERVAL_MS),
    setInterval(push.tick, PUSH_INTERVAL_MS),
    setInterval(() => void schedule.check(new Date()), config.timing.startCheckMs),
    setInterval(checkAgents, config.timing.agentCheckMs),
    setInterval(() => runner.tick(new Date()), config.timing.standingMs),
    setInterval(() => void themeWatch.check(), config.timing.themeCheckMs),
  ]
  log('info', 'server.started', { localPort: config.localPort, tailnetPort: config.tailnetPort })
  console.log(`kanban runs on http://127.0.0.1:${config.localPort}`)

  const stop = async () => {
    timers.forEach(clearInterval)
    schedule.stop()
    listeners.close()
    events.close()
    stopPreviews()
    const ended = Promise.all([app.t3.stop(), runner.stop()])
    await Promise.race([ended, new Promise((resolve) => setTimeout(resolve, STOP_TIMEOUT_MS))])
    log('info', 'server.stopped')
    db.close()
    lock.close()
    process.exit(0)
  }
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)
}

/** The page comes with its colors, so that it never shows a wrong theme first. */
function themeRewrites(app: App): Rewrites {
  return new Map([
    // A function, because $ has a meaning in a replacement text.
    ['/index.html', (html) => html.replace('</head>', () => `${themeHead(boardTheme(app))}</head>`)],
    [
      '/manifest.webmanifest',
      (manifest) => {
        const color = boardTheme(app).light.colors.bg
        return JSON.stringify({ ...JSON.parse(manifest), background_color: color, theme_color: color })
      },
    ],
  ])
}

/** The build puts the web app next to the bundled server. */
function webFolder(): string {
  const isBundled = import.meta.url.endsWith('/server.mjs')
  return fileURLToPath(new URL(isBundled ? './web' : '../../dist/web', import.meta.url))
}

main().catch((error: unknown) => {
  console.error(error instanceof StartupError ? error.message : error)
  process.exit(1)
})
