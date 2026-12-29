export interface QueuedPart {
  clientId: string
  title: string
  state: 'waiting' | 'paused' | 'failed'
  error?: string
}

export interface PartQueue {
  text: string
  rows: QueuedPart[]
}

export type QueueAction =
  | { type: 'write'; text: string }
  | { type: 'enqueue'; clientId: string }
  | { type: 'failed'; clientId: string; error: string }
  | { type: 'sent' | 'retry' | 'remove'; clientId: string }

// A reload can interrupt a successful POST. Only an explicit retry can replay it.
export function restoreQueue(saved: string | null): PartQueue {
  if (saved) {
    try {
      const { text, rows } = JSON.parse(saved)
      if (typeof text === 'string' && Array.isArray(rows)) {
        return {
          text,
          rows: rows
            .filter((row) => typeof row?.title === 'string' && typeof row.clientId === 'string')
            .map(({ title, clientId, error }) =>
              typeof error === 'string'
                ? { title, clientId, state: 'failed', error }
                : { title, clientId, state: 'paused' },
            ),
        }
      }
    } catch {
      /* Ignore incomplete storage. */
    }
  }
  return { text: '', rows: [] }
}

export type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem' | 'key' | 'length'>

export interface Stores {
  /** All tabs. */
  shared: Store
  /** Only this tab, also after a reload. */
  tab: Store
}

const queueKey = (key: string) => 'parts:' + key

export function loadQueue({ shared }: Stores, key: string): PartQueue {
  return restoreQueue(shared.getItem(queueKey(key)))
}

export function saveAction({ shared }: Stores, key: string, queue: PartQueue, action: QueueAction): PartQueue {
  const next = updateQueue(queue, action)
  if (next === queue) return queue
  if (next.rows.length || next.text) shared.setItem(queueKey(key), JSON.stringify(next))
  else shared.removeItem(queueKey(key))
  return next
}

export function nextPart({ rows }: PartQueue) {
  return rows[0]?.state === 'waiting' ? rows[0] : undefined
}

export function updateQueue(queue: PartQueue, action: QueueAction): PartQueue {
  const { text, rows } = queue
  if (action.type === 'write') return { text: action.text, rows }
  if (action.type === 'enqueue') {
    if (!text.trim()) return queue
    return { text: '', rows: [...rows, { clientId: action.clientId, title: text.trim(), state: 'waiting' }] }
  }
  if (action.type === 'remove') {
    return { text, rows: rows.filter((row) => row.clientId !== action.clientId || row.state === 'waiting') }
  }
  const [head, ...rest] = rows
  if (!head || head.clientId !== action.clientId) return queue
  if (action.type === 'retry') {
    if (head.state === 'waiting') return queue
    return { text, rows: [{ title: head.title, clientId: head.clientId, state: 'waiting' }, ...rest] }
  }
  if (head.state !== 'waiting') return queue
  if (action.type === 'failed') return { text, rows: [{ ...head, state: 'failed', error: action.error }, ...rest] }
  return { text, rows: rest }
}
