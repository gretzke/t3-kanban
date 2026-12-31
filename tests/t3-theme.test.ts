import assert from 'node:assert/strict'
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { contrast, parseColor, toHex } from '../src/server/colors.ts'
import { LevelDbError } from '../src/server/leveldb.ts'
import { deriveColors, PALETTES, rgb, ROLES } from '../src/server/t3-palettes.ts'
import { findOwnThemes, readDesktopTheme, readEnvironmentTheme, type T3Theme } from '../src/server/t3-theme.ts'
import { temporaryFolder } from './harness.ts'
import { storageKey, storedText, writeDesktop, writeStorage, type DesktopValues } from './leveldb-files.ts'

const STOCK = PALETTES['t3-code']
const CHAT = PALETTES['t3-chat']

async function desktop(t: TestContext, values: DesktopValues): Promise<T3Theme | null> {
  const folder = join(temporaryFolder(t), 'leveldb')
  writeDesktop(folder, values)
  return readDesktopTheme(folder)
}

async function environment(t: TestContext, settings: unknown, themes: Record<string, unknown> = {}) {
  const folder = temporaryFolder(t)
  mkdirSync(join(folder, 'themes'))
  if (settings !== undefined) writeFileSync(join(folder, 'settings.json'), JSON.stringify(settings))
  for (const [id, theme] of Object.entries(themes)) {
    writeFileSync(join(folder, 'themes', `${id}.json`), typeof theme === 'string' ? theme : JSON.stringify(theme))
  }
  return readEnvironmentTheme(folder)
}

const builtIn = (mode: T3Theme['mode'], light: keyof typeof PALETTES, dark = light): T3Theme => ({
  mode,
  light: PALETTES[light].light,
  dark: PALETTES[dark].dark,
})

/** A valid own theme with one appearance. */
const night = { id: 'night', label: 'Night', appearance: 'dark', colors: { canvas: '#101010', accent: '#ff0000' } }
const nightDark = { ...CHAT.dark, canvas: '#101010', accent: '#ff0000' }
const both = { ...night, id: 'both', variants: { light: { canvas: '#fafafa' } } }

test('the theme and the mode of the desktop app', async (t) => {
  const cases: [DesktopValues, T3Theme | null][] = [
    [{}, null],
    [{ followSystem: 'true' }, null],
    [{ ownThemes: [night] }, null],
    [{ halves: 'no json' }, null],
    [{ halves: [] }, null],
    [{ theme: 'iris' }, builtIn('light', 'iris')],
    [{ theme: 'iris', mode: 'dark' }, builtIn('dark', 'iris')],
    [{ theme: 'iris', mode: 'system' }, builtIn('system', 'iris')],
    [{ theme: 'iris', mode: 'light', followSystem: 'true' }, builtIn('light', 'iris')],
    [{ theme: 'iris', followSystem: 'true' }, builtIn('system', 'iris')],
    [{ theme: 'iris', followSystem: 'false' }, builtIn('light', 'iris')],
    [{ theme: 'iris', mode: 'blue' }, builtIn('light', 'iris')],
    [{ mode: 'dark' }, builtIn('dark', 't3-code')],
    // Old ids
    [{ theme: 't3-chat-dark' }, builtIn('dark', 't3-chat')],
    [{ theme: 't3-chat-dark', mode: 'light' }, builtIn('light', 't3-chat')],
    [{ theme: 't3-chat-dark', followSystem: 'true' }, builtIn('system', 't3-chat')],
    [{ theme: 't3-grove' }, builtIn('light', 'grove')],
    [{ theme: 't3-ocean' }, builtIn('light', 'ocean')],
    [{ theme: 't3-ember' }, builtIn('light', 'ember')],
    [{ theme: 't3-iris' }, builtIn('light', 'iris')],
    // The stock look
    [{ theme: 'system' }, builtIn('system', 't3-code')],
    [{ theme: 'system', followSystem: 'false' }, builtIn('light', 't3-code')],
    [{ theme: 'light' }, builtIn('light', 't3-code')],
    [{ theme: 'dark' }, builtIn('dark', 't3-code')],
    [{ theme: 'dark', followSystem: 'false' }, builtIn('dark', 't3-code')],
    [{ theme: 'dark', followSystem: 'true' }, builtIn('system', 't3-code')],
    [{ theme: 't3-code', mode: 'dark' }, builtIn('dark', 't3-code')],
    [{ theme: 't3-code' }, builtIn('system', 't3-code')],
    // Ids that nobody knows
    [{ theme: 'deleted' }, builtIn('system', 't3-code')],
    [{ theme: 'deleted', followSystem: 'false' }, builtIn('light', 't3-code')],
    [{ theme: '__proto__', mode: 'dark' }, builtIn('dark', 't3-code')],
    [{ theme: 'constructor' }, builtIn('system', 't3-code')],
    [{ theme: '' }, builtIn('system', 't3-code')],
  ]
  for (const [values, theme] of cases) assert.deepEqual(await desktop(t, values), theme, JSON.stringify(values))
})

test('halves replace the theme for one appearance', async (t) => {
  const cases: [DesktopValues, T3Theme][] = [
    [{ theme: 'iris', mode: 'dark', halves: { dark: 't3-chat' } }, builtIn('dark', 'iris', 't3-chat')],
    [{ theme: 'iris', halves: { light: 'grove', dark: 'ember' } }, builtIn('light', 'grove', 'ember')],
    [{ halves: { dark: 'ocean' } }, builtIn('system', 't3-code', 'ocean')],
    [{ theme: 'iris', halves: { dark: 'deleted' } }, builtIn('light', 'iris')],
    [{ theme: 'iris', halves: { dark: 5, light: null } }, builtIn('light', 'iris')],
    [{ theme: 'iris', halves: { dark: 't3-grove' } }, builtIn('light', 'iris', 'grove')],
    [{ theme: 'iris', halves: { dark: 't3-chat-dark' } }, builtIn('light', 'iris', 't3-chat')],
    // The stock look is no theme, so it cannot be a half.
    ...['t3-code', 'system', 'light', 'dark'].map((dark): [DesktopValues, T3Theme] => [
      { theme: 'iris', halves: { dark } },
      builtIn('light', 'iris'),
    ]),
    [
      { theme: 'iris', halves: { dark: 't3-code' }, ownThemes: [{ ...night, id: 't3-code' }] },
      { mode: 'light', light: PALETTES.iris.light, dark: nightDark },
    ],
    [
      { theme: 'night', halves: { light: 'grove' }, ownThemes: [night] },
      { mode: 'dark', light: PALETTES.grove.light, dark: nightDark },
    ],
    // Night has no light colors, so this half does not count.
    [{ theme: 'iris', halves: { light: 'night' }, ownThemes: [night] }, builtIn('light', 'iris')],
  ]
  for (const [values, theme] of cases) assert.deepEqual(await desktop(t, values), theme, JSON.stringify(values))

  const day = { id: 'day', label: 'Day', appearance: 'light', colors: {} }
  const shown = await desktop(t, { theme: 'day', mode: 'dark', halves: { light: 'grove' }, ownThemes: [day] })
  assert.deepEqual(shown, { mode: 'dark', light: PALETTES.grove.light, dark: PALETTES.grove.light })
})

test('own themes', async (t) => {
  const theme = (values: DesktopValues) => desktop(t, values)
  assert.deepEqual(await theme({ theme: 'night', ownThemes: [night] }), { mode: 'dark', light: nightDark, dark: nightDark })
  assert.deepEqual(await theme({ theme: 'both', ownThemes: [night, both] }), {
    mode: 'dark',
    light: { ...CHAT.light, canvas: '#fafafa' },
    dark: nightDark,
  })
  const second = { ...night, colors: { canvas: '#202020' } }
  const first = await theme({ theme: 'night', ownThemes: [{ ...night, label: ' ' }, second], environmentThemes: [night] })
  assert.equal(first!.dark.canvas, '#202020')
  assert.equal((await theme({ theme: 'night', environmentThemes: [night] }))!.dark.canvas, '#101010')
  assert.equal((await theme({ theme: 't3-code', ownThemes: [{ ...night, id: 't3-code' }] }))!.dark.canvas, '#101010')
  assert.deepEqual(await theme({ theme: 'iris', ownThemes: [{ ...night, id: 'iris' }] }), builtIn('light', 'iris'))

  for (const variants of [{}, { dark: {} }, { dark: { canvas: '#333333' } }, { dark: 5 }]) {
    const one = await theme({ theme: 'night', ownThemes: [{ ...night, variants }] })
    assert.deepEqual(one, { mode: 'dark', light: nightDark, dark: nightDark }, JSON.stringify(variants))
  }

  const invalid: Record<string, unknown>[] = [
    { id: 'Night' }, { id: 'a'.repeat(49) }, { id: '../night' }, { id: 'system' }, { id: 't3-iris' }, { id: 5 },
    { label: '' }, { label: 'x'.repeat(49) }, { label: 5 }, { label: undefined },
    { appearance: 'system' }, { appearance: undefined },
    { colors: undefined }, { colors: [] }, { colors: null },
    { variants: { light: [] } }, { variants: { light: null } }, { variants: { light: {}, blue: {} } }, { variants: { blue: {} } },
    { variants: [] },
  ]
  for (const change of invalid) {
    const item = { ...night, ...change }
    const id = typeof item.id === 'string' ? item.id : 'night'
    const found = await theme({ theme: id, mode: 'dark', ownThemes: [item] })
    assert.notEqual(found!.dark.canvas, '#101010', JSON.stringify(change))
  }
  for (const ownThemes of ['[', {}, null, 'text', [null, 5, 'night', []]]) {
    assert.deepEqual(await theme({ theme: 'night', ownThemes }), builtIn('system', 't3-code'))
  }
})

test('only the first valid own theme with an id is converted', () => {
  let converted = 0
  const counted = (theme: object) => ({
    ...theme,
    get colors() {
      converted++
      return night.colors
    },
  })
  const list = [null, { ...night, label: '' }, night, ...Array(1000).fill(counted(night)), both, counted(both)]
  assert.deepEqual(findOwnThemes(list, ['both', 'night', 'night', 'gone']).map(({ id }) => id), ['both', 'night'])
  assert.equal(converted, 0)
})

test('the encodings and the size of a stored value', async (t) => {
  const read = (key: string, value: Buffer) => {
    const folder = join(temporaryFolder(t), 'leveldb')
    writeStorage(folder, { logs: { 5: [{ sequence: 1, changes: [{ key: storageKey(key), value }] }] } })
    return readDesktopTheme(folder)
  }
  assert.deepEqual(await read('t3code:theme', storedText('iris', 'utf16le')), builtIn('light', 'iris'))
  assert.equal(await read('t3code:theme', Buffer.concat([Buffer.from([2]), Buffer.from('iris')])), null)
  assert.equal(await read('t3code:theme', Buffer.alloc(0)), null)
  assert.equal(await read('t3code:theme', Buffer.alloc(8 * 1024 * 1024 + 1, 1)), null)
  assert.equal(await read('other:theme', storedText('iris')), null)
  await assert.rejects(readDesktopTheme(join(temporaryFolder(t), 'none')), LevelDbError)
})

test('literal colors', () => {
  const hex = (value: unknown) => {
    const parsed = parseColor(value)
    return parsed && toHex(parsed.color) + (parsed.alpha === 1 ? '' : ` ${parsed.alpha}`)
  }
  const good: [string, string][] = [
    ['#fff', '#ffffff'], ['#1a2B3c', '#1a2b3c'], [' #000 ', '#000000'], ['#0f08', `#00ff00 ${8 / 15}`],
    ['#ff000080', `#ff0000 ${128 / 255}`], ['black', '#000000'], ['White', '#ffffff'],
    ['rgb(255, 0, 10)', '#ff000a'], ['rgb(255 0 10)', '#ff000a'], ['RGBA(255,0,10,.5)', '#ff000a 0.5'],
    ['rgb(100% 0% 50% / 25%)', '#ff0080 0.25'], ['rgb(none 0 0)', '#000000'], ['rgb(1e2 0 0)', '#640000'],
    ['hsl(120, 100%, 50%)', '#00ff00'], ['hsl(-120deg 100% 50%)', '#0000ff'], ['hsla(480 100 50 / 1)', '#00ff00'],
    ['hsl(0 0% 50%)', '#808080'],
    ['oklch(1 0 0)', '#ffffff'], ['oklch(62.796% 0.25768 29.234)', '#ff0000'], ['oklch(0 none none)', '#000000'],
    ['oklch(55.4% 0.046 257.417deg / 50%)', '#62748e 0.5'],
  ]
  for (const [value, color] of good) assert.equal(hex(value), color, value)
  // Outside of sRGB: the same lightness and hue with less chroma.
  assert.equal(hex('oklch(0.7 0.4 150)'), hex('oklch(0.7 9 150)'))
  assert.match(hex('oklch(0.7 0.4 150)')!, /^#00[a-f0-9]{4}$/)

  const bad = [
    'red', 'transparent', 'currentColor', 'red;}', '#fff;}', '#ff', '#fffff', '#ggg', '#fff #000', 'url(x)', 'var(--x)', '', ' ',
    'rgb(from red r g b)', 'rgb(calc(1) 0 0)', 'rgb(1 2)', 'rgb(1 2 3 4)', 'rgb(1, 2 3)', 'rgb(1,2,3 / 1)', 'rgb(1 2 3', 'rgb(256 0 0)',
    'rgb(-1 0 0)', 'rgb(1deg 0 0)', 'rgb(NaN 0 0)', 'rgb(Infinity 0 0)', 'rgb(1e999 0 0)', 'rgb(1 2 3 / 2)', 'rgb(1 2 3 / -1)',
    'hsl(0 101% 0%)', 'hsl(10% 0% 0%)', 'hsl(1e999 0% 0%)', 'oklch(1.1 0 0)', 'oklch(1 -0.1 0)', 'oklch(0.5, 0.1, 20)',
    'oklch(0.5 1e999 0)', 'oklab(0.5 0 0)', 'color(srgb 1 0 0)', 'hwb(0 0% 0%)', `#fff${' '.repeat(100)}`, `rgb(${'1'.repeat(100)} 0 0)`,
    5, null, undefined, {}, [], ['#fff'], true,
  ]
  for (const value of bad) assert.equal(parseColor(value), null, JSON.stringify(value))
})

test('the colors of an own theme', async (t) => {
  const read = async (colors: unknown) =>
    (await desktop(t, { theme: 'night', ownThemes: [{ ...night, colors, css: 'body{color:red}', background: 'url(x)' }] }))!.dark
  assert.deepEqual(await read({ canvas: 'red;}', text: 'url(x)', accent: 'var(--x)', border: 5, focus: null, surface: 'x'.repeat(200) }), CHAT.dark)
  assert.deepEqual(await read({ sidebar: '#123456', constructor: '#123456' }), CHAT.dark)
  const mixed = await read({ canvas: '#000', text: '#ffffff80', surface: 'rgb(255 0 0 / 0)' })
  assert.deepEqual(mixed, { ...CHAT.dark, canvas: '#000000', text: '#808080', surface: '#000000' })
  assert.equal((await read({ canvas: '#00000080' })).canvas, CHAT.dark.canvas)
  const own = await read({ canvas: '#111111', ['__proto__']: { text: '#222222' } })
  assert.equal(own.text, CHAT.dark.text)
})

test('the default theme of the environment', async (t) => {
  const file = { name: 'Studio', appearance: 'dark', canvas: '#101820', accent: '#40c0a0', colors: { text: '#fefefe' } }
  const derived = { ...deriveColors(rgb('#101820'), rgb('#40c0a0')), text: '#fefefe' }
  assert.equal(await environment(t, undefined), null)
  assert.equal(await environment(t, {}), null)
  assert.equal(await environment(t, { defaultTheme: '', defaultAppearance: '' }), null)
  assert.equal(await environment(t, [1]), null)
  assert.deepEqual(await environment(t, { defaultTheme: 'grove' }), builtIn('system', 'grove'))
  assert.deepEqual(await environment(t, { defaultTheme: 'grove', defaultAppearance: 'dark' }), builtIn('dark', 'grove'))
  assert.deepEqual(await environment(t, { defaultAppearance: 'dark' }), builtIn('dark', 't3-code'))
  assert.deepEqual(await environment(t, { defaultTheme: 'dark' }), builtIn('system', 't3-code'))
  assert.deepEqual(await environment(t, { defaultTheme: 'studio' }, { studio: file }), { mode: 'system', light: derived, dark: derived })

  const withLight = { ...file, variants: { light: { text: '#010203' } } }
  assert.deepEqual(await environment(t, { defaultTheme: 'studio', defaultAppearance: 'light' }, { studio: withLight }), {
    mode: 'light',
    light: { ...CHAT.light, text: '#010203' },
    dark: derived,
  })
  const onlyTwo = { name: 'Two', appearance: 'light', canvas: '#fff', accent: '#06c' }
  const two = deriveColors(rgb('#ffffff'), rgb('#0066cc'))
  assert.deepEqual((await environment(t, { defaultTheme: 'two' }, { two: onlyTwo }))!.light, two)
  const onlyColors = { name: 'Colors', appearance: 'dark', canvas: '#101820', colors: { accent: '#ff0000' } }
  assert.deepEqual((await environment(t, { defaultTheme: 'colors' }, { colors: onlyColors }))!.dark, { ...CHAT.dark, accent: '#ff0000' })
  const stockId = { ...onlyColors, name: 'Mine' }
  assert.equal((await environment(t, { defaultTheme: 't3-code' }, { 't3-code': stockId }))!.dark.accent, '#ff0000')

  const stock = builtIn('system', 't3-code')
  for (const [name, theme] of Object.entries({
    'no json': '{',
    'a list': [file],
    'no color': { name: 'x', appearance: 'dark', colors: { text: 'red' } },
    'only a canvas that is not opaque': { name: 'x', appearance: 'dark', colors: { canvas: '#10182080' } },
    'only such a canvas in the variant': { name: 'x', appearance: 'dark', variants: { light: { canvas: '#10182080' } } },
    'no appearance': { ...file, appearance: undefined },
    'no name': { ...file, name: undefined },
    'too large': { ...file, css: 'x'.repeat(1024 * 1024) },
  })) {
    assert.deepEqual(await environment(t, { defaultTheme: 'studio' }, { studio: theme }), stock, name)
  }
  assert.deepEqual(await environment(t, { defaultTheme: 'studio' }), stock)

  const folder = temporaryFolder(t)
  mkdirSync(join(folder, 'themes'))
  writeFileSync(join(folder, 'outside.json'), JSON.stringify(file))
  writeFileSync(join(folder, 'settings.json'), '{"defaultTheme":"../outside"}')
  assert.deepEqual(await readEnvironmentTheme(folder), stock)
  symlinkSync(join(folder, 'outside.json'), join(folder, 'themes/linked.json'))
  writeFileSync(join(folder, 'settings.json'), '{"defaultTheme":"linked"}')
  assert.deepEqual(await readEnvironmentTheme(folder), stock)
})

test('a palette from two colors', () => {
  for (const [canvas, accent] of [['#101820', '#40c0a0'], ['#ffffff', '#0066cc'], ['#1a1a1a', '#808080']] as const) {
    const palette = deriveColors(rgb(canvas), rgb(accent))
    assert.deepEqual(Object.keys(palette), [...ROLES])
    assert.deepEqual([palette.canvas, palette.accent, palette.focus], [canvas, accent, accent])
    assert.ok(contrast(rgb(palette.text), rgb(canvas)) >= 7)
    assert.ok(contrast(rgb(palette.mutedForeground), rgb(canvas)) >= 4.5)
    assert.ok(contrast(rgb(palette.messageActionForeground), rgb(palette.messageAction)) >= 4.5, `${canvas} ${accent}`)
  }
  assert.equal(STOCK.dark.canvas, '#000000')
})
