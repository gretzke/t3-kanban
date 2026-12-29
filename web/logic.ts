import { STATUSES, type TicketSummary, type CreateTicketBody, type Media, type Delivery } from '../src/shared/types.ts'

export function routePath(path: string) {
  return path.replace(/^\/(t|q)\/([^/]+)$/, (_, kind, key) => '/' + kind + '/' + key.toUpperCase())
}

export function currentRequest() {
  let latest = 0
  return () => {
    const id = ++latest
    return () => id === latest
  }
}

export function deliveryIssue(item?: Delivery | null) {
  if (!item) return null
  if (item.state === 'uncertain') return 'Delivery unknown'
  if (item.state === 'failed') return 'Delivery failed'
  if (item.state !== 'pending') return null
  if (item.reason === 'no_orchestrator') return 'No orchestrator'
  if (item.reason === 'thread_input') return 'Waiting for input in T3'
  return item.error ? 'Not delivered' : null
}

export interface Draft extends Omit<Required<CreateTicketBody>, 'mediaIds'> {
  files: Media[]
  tagInput: string
}

export function draft(projectId: string, saved: string | null): Draft {
  if (saved) {
    try {
      const value = JSON.parse(saved)
      if (
        typeof value.title === 'string' &&
        typeof value.description === 'string' &&
        typeof value.projectId === 'string' &&
        typeof value.clientId === 'string' &&
        STATUSES.includes(value.status) &&
        Array.isArray(value.tags) &&
        Array.isArray(value.files)
      )
        return { ...value, tagInput: value.tagInput ?? '' }
    } catch {
      /* Ignore incomplete storage. */
    }
  }
  return {
    projectId,
    title: '',
    description: '',
    tags: [],
    tagInput: '',
    status: 'todo',
    clientId: crypto.randomUUID(),
    files: [],
  }
}

export function filter(tickets: TicketSummary[], project: string, tag: string) {
  return tickets.filter((t) => (!project || t.projectId === project) && (!tag || t.tags.includes(tag)))
}

export function tagsOf(tickets: TicketSummary[]) {
  return [...new Set(tickets.flatMap((t) => t.tags))].sort((a, b) => a.localeCompare(b))
}

export function groups(tickets: TicketSummary[], grouped: boolean) {
  if (!grouped) return [{ label: '', tickets }]
  const result = tagsOf(tickets).map((label) => ({ label, tickets: filter(tickets, '', label) }))
  const other = tickets.filter((t) => !t.tags.length)
  if (other.length) result.push({ label: 'Untagged', tickets: other })
  return result
}

export function place(column: TicketSummary[], key: string, target: string, after: boolean) {
  const rest = column.filter((t) => t.key !== key)
  const index = rest.findIndex((t) => t.key === target)
  return index === -1 ? null : (rest[index + Number(after)]?.key ?? null)
}
