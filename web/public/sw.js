// Shows push notifications. It has no fetch handler and no cache, so the app always comes from the server.

self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('push', (event) => event.waitUntil(show(event.data)))
self.addEventListener('notificationclick', (event) => event.waitUntil(openPage(event.notification)))

/** Safari takes the permission away if a push shows nothing, so a broken message shows too. */
async function show(data) {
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
