import assert from 'node:assert/strict'
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { get } from 'node:http'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { App } from '../src/server/app.ts'
import { boardColors } from '../src/server/board-colors.ts'
import { loadConfig, type Config } from '../src/server/config.ts'
import { openDatabase } from '../src/server/db.ts'
import type { LogFields } from '../src/server/log.ts'
import { savedValue, writeSettings } from '../src/server/settings.ts'
import { PALETTES } from '../src/server/t3-palettes.ts'
import { readDesktopTheme } from '../src/server/t3-theme.ts'
import { boardTheme, createThemeWatch } from '../src/server/theme.ts'
import { themeHead, type BoardTheme, type ThemeId } from '../src/shared/theme.ts'
import type { ChangeEvent, Settings } from '../src/shared/types.ts'
import { Board, errorOf, temporaryFolder, waitFor } from './harness.ts'
import { batch, desktopChanges, logFile, logName, PRIVATE_TEXT, writeDesktop, type DesktopValues } from './leveldb-files.ts'

const look = (id: ThemeId, appearance: 'light' | 'dark') => boardColors(PALETTES[id][appearance])
const fixed = (id: ThemeId, appearance: 'light' | 'dark'): BoardTheme => ({
  light: look(id, appearance),
  dark: look(id, appearance),
})
const following = (id: ThemeId): BoardTheme => ({ light: look(id, 'light'), dark: look(id, 'dark') })

function writeMac(file: string, appearance: 'light' | 'dark'): void {
  const style = appearance === 'dark' ? '<key>AppleInterfaceStyle</key><string>Dark</string>' : ''
  const text = `<key>Owner</key><string>${PRIVATE_TEXT}</string>${style}`
  writeFileSync(`${file}.new`, `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict>${text}</dict></plist>\n`)
  renameSync(`${file}.new`, file)
}

/** The watch without a server, so that the test makes each check. */
async function openWatch(t: TestContext) {
  const home = temporaryFolder(t)
  const t3Folder = join(home, 't3')
  const storage = join(home, 't3-desktop')
  const macPreferences = join(home, 'mac.plist')
  mkdirSync(join(t3Folder, 'themes'), { recursive: true })
  writeMac(macPreferences, 'light')
  const paths = { t3Database: join(t3Folder, 't3.sqlite'), t3DesktopStorage: storage, macPreferences }
  writeFileSync(join(home, 'config.json'), JSON.stringify(paths))
  const logs: [string, LogFields][] = []
  const db = await openDatabase(home)
  const log = (_level: string, event: string, fields: LogFields = {}) => void logs.push([event, fields])
  const app = { home, config: loadConfig(home).config, db, log } as unknown as App
  const events: ChangeEvent[] = []
  db.onChange = (event) => events.push(event)
  let reads = 0
  const readDesktop = (folder: string) => {
    reads++
    return readDesktopTheme(folder)
  }
  let watch = createThemeWatch(app, readDesktop)
  return {
    app,
    logs,
    events,
    storage,
    macPreferences,
    check: () => watch.check(),
    reads: () => reads,
    /** As a new server process. */
    restart: () => void (watch = createThemeWatch(app, readDesktop)),
    theme: () => boardTheme(app),
    desktop: (values: DesktopValues) => writeDesktop(storage, values),
    environment: (settings: unknown) => writeFileSync(join(t3Folder, 'settings.json'), JSON.stringify(settings)),
    environmentTheme: (id: string, theme: unknown) =>
      writeFileSync(join(t3Folder, 'themes', `${id}.json`), JSON.stringify(theme)),
  }
}

/** Runs the action at the second look of the watch at a path: after the first signature and before the read. */
function atRead(config: Config, name: 'macPreferences' | 't3DesktopStorage', action: () => string | void): void {
  const path = config[name]
  let looks = 0
  Object.defineProperty(config, name, {
    configurable: true,
    get: () => (++looks === 2 ? (action() ?? path) : path),
  })
}

test('T3 Code follows the system: the appearance of the Mac counts on all devices', async (t) => {
  const { app, check, desktop, theme, macPreferences, events, logs } = await openWatch(t)
  assert.deepEqual(theme(), following('t3-code'))
  desktop({ theme: 'iris', mode: 'system' })
  await check()
  assert.deepEqual(theme(), fixed('iris', 'light'))
  writeMac(macPreferences, 'dark')
  await check()
  assert.deepEqual(theme(), fixed('iris', 'dark'))
  assert.deepEqual(events, [{ topics: ['theme'] }, { topics: ['theme'] }])
  assert.deepEqual(logs, [['theme.changed', { source: 'desktop' }], ['theme.changed', { source: 'desktop' }]])

  writeSettings(app, { appearance: 'system' })
  assert.deepEqual(theme(), following('iris'))
  writeSettings(app, { appearance: 'light' })
  assert.deepEqual(theme(), fixed('iris', 'light'))
  writeSettings(app, { theme: 'grove' })
  assert.deepEqual(theme(), fixed('grove', 'light'))
  // The built-in theme in the mode of T3 Code.
  writeSettings(app, { appearance: 't3' })
  assert.deepEqual(theme(), fixed('grove', 'dark'))
  // The last known appearance stays.
  writeFileSync(macPreferences, '<plist')
  await check()
  assert.deepEqual(theme(), fixed('grove', 'dark'))
})

test('no read without a changed file', async (t) => {
  const { app, check, desktop, reads, restart, theme } = await openWatch(t)
  desktop({ theme: 'iris', mode: 'dark' })
  await check()
  const forget = () => app.db.run("DELETE FROM settings WHERE key = 't3Theme'")
  forget()
  await check()
  assert.equal(savedValue(app, 't3Theme'), null)
  assert.equal(reads(), 1)
  desktop({ theme: 'iris', mode: 'dark' })
  await check()
  assert.deepEqual(theme(), fixed('iris', 'dark'))
  forget()
  restart()
  await check()
  assert.deepEqual(theme(), fixed('iris', 'dark'))
})

test('no second read without the desktop app and without the preferences of the Mac', async (t) => {
  const { check, desktop, macPreferences, reads, storage, theme } = await openWatch(t)
  await check()
  await check()
  assert.equal(reads(), 1)
  rmSync(macPreferences)
  await check()
  await check()
  assert.equal(reads(), 2)
  // Files that appear later count.
  desktop({ theme: 'iris', mode: 'system' })
  writeMac(macPreferences, 'dark')
  await check()
  await check()
  assert.equal(reads(), 3)
  assert.deepEqual(theme(), fixed('iris', 'dark'))
  // Without an answer each check tries again.
  writeFileSync(macPreferences, '<plist')
  await check()
  await check()
  assert.equal(reads(), 5)
  writeMac(macPreferences, 'dark')
  rmSync(join(storage, 'CURRENT'))
  mkdirSync(join(storage, 'CURRENT'))
  await check()
  await check()
  assert.equal(reads(), 7)
})

test('a second try after a file was not readable for a moment', async (t) => {
  const { app, check, desktop, theme, logs } = await openWatch(t)
  desktop({ theme: 'iris', mode: 'dark' })
  const broken = join(app.home, 'broken')
  mkdirSync(join(broken, 'CURRENT'), { recursive: true })
  atRead(app.config, 't3DesktopStorage', () => broken)
  await check()
  assert.deepEqual(theme(), fixed('t3-code', 'light'))
  assert.deepEqual(logs[0], ['theme.unreadable', { code: 'io' }])
  await check()
  assert.deepEqual(theme(), fixed('iris', 'dark'))
})

test('a storage that changes during the read is read again', async (t) => {
  const { app, check, desktop, theme, events } = await openWatch(t)
  desktop({ theme: 'grove', mode: 'dark' })
  await check()
  desktop({ theme: 'ocean', mode: 'dark' })
  // The new file has the same content, as after a compaction.
  atRead(app.config, 'macPreferences', () => desktop({ theme: 'ocean', mode: 'dark' }))
  await check()
  assert.deepEqual(theme(), fixed('grove', 'dark'))
  assert.equal(events.length, 1)
  await check()
  assert.deepEqual(theme(), fixed('ocean', 'dark'))
})

test('one check at a time', async (t) => {
  const { check, desktop, events, reads } = await openWatch(t)
  desktop({ theme: 'grove' })
  await Promise.all([check(), check(), check()])
  assert.equal(reads(), 1)
  assert.equal(events.length, 1)
})

test('a damaged or removed storage keeps the last theme of the desktop app', async (t) => {
  const { check, desktop, environment, restart, theme, storage, logs } = await openWatch(t)
  environment({ defaultTheme: 'ember', defaultAppearance: 'dark' })
  desktop({ theme: 'iris', mode: 'dark' })
  await check()
  const damage = join(storage, 'MANIFEST-000001')
  appendFileSync(damage, Buffer.alloc(20))
  await check()
  appendFileSync(damage, Buffer.alloc(20))
  await check()
  assert.deepEqual(theme(), fixed('iris', 'dark'))
  // No theme key.
  desktop({})
  await check()
  assert.deepEqual(theme(), fixed('iris', 'dark'))
  rmSync(storage, { recursive: true })
  await check()
  await check()
  restart()
  await check()
  assert.deepEqual(theme(), fixed('iris', 'dark'))
  assert.deepEqual(logs.map(([event, fields]) => [event, ...Object.values(fields)].join(' ')), [
    'theme.changed desktop',
    'theme.unreadable damaged',
    'theme.unreadable missing',
    'theme.unreadable missing',
  ])
})

test('the environment is the second source', async (t) => {
  const { app, check, desktop, environment, environmentTheme, theme } = await openWatch(t)
  environment({ defaultTheme: 'ember', defaultAppearance: 'dark' })
  await check()
  assert.deepEqual(theme(), fixed('ember', 'dark'))
  environment({ defaultTheme: 'studio', defaultAppearance: 'dark' })
  await check()
  assert.deepEqual(theme(), fixed('t3-code', 'dark'))
  environmentTheme('studio', { name: 'Studio', appearance: 'dark', colors: { canvas: '#101820' }, css: PRIVATE_TEXT })
  await check()
  assert.equal(theme().light.colors.bg, '#101820')
  environment({ somethingElse: PRIVATE_TEXT })
  await check()
  assert.equal(savedValue(app, 't3Theme'), null)
  assert.deepEqual(theme(), fixed('t3-code', 'light'))
  environment({ defaultTheme: 'ember' })
  desktop({ theme: 'iris', mode: 'dark' })
  await check()
  assert.deepEqual(theme(), fixed('iris', 'dark'))
})

test('a saved theme of another version of the board counts as missing', async (t) => {
  const { app, theme } = await openWatch(t)
  const { light, dark } = PALETTES.iris
  const lists = Object.fromEntries(Object.entries(dark).map(([role, color]) => [role, [color]]))
  const wrong = [
    { source: 'desktop', theme: { mode: 'dark', light, dark: lists } },
    { source: 'other', theme: { mode: 'dark', light, dark } },
    { theme: { mode: 'dark', light, dark } },
    { source: 'desktop', theme: { mode: ['dark'], light, dark } },
  ].map((value) => JSON.stringify(value))
  for (const value of [...wrong, '{', 'null', '{"theme":{"mode":"dark"}}', '{"theme":{"mode":"dark","light":{},"dark":{}}}']) {
    app.db.run("INSERT INTO settings VALUES ('t3Theme', ?) ON CONFLICT DO UPDATE SET value = excluded.value", value)
    assert.deepEqual(theme(), following('t3-code'), value)
  }
})

test('a check never throws', async (t) => {
  const { app, check, desktop, logs, restart } = await openWatch(t)
  desktop({ theme: 'iris' })
  app.db.close()
  await check()
  assert.deepEqual(logs, [['theme.unreadable', { code: 'unknown' }]])
  app.log = () => {
    throw new Error('No space left on device')
  }
  restart()
  writeFileSync(join(app.config.t3DesktopStorage, 'CURRENT'), 'damaged')
  await check()
})

/* With a real server */

/** The topics of all changes from now on. */
async function listenToChanges(t: TestContext, board: Board): Promise<() => string[]> {
  let received = ''
  const request = get({ host: '127.0.0.1', port: board.port, path: '/api/events', agent: false })
  t.after(() => request.destroy())
  request.on('error', () => {})
  request.on('response', (response) => {
    response.on('error', () => {})
    response.on('data', (chunk: Buffer) => (received += chunk.toString()))
  })
  await waitFor('events', () => received.includes('connected'))
  return () => [...received.matchAll(/^data: (.*)$/gm)].flatMap((match) => (JSON.parse(match[1]!) as ChangeEvent).topics)
}

const text = async (board: Board, path: string) => (await board.webRaw('GET', path)).body.toString('utf8')

async function checkPages(board: Board, theme: BoardTheme): Promise<void> {
  assert.deepEqual((await board.state()).theme, theme)
  for (const path of ['/', '/b/DEMO', '/b/DEMO/3-web', '/t/DEMO-1', '/index.html']) {
    const response = await board.webRaw('GET', path)
    assert.equal(response.status, 200, path)
    const page = response.body.toString('utf8')
    assert.ok(page.includes(`${themeHead(theme)}</head>`), path)
    assert.equal(page.match(/theme-color/g)!.length, 2)
  }
  const manifest = JSON.parse(await text(board, '/manifest.webmanifest'))
  assert.deepEqual([manifest.background_color, manifest.theme_color], Array(2).fill(theme.light.colors.bg))
  assert.equal(manifest.name, 'T3 Kanban')
}

const shows = (board: Board, what: string, theme: BoardTheme) =>
  waitFor(what, async () => JSON.stringify((await board.state()).theme) === JSON.stringify(theme))

test('the theme of T3 Code reaches the state, the page, the manifest and open boards', async (t) => {
  const board = await Board.create(t, { timing: { themeCheckMs: 100 } })
  const storage = join(board.home, 't3-desktop')
  await checkPages(board, following('t3-code'))
  const head = await board.webRaw('HEAD', '/')
  const page = await board.webRaw('GET', '/')
  assert.deepEqual([head.status, head.body.length], [200, 0])
  for (const name of ['content-type', 'cache-control', 'content-security-policy', 'x-frame-options']) {
    assert.ok(page.headers[name])
    assert.equal(head.headers[name], page.headers[name])
  }

  const topics = await listenToChanges(t, board)
  const iris = desktopChanges({ theme: 'iris', mode: 'dark', ownThemes: [{ id: 'x', label: PRIVATE_TEXT }] })
  writeDesktop(storage, { theme: 'iris', mode: 'dark' })
  await waitFor('event', () => topics().includes('theme'))
  await checkPages(board, fixed('iris', 'dark'))
  const count = topics().length
  // T3 Code writes to the end of its log.
  const next = { sequence: 200, changes: desktopChanges({ theme: 't3-chat' }) }
  writeFileSync(join(storage, logName(5)), logFile([batch({ sequence: 100, changes: iris }), batch(next)]))
  await waitFor('second event', () => topics().length > count)
  await checkPages(board, fixed('t3-chat', 'dark'))

  writeFileSync(join(storage, 'CURRENT'), PRIVATE_TEXT)
  const log = () => readFileSync(join(board.home, 'logs/server.log'), 'utf8')
  await waitFor('log', () => log().includes('code="damaged"'))
  await board.kill('SIGTERM')
  rmSync(storage, { recursive: true })
  await board.start()
  await checkPages(board, fixed('t3-chat', 'dark'))

  // Nothing else of the storage is anywhere.
  assert.match(log(), /theme\.changed source="desktop"\n/)
  assert.match(log(), /theme\.unreadable code="damaged"\n/)
  const files = readdirSync(board.home).filter((name) => name.startsWith('kanban.db'))
  for (const file of [...files, 'logs/server.log']) {
    assert.ok(!readFileSync(join(board.home, file)).includes(PRIVATE_TEXT), file)
  }
  for (const path of ['/', '/api/state', '/api/settings']) assert.ok(!(await text(board, path)).includes(PRIVATE_TEXT))
})

test('the settings for the theme', async (t) => {
  const board = await Board.create(t, { timing: { themeCheckMs: 100 } })
  writeMac(join(board.home, 'mac.plist'), 'dark')
  await shows(board, 'the appearance of the Mac', fixed('t3-code', 'dark'))
  const save = (change: object) => board.web<Settings>('PUT', '/api/settings', change)
  const first = {
    archiveDoneDays: 7, theme: 't3', appearance: 't3', tokenSaver: 'off',
    tokenSaverAuto: { aheadOn: 10, aheadOff: 5, urgentLeft: 15 }, tokenSaverState: { isOn: false, accounts: [] },
  }
  assert.deepEqual(await board.web('GET', '/api/settings'), first)
  const topics = await listenToChanges(t, board)
  assert.deepEqual(await save({ theme: 'ocean' }), { ...first, theme: 'ocean' })
  await waitFor('event', () => topics().includes('theme') && topics().includes('settings'))
  await checkPages(board, fixed('ocean', 'dark'))
  assert.deepEqual(await save({ appearance: 'system' }), { ...first, theme: 'ocean', appearance: 'system' })
  await checkPages(board, following('ocean'))
  const last = { ...first, archiveDoneDays: 30, theme: 't3-chat', appearance: 'light' }
  assert.deepEqual(await save(last), last)
  await checkPages(board, fixed('t3-chat', 'light'))
  // An older page knows only this one.
  const themes = topics().filter((topic) => topic === 'theme').length
  assert.deepEqual(await save({ archiveDoneDays: null }), { ...last, archiveDoneDays: null })

  for (const wrong of [
    {}, { colour: 'red' }, { theme: 'none' }, { theme: null }, { theme: '__proto__' }, { theme: 'system' },
    { appearance: 'blue' }, { appearance: 5 }, { theme: 'iris', appearance: 'blue' }, { theme: 'iris', archiveDoneDays: 0 },
  ]) {
    const response = await board.webRaw('PUT', '/api/settings', wrong)
    assert.equal(response.status, 400, JSON.stringify(wrong))
    assert.equal(errorOf(response).code, 'bad_request')
  }
  assert.deepEqual(await board.web('GET', '/api/settings'), { ...last, archiveDoneDays: null })
  assert.equal(topics().filter((topic) => topic === 'theme').length, themes)
  for (const path of ['/api/settings', '/agent/settings', '/agent/theme']) {
    assert.equal((await board.agentRaw('agent-1', 'PUT', path, { theme: 'iris' })).status, 404)
  }
})

test('no test reads the storage of the user', async (t) => {
  const { config } = loadConfig(temporaryFolder(t))
  assert.ok(config.t3Caches.endsWith('/.t3/caches'))
  assert.ok(config.t3DesktopStorage.endsWith('/Library/Application Support/t3code-v2/Local Storage/leveldb'))
  assert.ok(config.macPreferences.endsWith('/Library/Preferences/.GlobalPreferences.plist'))
  const board = await Board.create(t)
  const used = loadConfig(board.home).config
  for (const path of [used.t3Caches, used.t3DesktopStorage, used.macPreferences, dirname(used.t3Database)]) {
    assert.ok(path.startsWith(`${board.home}/`), path)
  }
  assert.ok(!existsSync(used.t3DesktopStorage))
})
