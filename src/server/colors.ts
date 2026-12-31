/** Colors in sRGB and OKLCH. It knows nothing about themes. */

/** Each part is from 0 to 1. */
export interface Rgb {
  r: number
  g: number
  b: number
}

/** The hue is in degrees. */
export interface Oklch {
  L: number
  C: number
  h: number
}

/** A color that stands behind another one. A tint depends on the color in front. */
export type Surface = Rgb | ((color: Rgb) => Rgb)

export const WHITE: Rgb = { r: 1, g: 1, b: 1 }
export const BLACK: Rgb = { r: 0, g: 0, b: 0 }

const MAX_TEXT = 100
/** No color of sRGB has a higher chroma. */
const MAX_CHROMA = 0.5
const NUMBER = String.raw`[+-]?(?:\d*\.)?\d+(?:e[+-]?\d+)?`
const PART = String.raw`(none|${NUMBER}(?:%|deg)?)`
const WITH_COMMAS = new RegExp(String.raw`^(rgba?|hsla?)\(\s*${PART}\s*,\s*${PART}\s*,\s*${PART}\s*(?:,\s*${PART}\s*)?\)$`)
const WITH_SPACES = new RegExp(String.raw`^(rgba?|hsla?|oklch)\(\s*${PART}\s+${PART}\s+${PART}\s*(?:/\s*${PART}\s*)?\)$`)

/** Null for everything that is not a complete literal color. */
export function parseColor(value: unknown): { color: Rgb; alpha: number } | null {
  if (typeof value !== 'string' || value.length > MAX_TEXT) return null
  const text = value.trim().toLowerCase()
  if (text === 'black') return { color: BLACK, alpha: 1 }
  if (text === 'white') return { color: WHITE, alpha: 1 }
  return text.startsWith('#') ? parseHex(text.slice(1)) : parseFunction(text)
}

function parseHex(digits: string): { color: Rgb; alpha: number } | null {
  if (!/^([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/.test(digits)) return null
  const pairs = digits.length < 6 ? [...digits].map((digit) => digit + digit) : digits.match(/../g)!
  const [r, g, b, alpha = 1] = pairs.map((pair) => Number.parseInt(pair, 16) / 255)
  return { color: { r: r!, g: g!, b: b! }, alpha }
}

function parseFunction(text: string): { color: Rgb; alpha: number } | null {
  const match = WITH_COMMAS.exec(text) ?? WITH_SPACES.exec(text)
  if (!match) return null
  const [, name, first, second, third, last] = match as unknown as [string, string, string, string, string, string?]
  const alpha = last === undefined ? 1 : amount(last, 1)
  const color = name.startsWith('rgb')
    ? readRgb(amount(first, 255), amount(second, 255), amount(third, 255))
    : name.startsWith('hsl')
      ? readHsl(angle(first), amount(second, 100), amount(third, 100))
      : readOklch(amount(first, 1), amount(second, 0.4), angle(third))
  return color && isPart(alpha, 1) ? { color, alpha } : null
}

function readRgb(r: number, g: number, b: number): Rgb | null {
  return [r, g, b].every((part) => isPart(part, 255)) ? { r: r / 255, g: g / 255, b: b / 255 } : null
}

function readHsl(h: number, s: number, l: number): Rgb | null {
  return Number.isFinite(h) && isPart(s, 100) && isPart(l, 100) ? fromHsl(h, s / 100, l / 100) : null
}

function readOklch(L: number, C: number, h: number): Rgb | null {
  return isPart(L, 1) && isPart(C, Number.MAX_VALUE) && Number.isFinite(h) ? fromOklch({ L, C, h }) : null
}

/** 100 % are the whole. NaN for an angle. */
function amount(text: string, whole: number): number {
  if (text === 'none') return 0
  return text.endsWith('%') ? (Number(text.slice(0, -1)) / 100) * whole : Number(text)
}

function angle(text: string): number {
  return text === 'none' ? 0 : Number(text.replace(/deg$/, '')) % 360
}

function isPart(value: number, whole: number): boolean {
  return value >= 0 && value <= whole
}

function fromHsl(h: number, s: number, l: number): Rgb {
  const part = (offset: number) => {
    const k = (offset + h / 30 + 12) % 12
    return l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1))
  }
  return { r: part(0), g: part(8), b: part(4) }
}

export function toHex({ r, g, b }: Rgb): string {
  return `#${[r, g, b].map((part) => Math.round(clamp(part, 0, 1) * 255).toString(16).padStart(2, '0')).join('')}`
}

/** The color as a screen shows it. */
export function rounded({ r, g, b }: Rgb): Rgb {
  const round = (part: number) => Math.round(clamp(part, 0, 1) * 255) / 255
  return { r: round(r), g: round(g), b: round(b) }
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max)
}

export function mix(a: Rgb, b: Rgb, amount: number): Rgb {
  const part = (from: number, to: number) => from + (to - from) * amount
  return { r: part(a.r, b.r), g: part(a.g, b.g), b: part(a.b, b.b) }
}

function toLinear(part: number): number {
  return part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4
}

function fromLinear(part: number): number {
  return part <= 0.0031308 ? part * 12.92 : 1.055 * part ** (1 / 2.4) - 0.055
}

function toOklab(color: Rgb): [number, number, number] {
  const [r, g, b] = [color.r, color.g, color.b].map(toLinear) as [number, number, number]
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ]
}

export function toOklch(color: Rgb): Oklch {
  const [L, a, b] = toOklab(color)
  return { L, C: Math.hypot(a, b), h: ((Math.atan2(b, a) * 180) / Math.PI + 360) % 360 }
}

/** A color outside of sRGB keeps lightness and hue and loses chroma. */
export function fromOklch({ L, C, h }: Oklch): Rgb {
  const lightness = clamp(L, 0, 1)
  let high = Math.min(C, MAX_CHROMA)
  const full = oklchToRgb(lightness, high, h)
  if (isInGamut(full)) return cut(full)
  let low = 0
  for (let step = 0; step < 24; step++) {
    const middle = (low + high) / 2
    if (isInGamut(oklchToRgb(lightness, middle, h))) low = middle
    else high = middle
  }
  return cut(oklchToRgb(lightness, low, h))
}

function oklchToRgb(L: number, C: number, h: number): Rgb {
  const a = C * Math.cos((h * Math.PI) / 180)
  const b = C * Math.sin((h * Math.PI) / 180)
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3
  return {
    r: fromLinear(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
    g: fromLinear(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    b: fromLinear(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
  }
}

function isInGamut({ r, g, b }: Rgb): boolean {
  return [r, g, b].every((part) => part >= -0.0001 && part <= 1.0001)
}

function cut({ r, g, b }: Rgb): Rgb {
  return { r: clamp(r, 0, 1), g: clamp(g, 0, 1), b: clamp(b, 0, 1) }
}

/** How different two colors look, as the distance in OKLab. */
export function distance(a: Rgb, b: Rgb): number {
  const [first, second] = [toOklab(rounded(a)), toOklab(rounded(b))]
  return Math.hypot(...first.map((part, index) => part - second[index]!))
}

function luminance(color: Rgb): number {
  const { r, g, b } = rounded(color)
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b)
}

/** White has a better contrast on it than black. */
export function isDark(color: Rgb): boolean {
  return luminance(color) < 0.179
}

/** By WCAG 2, of the rounded colors. */
export function contrast(a: Rgb, b: Rgb): number {
  const [low, high] = [luminance(a), luminance(b)].sort((x, y) => x - y) as [number, number]
  return (high + 0.05) / (low + 0.05)
}

export function lowestContrast(color: Rgb, surfaces: Surface[]): number {
  return Math.min(...surfaces.map((surface) => contrast(color, typeof surface === 'function' ? surface(color) : surface)))
}

/** The nearest color with this hue and chroma on the way to black (0) or white (1) that passes. The end has to pass. */
export function moveLightness(color: Rgb, end: 0 | 1, passes: (color: Rgb) => boolean): Rgb {
  const { L, C, h } = toOklch(color)
  let near: number = end
  let far = L
  const at = (lightness: number) => rounded(fromOklch({ L: lightness, C, h }))
  for (let step = 0; step < 18; step++) {
    const middle = (near + far) / 2
    if (passes(at(middle))) near = middle
    else far = middle
  }
  return at(near)
}

/** The color, or the nearest one that has the contrast on all surfaces. */
export function readable(color: Rgb, surfaces: Surface[], minimum: number): Rgb {
  const passes = (candidate: Rgb) => lowestContrast(candidate, surfaces) >= minimum
  if (passes(color)) return color
  const first = surfaces[0]!
  const isOnDark = isDark(typeof first === 'function' ? first(color) : first)
  const end = isOnDark ? WHITE : BLACK
  if (passes(end)) return moveLightness(color, isOnDark ? 1 : 0, passes)
  return lowestContrast(WHITE, surfaces) > lowestContrast(BLACK, surfaces) ? WHITE : BLACK
}
