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

export type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem' | 'key' | 'length'>

export interface Stores {
  /** All tabs. Each queued title has its own entry, so that no tab writes the titles of another one. */
  shared: Store
  /** Only this tab, also after a reload. */
  tab: Store
}

interface StoredPart {
  clientId: string
  title: string
  at: number
  error?: string
}

const textKey = (key: string) => 'parts:' + key
const partKey = (key: string, clientId: string) => textKey(key) + ':' + clientId

export function isQueueEntry(key: string, name: string) {
  return name === textKey(key) || name.startsWith(partKey(key, ''))
}

function parsed(saved: string | null) {
  try {
    return JSON.parse(saved ?? 'null')
  } catch {
    return null
  }
}

/** An older version kept all titles in the entry of the text. A tab with that version can still write it. */
function adoptOlderRows(shared: Store, key: string) {
  const older = parsed(shared.getItem(textKey(key)))
  if (!Array.isArray(older?.rows)) return
  older.rows.forEach((row: Partial<QueuedPart> | null, at: number) => {
    if (typeof row?.title !== 'string' || typeof row.clientId !== 'string') return
    const name = partKey(key, row.clientId)
    if (shared.getItem(name) !== null) return
    const error = typeof row.error === 'string' ? row.error : undefined
    shared.setItem(name, JSON.stringify({ title: row.title, at, error }))
  })
  saveSharedText(shared, key, typeof older.text === 'string' ? older.text : '')
}

function storedParts(shared: Store, key: string): StoredPart[] {
  adoptOlderRows(shared, key)
  const prefix = partKey(key, '')
  return Array.from({ length: shared.length }, (_, index) => shared.key(index))
    .filter((name) => name !== null && name.startsWith(prefix))
    .flatMap((name) => {
      const entry = parsed(shared.getItem(name!))
      if (typeof entry?.title !== 'string' || typeof entry.at !== 'number') return []
      const error = typeof entry.error === 'string' ? entry.error : undefined
      return [{ clientId: name!.slice(prefix.length), title: entry.title, at: entry.at, error }]
    })
    .sort((a, b) => a.at - b.at || (a.clientId < b.clientId ? -1 : 1))
}

/** A text of another tab or of an earlier page belongs to this tab from now on. */
function loadText({ shared, tab }: Stores, key: string): string {
  const own = parsed(tab.getItem(textKey(key)))?.text
  if (typeof own === 'string') return own
  const text = parsed(shared.getItem(textKey(key)))?.text
  if (typeof text !== 'string') return ''
  saveTabText(tab, key, text)
  return text
}

function saveTabText(tab: Store, key: string, text: string) {
  tab.setItem(textKey(key), JSON.stringify({ text }))
}

function saveSharedText(shared: Store, key: string, text: string) {
  if (text) shared.setItem(textKey(key), JSON.stringify({ text }))
  else shared.removeItem(textKey(key))
}

// A reload can interrupt a successful POST. Only an explicit retry can replay it.
export function restoreQueue(stored: StoredPart[], { text, rows }: PartQueue = { text: '', rows: [] }): PartQueue {
  const waiting = new Set(rows.filter((row) => row.state === 'waiting').map((row) => row.clientId))
  return {
    text,
    rows: stored.map(({ clientId, title, error }) => {
      if (waiting.has(clientId)) return { clientId, title, state: 'waiting' }
      return error === undefined ? { clientId, title, state: 'paused' } : { clientId, title, state: 'failed', error }
    }),
  }
}

export function loadQueue(stores: Stores, key: string): PartQueue {
  return restoreQueue(storedParts(stores.shared, key), { text: loadText(stores, key), rows: [] })
}

/** Takes over what the other tabs changed. */
export function syncQueue({ shared }: Stores, key: string, queue: PartQueue): PartQueue {
  return restoreQueue(storedParts(shared, key), queue)
}

/** Writes only the entry of the title that the action is about. */
export function saveAction(stores: Stores, key: string, queue: PartQueue, action: QueueAction): PartQueue {
  const { shared, tab } = stores
  const stored = storedParts(shared, key)
  const current = restoreQueue(stored, queue)
  const next = updateQueue(current, action)
  if (next === current) return current
  if (action.type !== 'write') {
    const { clientId } = action
    const row = next.rows.find((row) => row.clientId === clientId)
    const at =
      stored.find((part) => part.clientId === clientId)?.at ?? Math.max(Date.now(), ...stored.map((part) => part.at + 1))
    if (row) shared.setItem(partKey(key, clientId), JSON.stringify({ title: row.title, at, error: row.error }))
    else shared.removeItem(partKey(key, clientId))
  }
  if (next.text !== current.text) {
    saveTabText(tab, key, next.text)
    saveSharedText(shared, key, next.text)
  }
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
  if (action.type === 'retry') {
    const [head, ...rest] = rows
    if (!head || head.clientId !== action.clientId || head.state === 'waiting') return queue
    return { text, rows: [{ title: head.title, clientId: head.clientId, state: 'waiting' }, ...rest] }
  }
  // Titles of another tab can stand in front of the one that this tab sends.
  const row = rows.find((row) => row.clientId === action.clientId)
  if (row?.state !== 'waiting') return queue
  if (action.type !== 'failed') return { text, rows: rows.filter((other) => other !== row) }
  const failed: QueuedPart = { ...row, state: 'failed', error: action.error }
  return { text, rows: rows.map((other) => (other === row ? failed : other)) }
}
