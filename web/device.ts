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

export function deviceLabel(device: Device) {
  const name = platform(device)
  if (isIos(device)) return name
  // Edge also names Chrome, and Chrome also names Safari.
  const browser = ['Edg', 'Firefox', 'Chrome', 'Safari'].find((name) => device.userAgent.includes(name))
  return [name, browser === 'Edg' ? 'Edge' : browser].filter(Boolean).join(' ')
}
