import { isMac, type Device } from './device.ts'

const THREAD = /^https:\/\/app\.t3\.codes(\/threads\/[^/?#]+\/[^/?#]+)$/

export function isWebLink(link: string | null | undefined): link is string {
  return !!link && /^https?:\/\//i.test(link)
}

/** The link that the desktop app of T3 Code opens. Null if the link is not one of a thread. */
export function appLink(link: string) {
  try {
    const path = THREAD.exec(new URL(link).href)?.[1]
    return path ? 't3code:/' + path : null
  } catch {
    return null
  }
}

/** On a Mac, a thread opens in the app at once. A new tab would first ask for a click. */
export function outsideLink(link: string, device: Device = navigator) {
  const href = isMac(device) ? appLink(link) : null
  return href ? { href } : { href: link, target: '_blank', rel: 'noopener noreferrer' }
}

/** Opens the thread with the text in its input. T3 Code sends nothing. A link that is not one of a thread stays as it is. */
export function draftLink(link: string, text: string, device: Device = navigator) {
  const outside = outsideLink(link, device)
  // A thread link has no query and no hash.
  return appLink(link) ? { ...outside, href: outside.href + '?prompt=' + encodeURIComponent(text) } : outside
}
