import { signal } from '@preact/signals'

const WAITS_MS = [2000, 4000, 8000, 15_000]
/** A connection that hangs must not stop the next attempt. */
const OPEN_LIMIT_MS = 30_000

interface ChannelActions {
  connect: () => EventSource
  /** Loads everything that the page shows. Its end calls `loaded`, or `lost` if the server is not reachable. */
  load: () => Promise<void>
  /** The connection was lost. Now it is open, and everything is loaded. */
  recovered: () => void
  changed: (data: string) => void
}

/** The live connection, and the only timer that tries to reach the server again. */
export function liveChannel({ connect, load, recovered, changed }: ChannelActions) {
  const offline = signal(false)
  /** Counts how often the live connection opened. */
  const connections = signal(0)
  /** Undefined while the timer waits for the next attempt. */
  let channel: EventSource | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let failures = 0

  function open() {
    clearTimeout(timer)
    channel?.close()
    const events = (channel = connect())
    timer = setTimeout(lost, OPEN_LIMIT_MS)
    events.onopen = () => {
      if (channel !== events) return
      clearTimeout(timer)
      connections.value++
      void load()
    }
    events.onerror = () => {
      if (channel === events) lost()
    }
    events.addEventListener('change', (event) => {
      if (channel === events) changed(event.data)
    })
  }

  // The browser would connect again by itself, but its interval does not grow.
  function lost() {
    if (!channel) return
    channel.close()
    channel = undefined
    clearTimeout(timer)
    timer = setTimeout(open, WAITS_MS[Math.min(failures, WAITS_MS.length - 1)])
    failures++
    offline.value = true
  }

  /** Connects at once, except if the connection is open. */
  function resume() {
    // EventSource.OPEN is 1.
    if (channel?.readyState === 1) return
    failures = 0
    open()
  }

  /** The only end of a recovery: the latest load of everything was good, and the connection is open. */
  function loaded() {
    if (channel?.readyState !== 1) return
    failures = 0
    if (!offline.value) return
    offline.value = false
    recovered()
  }

  return { offline, connections, lost, resume, loaded }
}
