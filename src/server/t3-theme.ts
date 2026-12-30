import { join } from 'node:path'
import { mix, parseColor, toHex, type Rgb } from './colors.ts'
import { readLatest, readSmallFile } from './leveldb.ts'
import { deriveColors, PALETTES, rgb, ROLES, type Palette } from './t3-palettes.ts'

/** The theme that T3 Code shows on this Mac. A theme of the user is untrusted: only its literal colors count. */

export type Appearance = 'light' | 'dark'
export type Mode = Appearance | 'system'

/** What T3 Code shows if the device is, or the user wants, light or dark. A theme with one appearance has it in both. */
export interface T3Theme {
  mode: Mode
  light: Palette
  dark: Palette
}

/** A theme that is not built in. */
interface OwnTheme {
  id: string
  appearance: Appearance
  palettes: Partial<Record<Appearance, Palette>>
}

interface Choice {
  theme: string | null
  mode: Mode | null
  followSystem: boolean | null
  /** Each one replaces the theme for one appearance. */
  halves: Partial<Record<Appearance, string>>
  themes: OwnTheme[]
}

type Fields = Record<string, unknown>

const MAX_VALUE_BYTES = 8 * 1024 * 1024
const MAX_FILE_BYTES = 1024 * 1024
const APPEARANCES = ['light', 'dark'] as const
const STOCK = 't3-code'
/** These ids show the stock look. */
const MODES = ['system', 'light', 'dark'] as const
const OLD_IDS = new Map([
  ['t3-chat-dark', 't3-chat'],
  ['t3-grove', 'grove'],
  ['t3-ocean', 'ocean'],
  ['t3-ember', 'ember'],
  ['t3-iris', 'iris'],
])

/* The choice in the desktop app */

const KEYS = {
  theme: 't3code:theme',
  mode: 't3code:theme-appearance-mode',
  followSystem: 't3code:theme-follow-system',
  halves: 't3code:theme-halves:v1',
  ownThemes: 't3code:themes:v1',
  environmentThemes: 't3code:environment-themes:v1',
}

/** Null if the user chose nothing there. Throws a LevelDbError if the storage cannot be read. */
export async function readDesktopTheme(folder: string): Promise<T3Theme | null> {
  const storageKey = (name: string) => `_t3code://app\0\x01${name}`
  const values = await readLatest(folder, Object.values(KEYS).map(storageKey))
  const text = (name: string) => storedText(values.get(storageKey(name)))
  const list = (name: string) => {
    const value = parseJson(text(name))
    return Array.isArray(value) ? (value as unknown[]) : []
  }
  const theme = text(KEYS.theme)
  const mode = text(KEYS.mode)
  const halves = parseJson(text(KEYS.halves))
  if (theme === null && mode === null && !isObject(halves)) return null

  const choice = { theme, mode: asMode(mode), halves: readHalves(halves) }
  const ids = [theme, ...Object.values(choice.halves)]
  const themes = [...list(KEYS.ownThemes), ...list(KEYS.environmentThemes)]
    .filter((item) => isObject(item) && ids.some((id) => id === item.id))
    .flatMap((item) => readOwnTheme(item as Fields) ?? [])
  const follow = text(KEYS.followSystem)
  return resolveTheme({ ...choice, themes, followSystem: follow === 'true' ? true : follow === 'false' ? false : null })
}

/** The first byte names the encoding. */
function storedText(value: Buffer | undefined): string | null {
  if (!value || value.length > MAX_VALUE_BYTES) return null
  if (value[0] === 1) return value.toString('latin1', 1)
  return value[0] === 0 ? value.toString('utf16le', 1) : null
}

function readHalves(value: unknown): Choice['halves'] {
  const halves: Choice['halves'] = {}
  if (!isObject(value)) return halves
  for (const appearance of APPEARANCES) {
    const id = value[appearance]
    if (typeof id === 'string') halves[appearance] = id
  }
  return halves
}

function readOwnTheme(theme: Fields): OwnTheme | null {
  const { id, label, colors, variants } = theme
  const appearance = asAppearance(theme.appearance)
  if (typeof id !== 'string' || !isOwnId(id) || !isName(label) || !appearance || !isObject(colors)) return null
  const palettes = { [appearance]: ownPalette(PALETTES['t3-chat'][appearance], colors) }
  if (variants === undefined) return { id, appearance, palettes }
  const other = otherOf(appearance)
  if (!isObject(variants) || !Object.keys(variants).every(asAppearance)) return null
  const variant = variants[other]
  if (!isObject(variant)) return null
  return { id, appearance, palettes: { ...palettes, [other]: ownPalette(PALETTES['t3-chat'][other], variant) } }
}

/* The theme of the environment */

/** The folder is the one with the database of T3 Code. Null if it has no default theme and no default appearance. */
export async function readEnvironmentTheme(folder: string): Promise<T3Theme | null> {
  const settings = await readJsonFile(join(folder, 'settings.json'))
  const theme = typeof settings?.defaultTheme === 'string' && settings.defaultTheme !== '' ? settings.defaultTheme : null
  const mode = asMode(settings?.defaultAppearance)
  if (theme === null && mode === null) return null
  // The check of the id comes first, so that the path cannot leave the folder.
  const file = theme !== null && isOwnId(theme) ? await readJsonFile(join(folder, 'themes', `${theme}.json`)) : null
  const published = file && readPublishedTheme(theme!, file)
  return resolveTheme({
    theme,
    mode: mode ?? 'system',
    followSystem: null,
    halves: {},
    themes: published ? [published] : [],
  })
}

function readPublishedTheme(id: string, theme: Fields): OwnTheme | null {
  const appearance = asAppearance(theme.appearance)
  if (!isName(theme.name) || !appearance) return null
  const other = otherOf(appearance)
  const canvas = parseColor(theme.canvas)
  const accent = parseColor(theme.accent)
  const derived =
    canvas?.alpha === 1 && accent ? deriveColors(canvas.color, mix(canvas.color, accent.color, accent.alpha)) : null
  const colors = isObject(theme.colors) ? theme.colors : {}
  const variant = isObject(theme.variants) ? theme.variants[other] : undefined
  if (!derived && !hasColor(colors) && !hasColor(variant)) return null
  const palettes: OwnTheme['palettes'] = {
    [appearance]: ownPalette(derived ?? PALETTES['t3-chat'][appearance], colors),
  }
  if (isObject(variant)) palettes[other] = ownPalette(PALETTES['t3-chat'][other], variant)
  return { id, appearance, palettes }
}

function hasColor(colors: unknown): boolean {
  return isObject(colors) && ROLES.some((role) => parseColor(colors[role]))
}

async function readJsonFile(path: string): Promise<Fields | null> {
  try {
    const value = parseJson((await readSmallFile(path, MAX_FILE_BYTES)).toString('utf8'))
    return isObject(value) ? value : null
  } catch {
    return null
  }
}

/* The rules of T3 Code */

export function resolveTheme({ theme, mode, followSystem, halves, themes }: Choice): T3Theme {
  /** Null for an id that nobody knows. */
  const palettesOf = (id: string | undefined): OwnTheme['palettes'] | null => {
    const name = currentId(id ?? '')
    const known = themes.find((candidate) => candidate.id === name)
    if (known) return known.palettes
    if (name === STOCK || isMode(name)) return PALETTES[STOCK]
    return isBuiltIn(name) ? PALETTES[name] : null
  }
  const id = theme !== null && palettesOf(theme) ? theme : 'system'
  const main = palettesOf(id)!
  const half = (appearance: Appearance) => palettesOf(halves[appearance])?.[appearance]
  const look = (wanted: Appearance) => {
    const shown = half(wanted) || main[wanted] ? wanted : otherOf(wanted)
    return half(shown) ?? main[shown]!
  }
  return { mode: mode ?? defaultMode(id, followSystem, themes), light: look('light'), dark: look('dark') }
}

/** For a user who chose a theme, but no mode. */
function defaultMode(id: string, followSystem: boolean | null, themes: OwnTheme[]): Mode {
  if (followSystem) return 'system'
  if (id === 't3-chat-dark') return 'dark'
  if (id === 'light' || id === 'dark') return id
  const known = themes.find((candidate) => candidate.id === id)
  if (known) return known.appearance
  if (id === 'system' || id === STOCK) return followSystem === false ? 'light' : 'system'
  return 'light'
}

function currentId(id: string): string {
  return OLD_IDS.get(id) ?? id
}

/** The stock look is no theme in T3 Code, so an own theme can have its id. */
function isBuiltIn(id: string): id is keyof typeof PALETTES {
  return id !== STOCK && Object.hasOwn(PALETTES, id)
}

function isOwnId(id: string): boolean {
  return /^[a-z0-9][a-z0-9-]{0,47}$/.test(id) && !isMode(id) && !isBuiltIn(id) && !OLD_IDS.has(id)
}

/** The start palette with each color that is valid. */
function ownPalette(start: Palette, colors: Fields): Palette {
  const read = (role: string) => parseColor(colors[role])
  const canvas = read('canvas')
  const background: Rgb = canvas?.alpha === 1 ? canvas.color : rgb(start.canvas)
  const palette = { ...start, canvas: toHex(background) }
  for (const role of ROLES) {
    const color = role === 'canvas' ? null : read(role)
    if (color) palette[role] = toHex(mix(background, color.color, color.alpha))
  }
  return palette
}

/* Untrusted values */

function isObject(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseJson(text: string | null): unknown {
  try {
    return text === null ? null : JSON.parse(text)
  } catch {
    return null
  }
}

function isMode(value: unknown): value is Mode {
  return MODES.some((mode) => mode === value)
}

function asMode(value: unknown): Mode | null {
  return isMode(value) ? value : null
}

function asAppearance(value: unknown): Appearance | null {
  return APPEARANCES.find((appearance) => appearance === value) ?? null
}

function otherOf(appearance: Appearance): Appearance {
  return appearance === 'light' ? 'dark' : 'light'
}

function isName(value: unknown): boolean {
  return typeof value === 'string' && value.trim() !== '' && value.trim().length <= 48
}
