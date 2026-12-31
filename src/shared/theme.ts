/** The looks of the board. The server and the web app use the same types and the same CSS. */

/** The built-in themes of T3 Code with the names that it shows. */
export const THEMES = {
  't3-code': 'T3 Code',
  't3-chat': 'T3 Chat',
  grove: 'Grove',
  ocean: 'Ocean',
  ember: 'Ember',
  iris: 'Iris',
} as const

export type ThemeId = keyof typeof THEMES

/** `t3` is the theme of T3 Code on the Mac of the board. */
export type ThemeChoice = 't3' | ThemeId

export const THEME_CHOICES = ['t3', ...(Object.keys(THEMES) as ThemeId[])] as const satisfies ThemeChoice[]

/** `t3` is the appearance of T3 Code on the Mac of the board, `system` the one of each device. */
export const APPEARANCE_CHOICES = ['t3', 'system', 'light', 'dark'] as const

export type AppearanceChoice = (typeof APPEARANCE_CHOICES)[number]

/** Each color as #rrggbb, with the name of its CSS variable. */
export const COLOR_VARIABLES = {
  bg: '--bg',
  paper: '--paper',
  active: '--active',
  field: '--field',
  line: '--line',
  text: '--text',
  muted: '--muted',
  accent: '--accent',
  focus: '--focus',
  primary: '--primary',
  onPrimary: '--on-primary',
  yellow: '--yellow',
  ink: '--ink',
  bad: '--bad',
  amber: '--amber',
  green: '--green',
  blue: '--blue',
  cyan: '--cyan',
  violet: '--violet',
  pink: '--pink',
} as const

export type BoardColors = Record<keyof typeof COLOR_VARIABLES, string>

export interface Look {
  appearance: 'light' | 'dark'
  colors: BoardColors
}

/** The look on a device in light mode and on one in dark mode. Both are the same if the mode is fixed. */
export interface BoardTheme {
  light: Look
  dark: Look
}

/** The elements for the end of the head. They stand after the stylesheet. */
export function themeHead(theme: BoardTheme): string {
  const [light, dark] = barColors(theme)
  return [
    `<meta name="theme-color" media="(prefers-color-scheme: light)" data-theme content="${light}">`,
    `<meta name="theme-color" media="(prefers-color-scheme: dark)" data-theme content="${dark}">`,
    `<style data-theme>${themeStyle(theme)}</style>`,
  ].join('')
}

/** The colors around the page on a light and on a dark device. */
export function barColors({ light, dark }: BoardTheme): [string, string] {
  return [light.colors.bg, dark.colors.bg]
}

export function themeStyle({ light, dark }: BoardTheme): string {
  const [first, second] = [rootRule(light), rootRule(dark)]
  return first === second ? first : `${first}@media (prefers-color-scheme:dark){${second}}`
}

function rootRule({ appearance, colors }: Look): string {
  const names = Object.keys(COLOR_VARIABLES) as (keyof BoardColors)[]
  const variables = names.map((name) => `${COLOR_VARIABLES[name]}:${colors[name]}`)
  // The color scheme comes from this rule, including when it differs from the device.
  variables.push(appearance === 'dark' ? '--scrim:var(--bg)' : '--scrim:var(--ink)')
  const smoothing = appearance === 'dark' ? 'antialiased' : 'auto'
  return `:root{color-scheme:${appearance};-webkit-font-smoothing:${smoothing};${variables.join(';')}}`
}
