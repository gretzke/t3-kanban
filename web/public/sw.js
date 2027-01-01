// Shows push notifications and closes ended ones. No fetch handler or cache, so the app always comes from the server.

/** Safari can end a worker that takes some seconds, and the push is then lost. */
const CLOSE_LIMIT_MS = 1000

self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('push', (event) => event.waitUntil(show(event)))
self.addEventListener('notificationclick', (event) => event.waitUntil(openPage(event.notification)))

/** Safari takes the permission away if a push shows nothing, so a broken message shows too. */
async function show({ data, notification }) {
  // A declarative push. The browser shows it at the end of this event, also after an error.
  if (notification) return closeEnded(notification)

  let message
  try {
    message = data.json()
  } catch {
    message = null
  }
  const { title, body, tag, navigate } = message?.notification ?? {}
  await self.registration.showNotification(title || 'T3 Kanban', {
    body,
    tag,
    data: { navigate },
    icon: '/icon-192.png',
  })
  try {
    await navigator.setAppBadge?.(Number(message.app_badge))
  } catch {
    // The notification matters more than the badge.
  }
  await closeEnded(message?.notification)
}

/** Closes the shown pushes whose reason is over, as `endedPushes` of the app does. Nothing here may fail or hold up the new push. */
async function closeEnded(pushed) {
  const close = async () => {
    const { unread, from, to } = pushed.data
    for (const shown of await self.registration.getNotifications()) {
      const id = Number(/^n(\d+)$/.exec(shown.tag)?.[1])
      if (shown.tag !== pushed.tag && id >= from && id <= to && !unread.includes(id)) shown.close()
    }
  }
  const limit = new Promise((resolve) => setTimeout(resolve, CLOSE_LIMIT_MS))
  await Promise.race([close().catch(() => {}), limit])
}

async function openPage(notification) {
  notification.close()
  const target = targetOf(notification.data?.navigate)
  const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
  // A file that is open in its own tab does not have the app.
  const app = windows.find((client) => !new URL(client.url).pathname.startsWith('/media/'))
  if (!app) return self.clients.openWindow(target.href)
  app.postMessage({ navigate: target.pathname })
  await app.focus()
}

function targetOf(navigate) {
  const start = new URL('/', self.location.origin)
  try {
    const url = new URL(navigate)
    return url.origin === start.origin ? url : start
  } catch {
    return start
  }
}
