import assert from 'node:assert/strict'
import { test } from 'node:test'
import { boardColors } from '../src/server/board-colors.ts'
import { contrast, distance, isDark, mix, toHex, type Rgb } from '../src/server/colors.ts'
import { deriveColors, PALETTES, rgb, ROLES, type Palette } from '../src/server/t3-palettes.ts'
import type { Look } from '../src/shared/theme.ts'

const COLORED = ['accent', 'bad', 'amber', 'green', 'blue', 'cyan', 'violet', 'pink'] as const
const SEPARATE = ['bad', 'amber', 'green', 'blue'] as const

/** Measures the colors as the page gets them. */
function checkLook({ appearance, colors }: Look, what: string): void {
  const color = (name: keyof typeof colors) => rgb(colors[name])
  const has = (name: keyof typeof colors, surface: Rgb, minimum: number, where: string) => {
    const value = contrast(color(name), surface)
    assert.ok(value >= minimum, `${what}: ${name} ${colors[name]} has ${value} on ${where} ${toHex(surface)}`)
  }
  for (const value of Object.values(colors)) assert.match(value, /^#[0-9a-f]{6}$/)
  assert.equal(isDark(color('bg')), appearance === 'dark', what)
  for (const where of ['bg', 'paper', 'active', 'field'] as const) {
    assert.equal(isDark(color(where)), appearance === 'dark', `${what}: ${where}`)
    has('text', color(where), 7, where)
    has('muted', color(where), 4.5, where)
    has('focus', color(where), 3, where)
    for (const name of COLORED) has(name, color(where), 4.5, where)
  }
  for (const where of ['bg', 'paper'] as const) {
    has('line', color(where), 1.25, where)
    for (const name of COLORED) has(name, mix(color(where), color(name), 0.12), 4.5, `the tint on ${where}`)
  }
  has('ink', color('yellow'), 7, 'yellow')
  has('ink', mix(color('yellow'), color('ink'), 0.08), 4.5, 'the question controls')
  has('onPrimary', color('primary'), 4.5, 'primary')
  SEPARATE.forEach((a, index) => {
    for (const b of SEPARATE.slice(index + 1)) {
      assert.ok(distance(color(a), color(b)) >= 0.08, `${what}: ${a} ${colors[a]} and ${b} ${colors[b]}`)
    }
  })
}

test('the built-in themes keep their character and are readable', () => {
  for (const [id, palettes] of Object.entries(PALETTES)) {
    for (const appearance of ['light', 'dark'] as const) {
      const palette = palettes[appearance]
      const look = boardColors(palette)
      checkLook(look, `${id} ${appearance}`)
      assert.equal(look.appearance, appearance)
      assert.notEqual(look.colors.bg, look.colors.paper)
      const { bg, text, primary } = look.colors
      assert.deepEqual([bg, text, primary], [palette.canvas, palette.text, palette.messageAction], `${id} ${appearance}`)
    }
  }
})

test('500 own themes with random colors are readable', () => {
  let seed = 20_300_104
  const random = () => (seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0) / 2 ** 32
  const color = () => toHex({ r: random(), g: random(), b: random() })
  const looks = { light: 0, dark: 0 }
  for (let round = 0; round < 500; round++) {
    const palette = Object.fromEntries(ROLES.map((role) => [role, color()])) as Palette
    const grey = 0.3 + random() * 0.4
    if (round % 5 === 0) palette.canvas = toHex({ r: grey, g: grey, b: grey })
    const chosen = round % 7 === 0 ? deriveColors(rgb(palette.canvas), rgb(palette.accent)) : palette
    const look = boardColors(chosen)
    looks[look.appearance]++
    checkLook(look, `${round} ${JSON.stringify(chosen)}`)
  }
  assert.ok(looks.light > 50 && looks.dark > 50, JSON.stringify(looks))
})

test('themes at the limits', () => {
  const same = (hex: string) => Object.fromEntries(ROLES.map((role) => [role, hex])) as Palette
  for (const hex of ['#595959', '#5a5a5a', '#757575', '#777777', '#949494', '#959595', '#000000', '#ffffff', '#ff0000', '#00ff00']) {
    checkLook(boardColors(same(hex)), hex)
  }
  // Surfaces of the other side.
  const dark = { ...PALETTES.iris.dark, surfaceRaised: '#ffffff', accentSurface: '#fafafa' }
  const look = boardColors(dark)
  checkLook(look, 'white surfaces')
  assert.equal(look.colors.bg, dark.canvas)
  // A canvas in the middle goes to the nearer side.
  assert.equal(boardColors(same('#5e5e5e')).appearance, 'dark')
  assert.equal(boardColors(same('#909090')).appearance, 'light')
})
