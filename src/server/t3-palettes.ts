/**
 * The colors of the built-in themes come from T3 Code (https://t3.codes), Copyright (c) 2026 T3 Tools Inc., MIT License.
 * The text of the license is in licenses/t3code.txt.
 */
import type { ThemeId } from '../shared/theme.ts'
import {
  BLACK,
  clamp,
  contrast,
  fromOklch,
  isDark,
  mix,
  parseColor,
  readable,
  toHex,
  toOklch,
  WHITE,
  type Oklch,
  type Rgb,
} from './colors.ts'

/** What T3 Code uses a color for. */
export const ROLES = [
  'canvas',
  'surface',
  'surfaceRaised',
  'surfaceOverlay',
  'text',
  'mutedForeground',
  'border',
  'focus',
  'accent',
  'accentSurface',
  'messageAction',
  'messageActionForeground',
] as const

export type Role = (typeof ROLES)[number]

/** Each color as #rrggbb. */
export type Palette = Record<Role, string>

/** Only for a color that is known to be valid. */
export function rgb(hex: string): Rgb {
  return parseColor(hex)!.color
}

/** The palette that T3 Code makes from two colors. */
export function deriveColors(canvas: Rgb, accent: Rgb): Palette {
  const c = toOklch(canvas)
  const a = toOklch(accent)
  const dark = isDark(canvas)
  const sign = dark ? 1 : -1
  const hue = a.C < 0.02 ? c.h : a.h
  const base = clamp(a.C * 0.22, 0.008, 0.045)
  const step = (d: number, chroma = base): Oklch => ({ L: clamp(c.L + sign * d, 0.05, 0.98), C: chroma, h: hue })

  const text = readable(fromOklch({ L: dark ? 0.95 : 0.2, C: Math.min(0.035, a.C * 0.25), h: hue }), [canvas], 7)
  const mutedSurface = fromOklch(step(dark ? 0.06 : 0.04, Math.min(0.06, a.C * 0.35)))
  const action = fromOklch({
    L: clamp(a.L + (dark ? 0.06 : -0.02), 0.35, 0.85),
    C: Math.max(a.C * 0.9, 0.06),
    h: (hue + 50) % 360,
  })
  const palette: Record<Role, Rgb> = {
    canvas,
    surface: fromOklch(step(0.015)),
    surfaceRaised: fromOklch(step(0.05)),
    surfaceOverlay: fromOklch(step(0.075)),
    text,
    mutedForeground: muted(text, mutedSurface),
    border: fromOklch(step(dark ? 0.16 : 0.12, Math.min(0.07, a.C * 0.35))),
    focus: accent,
    accent,
    accentSurface: fromOklch(step(dark ? 0.13 : 0.08, Math.min(0.11, a.C * 0.55))),
    messageAction: action,
    messageActionForeground: onAction(action),
  }
  return Object.fromEntries(ROLES.map((role) => [role, toHex(palette[role])])) as Palette
}

/** The text mixed into the surface as far as it stays readable there. */
function muted(text: Rgb, surface: Rgb): Rgb {
  let low = 0
  let high = 1
  for (let step = 0; step < 12; step++) {
    const middle = (low + high) / 2
    if (contrast(mix(text, surface, middle), surface) >= 4.6) low = middle
    else high = middle
  }
  return mix(text, surface, low)
}

function onAction(action: Rgb): Rgb {
  const best = (first: Rgb, second: Rgb) => (contrast(first, action) >= contrast(second, action) ? first : second)
  const soft = best(rgb('#fffaff'), rgb('#241523'))
  return contrast(soft, action) >= 4.5 ? soft : best(WHITE, BLACK)
}

export const PALETTES: Record<ThemeId, { light: Palette; dark: Palette }> = {
  't3-code': {
    light: {
      canvas: '#fcfcfc',
      surface: '#ffffff',
      surfaceRaised: '#fcfcfc',
      surfaceOverlay: '#ffffff',
      text: '#27272a',
      mutedForeground: '#71717b',
      border: '#e4e4e7',
      focus: '#1b4ed8',
      accent: '#1b4ed8',
      accentSurface: '#f4f4f5',
      messageAction: '#1b4ed8',
      messageActionForeground: '#ffffff',
    },
    dark: {
      canvas: '#000000',
      surface: '#111111',
      surfaceRaised: '#111111',
      surfaceOverlay: '#111111',
      text: '#f5f5f5',
      mutedForeground: '#818181',
      border: '#191919',
      focus: '#346bf1',
      accent: '#346bf1',
      accentSurface: '#141414',
      messageAction: '#346bf1',
      messageActionForeground: '#ffffff',
    },
  },
  't3-chat': {
    light: {
      canvas: '#fdf7fd',
      surface: '#faf3fb',
      surfaceRaised: '#fdfafd',
      surfaceOverlay: '#ffffff',
      text: '#501854',
      mutedForeground: '#8d1255',
      border: '#eee1ed',
      focus: '#db2777',
      accent: '#db2777',
      accentSurface: '#f3e6f5',
      messageAction: '#db2777',
      messageActionForeground: '#ffffff',
    },
    dark: {
      canvas: '#1f1a24',
      surface: '#29232d',
      surfaceRaised: '#2c2631',
      surfaceOverlay: '#100a0e',
      text: '#f9f8fb',
      mutedForeground: '#e7d0dd',
      border: '#27242c',
      focus: '#db2777',
      accent: '#a3004c',
      accentSurface: '#463753',
      messageAction: '#a3004c',
      messageActionForeground: '#fbd0e8',
    },
  },
  grove: {
    light: {
      canvas: '#f3f7f4',
      surface: '#f3f7f4',
      surfaceRaised: '#ecefed',
      surfaceOverlay: '#e7e9e8',
      text: '#241523',
      mutedForeground: '#6e696f',
      border: '#cbd5d1',
      focus: '#1b7d50',
      accent: '#1b7d50',
      accentSurface: '#d5e6dd',
      messageAction: '#8f6410',
      messageActionForeground: '#fffaff',
    },
    dark: {
      canvas: '#1b2821',
      surface: '#1b2821',
      surfaceRaised: '#36413c',
      surfaceOverlay: '#444d49',
      text: '#fffaff',
      mutedForeground: '#9da5a2',
      border: '#415f4f',
      focus: '#69d69a',
      accent: '#69d69a',
      accentSurface: '#325c46',
      messageAction: '#e3b34e',
      messageActionForeground: '#241523',
    },
  },
  ocean: {
    light: {
      canvas: '#f5f7f8',
      surface: '#f5f7f8',
      surfaceRaised: '#edeff1',
      surfaceOverlay: '#e8e9eb',
      text: '#241523',
      mutedForeground: '#6f6873',
      border: '#cdd4dc',
      focus: '#2672af',
      accent: '#2672af',
      accentSurface: '#d8e4ee',
      messageAction: '#0a6f75',
      messageActionForeground: '#fffaff',
    },
    dark: {
      canvas: '#17212b',
      surface: '#17212b',
      surfaceRaised: '#333b45',
      surfaceOverlay: '#414851',
      text: '#fffaff',
      mutedForeground: '#969ca6',
      border: '#405567',
      focus: '#70b9ee',
      accent: '#70b9ee',
      accentSurface: '#324e66',
      messageAction: '#5bd0d6',
      messageActionForeground: '#241523',
    },
  },
  ember: {
    light: {
      canvas: '#f9f7f5',
      surface: '#f9f7f5',
      surfaceRaised: '#f1efee',
      surfaceOverlay: '#ece9e9',
      text: '#241523',
      mutedForeground: '#74686f',
      border: '#ddd2ce',
      focus: '#ae552a',
      accent: '#ae552a',
      accentSurface: '#eee0d9',
      messageAction: '#b23535',
      messageActionForeground: '#fffaff',
    },
    dark: {
      canvas: '#291e1a',
      surface: '#291e1a',
      surfaceRaised: '#433835',
      surfaceOverlay: '#4f4543',
      text: '#fffaff',
      mutedForeground: '#a59996',
      border: '#664c3f',
      focus: '#f09a64',
      accent: '#f09a64',
      accentSurface: '#644330',
      messageAction: '#f78a7a',
      messageActionForeground: '#241523',
    },
  },
  iris: {
    light: {
      canvas: '#f8f7f9',
      surface: '#f8f7f9',
      surfaceRaised: '#f0eff2',
      surfaceOverlay: '#ebe9ed',
      text: '#241523',
      mutedForeground: '#726874',
      border: '#d6d1de',
      focus: '#7253b9',
      accent: '#7253b9',
      accentSurface: '#e5e0f0',
      messageAction: '#a82c87',
      messageActionForeground: '#fffaff',
    },
    dark: {
      canvas: '#1d1929',
      surface: '#1d1929',
      surfaceRaised: '#383443',
      surfaceOverlay: '#454250',
      text: '#fffaff',
      mutedForeground: '#9690a1',
      border: '#4d4366',
      focus: '#9d7df2',
      accent: '#9d7df2',
      accentSurface: '#433765',
      messageAction: '#f099d8',
      messageActionForeground: '#241523',
    },
  },
}
