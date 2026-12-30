import type { BoardColors, Look } from '../shared/theme.ts'
import {
  BLACK,
  contrast,
  distance,
  fromOklch,
  isDark,
  lowestContrast,
  mix,
  moveLightness,
  readable,
  rounded,
  toHex,
  toOklch,
  WHITE,
  type Rgb,
  type Surface,
} from './colors.ts'
import { PALETTES, rgb, type Palette, type Role } from './t3-palettes.ts'

/** The start value of each color. The status colors are not from T3 Code. */
const ROLE_OF = {
  bg: 'canvas',
  paper: 'surfaceRaised',
  active: 'accentSurface',
  line: 'border',
  text: 'text',
  muted: 'mutedForeground',
  accent: 'accent',
  focus: 'focus',
  primary: 'messageAction',
  onPrimary: 'messageActionForeground',
} as const satisfies Partial<Record<keyof BoardColors, Role>>

const STATUS_COLORS = {
  light: {
    bad: '#a82243',
    amber: '#864700',
    green: '#066550',
    blue: '#155ca1',
    cyan: '#006575',
    violet: '#7231aa',
    pink: '#9e275e',
  },
  dark: {
    bad: '#ff98a6',
    amber: '#f9c177',
    green: '#76dcac',
    blue: '#8fceff',
    cyan: '#82d9e8',
    violet: '#d3abff',
    pink: '#ffa7d4',
  },
}

type Appearance = Look['appearance']
type StatusColor = keyof (typeof STATUS_COLORS)['light']

const TEXT_CONTRAST = 7
const SMALL_TEXT_CONTRAST = 4.5
const FOCUS_CONTRAST = 3
const LINE_CONTRAST = 1.25
/** Behind a badge. */
const TINT = 0.12
/** These have to look different from each other. */
const SEPARATE: StatusColor[] = ['bad', 'amber', 'green', 'blue']
const MIN_DISTANCE = 0.08

interface Surfaces {
  bg: Rgb
  paper: Rgb
  active: Rgb
  field: Rgb
}

interface Inks extends Record<StatusColor, Rgb> {
  text: Rgb
  muted: Rgb
  accent: Rgb
}

/** The colors of the board for a palette of T3 Code, moved so that each text is readable. */
export function boardColors(palette: Palette): Look {
  const bg = usableBackground(role(palette, 'bg'))
  const appearance = isDark(bg) ? 'dark' : 'light'
  let surfaces = boardSurfaces(palette, bg)
  let inks = inksOn(surfaces, palette, appearance)
  if (!areGood(inks, surfaces)) {
    const stock = PALETTES['t3-code'][appearance]
    surfaces = boardSurfaces(stock, role(stock, 'bg'))
    inks = inksOn(surfaces, palette, appearance)
  }
  const all = Object.values(surfaces)
  const primary = role(palette, 'primary')
  // Questions keep their yellow paper. Tint it and the dark lettering with the theme hue.
  const accent = role(palette, 'accent')
  const gold = rgb(appearance === 'light' ? '#ffe366' : '#f8d95f')
  const yellow = rounded(mix(gold, accent, 0.065))
  const { h, C } = toOklch(accent)
  const ink = fromOklch({ L: 0.26, C: Math.min(C, 0.044), h })
  const colors: Record<keyof BoardColors, Rgb> = {
    ...surfaces,
    ...inks,
    yellow,
    ink: readable(ink, [yellow], TEXT_CONTRAST),
    primary,
    onPrimary: readable(role(palette, 'onPrimary'), [primary], SMALL_TEXT_CONTRAST),
    focus: readable(role(palette, 'focus'), all, FOCUS_CONTRAST),
    line: readable(role(palette, 'line'), [surfaces.bg, surfaces.paper], LINE_CONTRAST),
  }
  return { appearance, colors: mapColors(colors, toHex) }
}

function role(palette: Palette, name: keyof typeof ROLE_OF): Rgb {
  return rgb(palette[ROLE_OF[name]])
}

function mapColors<K extends string, A, B>(colors: Record<K, A>, change: (color: A) => B): Record<K, B> {
  return Object.fromEntries(Object.entries<A>(colors).map(([name, color]) => [name, change(color)])) as Record<K, B>
}

/** On a middle grey neither white nor black is good to read. */
function usableBackground(color: Rgb): Rgb {
  const isGood = (pole: Rgb) => (candidate: Rgb) => contrast(pole, candidate) >= TEXT_CONTRAST
  if (isGood(WHITE)(color) || isGood(BLACK)(color)) return color
  const { L } = toOklch(color)
  const darker = moveLightness(color, 0, isGood(WHITE))
  const lighter = moveLightness(color, 1, isGood(BLACK))
  return L - toOklch(darker).L <= toOklch(lighter).L - L ? darker : lighter
}

/** A surface has the same appearance as the background. */
function usableSurface(color: Rgb, bg: Rgb, amount: number): Rgb {
  const pole = isDark(bg) ? WHITE : BLACK
  const isGood = (candidate: Rgb) => isDark(candidate) === isDark(bg) && contrast(pole, candidate) >= TEXT_CONTRAST
  return [color, rounded(mix(bg, pole, amount))].find(isGood) ?? bg
}

function boardSurfaces(palette: Palette, bg: Rgb): Surfaces {
  // Raise light cards above the canvas even if the palette's raised surface is darker.
  const raised = role(palette, 'paper')
  const lift = !isDark(bg) && contrast(raised, BLACK) <= contrast(bg, BLACK)
  const paper = lift ? rounded(mix(bg, WHITE, 0.8)) : raised
  const active = usableSurface(role(palette, 'active'), bg, 0.12)
  // Two readable surfaces can mix to a darker shade, so check the field as well.
  const field = isDark(bg) ? bg : usableSurface(rounded(mix(bg, active, 0.7)), bg, 0.06)
  return { bg, paper: usableSurface(paper, bg, 0.06), active, field }
}

function inksOn(surfaces: Surfaces, palette: Palette, appearance: Appearance): Inks {
  const all = Object.values(surfaces)
  const colored = (color: Rgb) => readable(color, withTints(surfaces), SMALL_TEXT_CONTRAST)
  return {
    text: readable(role(palette, 'text'), all, TEXT_CONTRAST),
    muted: readable(mix(role(palette, 'muted'), surfaces.bg, 0.12), all, SMALL_TEXT_CONTRAST),
    accent: colored(role(palette, 'accent')),
    ...mapColors(STATUS_COLORS[appearance], (hex) => colored(rgb(hex))),
  }
}

function withTints({ bg, paper, active, field }: Surfaces): Surface[] {
  return [bg, paper, active, field, (color) => mix(paper, color, TINT), (color) => mix(bg, color, TINT)]
}

function areGood({ text, muted, ...colored }: Inks, surfaces: Surfaces): boolean {
  const all = Object.values(surfaces)
  return (
    lowestContrast(text, all) >= TEXT_CONTRAST &&
    lowestContrast(muted, all) >= SMALL_TEXT_CONTRAST &&
    Object.values(colored).every((color) => lowestContrast(color, withTints(surfaces)) >= SMALL_TEXT_CONTRAST) &&
    SEPARATE.every((a, index) => SEPARATE.slice(index + 1).every((b) => distance(colored[a], colored[b]) >= MIN_DISTANCE))
  )
}
