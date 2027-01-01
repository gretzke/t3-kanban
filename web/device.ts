export type Device = Pick<Navigator, 'userAgent' | 'maxTouchPoints'>

/** An iPad says that it is a Mac, but a Mac has no touch screen. */
function platform({ userAgent, maxTouchPoints }: Device) {
  if (/iPhone|iPod/.test(userAgent)) return 'iPhone'
  if (/iPad/.test(userAgent) || (/Macintosh/.test(userAgent) && maxTouchPoints > 1)) return 'iPad'
  if (/Macintosh/.test(userAgent)) return 'Mac'
  return ['Android', 'Windows', 'Linux'].find((name) => userAgent.includes(name)) ?? 'Device'
}

export function isIos(device: Device) {
  return ['iPhone', 'iPad'].includes(platform(device))
}

export function isMac(device: Device) {
  return platform(device) === 'Mac'
}

export function isHomeScreenApp() {
  return matchMedia('(display-mode: standalone)').matches || ('standalone' in navigator && navigator.standalone === true)
}

/** Without a mouse or trackpad. The answer can change while the app is open. */
export const touchOnly = () => !matchMedia('(any-pointer: fine)').matches

/** Moves the focus to the target, but not away from something outside the given view. */
export function moveFocus(target: HTMLElement | null, view?: Element | null) {
  const current = document.activeElement
  if (current && current !== document.body && !view?.contains(current)) return
  target?.focus({ preventScroll: true })
}

export function deviceLabel(device: Device) {
  const name = platform(device)
  if (isIos(device)) return name
  // Edge also names Chrome, and Chrome also names Safari.
  const browser = ['Edg', 'Firefox', 'Chrome', 'Safari'].find((name) => device.userAgent.includes(name))
  return [name, browser === 'Edg' ? 'Edge' : browser].filter(Boolean).join(' ')
}

/** Safari can pan a fixed box above the origin of its client coordinates. */
export function viewportGaps(
  rect: Pick<DOMRect, 'top' | 'bottom'>,
  viewport: Pick<VisualViewport, 'pageTop' | 'height' | 'scale'>,
  scrollY: number,
) {
  if (viewport.scale !== 1) return { pan: 0, keyboard: 0 }
  const seen = viewport.pageTop - scrollY
  return {
    pan: Math.max(0, seen - rect.top),
    keyboard: Math.max(0, rect.bottom - seen - viewport.height),
  }
}

export function isDesktopChromium(device: object) {
  if (!('userAgentData' in device)) return false
  const data = device.userAgentData as { mobile: boolean; platform: string; brands: { brand: string }[] }
  return data?.mobile === false && data.platform !== 'Android' && !data.brands.some(({ brand }) => brand.includes('Edge'))
}
