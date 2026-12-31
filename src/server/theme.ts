import { readdir, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { BoardTheme } from '../shared/theme.ts'
import type { App } from './app.ts'
import { boardColors } from './board-colors.ts'
import type { Config } from './config.ts'
import type { Db } from './db.ts'
import { LevelDbError, type LevelDbCode } from './leveldb.ts'
import { readMacAppearance } from './mac.ts'
import { getSettings, saveValue, savedValue } from './settings.ts'
import { PALETTES, ROLES, type Palette } from './t3-palettes.ts'
import { isMode, readDesktopTheme, readEnvironmentTheme, type Mode, type T3Theme } from './t3-theme.ts'

/** The looks of the board. The database has the last known theme of T3 Code, so nothing waits for T3 Code. */

const T3_THEME = 't3Theme'
const MAC_APPEARANCE = 'macAppearance'
const MAX_THEME_FILES = 100

interface SavedTheme {
  source: 'desktop' | 'environment'
  theme: T3Theme
}

/** The last result for each database, because each state request needs it. */
const looks = new WeakMap<Db, { input: string; theme: BoardTheme }>()

export function boardTheme(app: App): BoardTheme {
  const { theme, appearance } = getSettings(app)
  const saved = savedValue(app, T3_THEME)
  const mac = savedValue(app, MAC_APPEARANCE)
  const input = JSON.stringify([theme, appearance, saved, mac])
  const last = looks.get(app.db)
  if (last?.input === input) return last.theme

  const t3 = parseSavedTheme(saved)?.theme ?? { ...PALETTES['t3-code'], mode: 'system' as const }
  const palettes = theme === 't3' ? t3 : PALETTES[theme]
  let mode: Mode = appearance === 't3' ? t3.mode : appearance
  if (appearance === 't3' && mode === 'system' && (mac === 'light' || mac === 'dark')) mode = mac
  const result = {
    light: boardColors(palettes[mode === 'dark' ? 'dark' : 'light']),
    dark: boardColors(palettes[mode === 'light' ? 'light' : 'dark']),
  }
  looks.set(app.db, { input, theme: result })
  return result
}

/** Null also for a text of another version of the board. */
function parseSavedTheme(text: string | null): SavedTheme | null {
  if (text === null) return null
  try {
    const { source, theme } = JSON.parse(text) as SavedTheme
    const isKnown = (source === 'desktop' || source === 'environment') && isMode(theme.mode)
    return isKnown && isPalette(theme.light) && isPalette(theme.dark) ? { source, theme } : null
  } catch {
    return null
  }
}

function isPalette(palette: Palette): boolean {
  return ROLES.every((role) => typeof palette[role] === 'string' && /^#[0-9a-f]{6}$/.test(palette[role]))
}

export interface ThemeWatch {
  /** Never throws. */
  check(): Promise<void>
}

/** Reads the theme of T3 Code and the appearance of the Mac after a change of their files. */
export function createThemeWatch(app: App, readStorage = readDesktopTheme): ThemeWatch {
  let isChecking = false
  let lastSignature = ''
  let lastProblem: string | null = null

  /** Null if there is no theme key. The code is only logged when it is new. */
  async function readDesktop(): Promise<{ theme: T3Theme | null; problem: LevelDbCode | null }> {
    try {
      return { theme: await readStorage(app.config.t3DesktopStorage), problem: null }
    } catch (error) {
      if (error instanceof LevelDbError) return { theme: null, problem: error.code }
      throw error
    }
  }

  function report(problem: string | null): void {
    if (problem !== null && problem !== lastProblem) app.log('warn', 'theme.unreadable', { code: problem })
    lastProblem = problem
  }

  function reportUnknown(): void {
    try {
      report('unknown')
    } catch {
      // The log can fail too, for example if the disk is full.
    }
  }

  async function readAll(): Promise<void> {
    const signature = await signatureOf(app.config)
    if (signature === lastSignature) return
    const mac = await readMacAppearance(app.config.macPreferences)
    const { theme, problem } = await readDesktop()
    const environment = theme ? null : await readEnvironmentTheme(dirname(app.config.t3Database))
    // T3 Code wrote during the read, so the answer can be old. The next check reads again.
    if ((await signatureOf(app.config)) !== signature) return
    report(problem)
    save(app, mac, theme, environment)
    // A missing file is an answer too, because the signature changes when it appears.
    const isMacRead = mac !== null || (await isMissing(app.config.macPreferences))
    if (isMacRead && problem !== 'io') lastSignature = signature
  }

  return {
    async check() {
      if (isChecking) return
      isChecking = true
      try {
        await readAll()
      } catch {
        reportUnknown()
      } finally {
        isChecking = false
      }
    },
  }
}

function save(app: App, mac: 'light' | 'dark' | null, desktop: T3Theme | null, environment: T3Theme | null): void {
  app.db.tx(() => {
    const before = parseSavedTheme(savedValue(app, T3_THEME))
    let next: SavedTheme | null = before
    if (desktop) next = { source: 'desktop', theme: desktop }
    else if (before?.source !== 'desktop') next = environment && { source: 'environment', theme: environment }
    const isNewTheme = saveValue(app, T3_THEME, next && JSON.stringify(next))
    const isNewAppearance = mac !== null && saveValue(app, MAC_APPEARANCE, mac)
    if (!isNewTheme && !isNewAppearance) return
    app.db.changed('theme')
    app.log('info', 'theme.changed', { source: next?.source ?? 'none' })
  })
}

/** Another text means that one of the files changed. */
async function signatureOf(config: Config): Promise<string> {
  const storage = config.t3DesktopStorage
  const t3Folder = dirname(config.t3Database)
  const themes = (await namesIn(join(t3Folder, 'themes'))).filter((name) => name.endsWith('.json'))
  const files = [
    ...(await namesIn(storage))
      .filter((name) => name === 'CURRENT' || name.startsWith('MANIFEST-') || name.endsWith('.log'))
      .map((name) => join(storage, name)),
    join(t3Folder, 'settings.json'),
    ...themes.slice(0, MAX_THEME_FILES).map((name) => join(t3Folder, 'themes', name)),
    config.macPreferences,
  ]
  return (await Promise.all(files.map(describeFile))).join('\n')
}

async function namesIn(folder: string): Promise<string[]> {
  return (await readdir(folder).catch(() => [])).sort()
}

async function isMissing(path: string): Promise<boolean> {
  return stat(path).then(
    () => false,
    (error: NodeJS.ErrnoException) => error.code === 'ENOENT',
  )
}

async function describeFile(path: string): Promise<string> {
  const stats = await stat(path, { bigint: true }).catch(() => null)
  return stats ? [path, stats.size, stats.mtimeNs, stats.ctimeNs, stats.ino].join(' ') : `${path} -`
}
