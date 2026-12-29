import { LIMITS, type AddTagsResult, type Tag, type TicketDetail } from '../shared/types.ts'
import type { Actor, App } from './app.ts'
import { badRequest } from './errors.ts'
import { hasControlCharacter } from './input.ts'
import { ticketByKey, ticketDetail, touchTicket, type TicketRow } from './tickets.ts'

const MIN_COMMON_PREFIX = 3
const MAX_DISTANCE = 2

export function normalizeTag(value: string): string {
  if (hasControlCharacter(value)) throw badRequest('A tag must not contain line breaks or control characters')
  const tag = value.trim().replace(/^#/, '').trim().toLowerCase().replace(/\s+/g, '-')
  if (tag === '') throw badRequest('A tag must not be empty')
  if (tag.length > LIMITS.tag) throw badRequest(`The tag "${tag}" is too long. The limit is ${LIMITS.tag} characters.`)
  return tag
}

export function tagsOfTicket(app: App, ticketId: number): string[] {
  return app.db
    .all<{ name: string }>(
      'SELECT name FROM ticket_tags JOIN tags ON tags.id = tag_id WHERE ticket_id = ? ORDER BY name',
      ticketId,
    )
    .map(({ name }) => name)
}

export function tagsOfProject(app: App, projectId: string): Tag[] {
  return app.db.all<Tag>(
    `SELECT name, COUNT(ticket_id) AS tickets FROM tags JOIN ticket_tags ON tag_id = tags.id
     WHERE project_id = ? GROUP BY tags.id ORDER BY name`,
    projectId,
  )
}

/** Adds normalized tags in the transaction of the caller. */
export function insertTags(app: App, ticket: Pick<TicketRow, 'id' | 'project_id'>, tags: string[]): void {
  for (const tag of tags) {
    app.db.run('INSERT OR IGNORE INTO tags (project_id, name) VALUES (?, ?)', ticket.project_id, tag)
    app.db.run(
      'INSERT OR IGNORE INTO ticket_tags (ticket_id, tag_id) SELECT ?, id FROM tags WHERE project_id = ? AND name = ?',
      ticket.id,
      ticket.project_id,
      tag,
    )
  }
}

export function deleteUnusedTags(app: App): void {
  app.db.run('DELETE FROM tags WHERE NOT EXISTS (SELECT 1 FROM ticket_tags WHERE tag_id = tags.id)')
}

export function setTags(app: App, actor: Actor, key: string, tags: string[]): TicketDetail {
  return app.db.tx(() => {
    const ticket = ticketByKey(app, key)
    app.db.run('DELETE FROM ticket_tags WHERE ticket_id = ?', ticket.id)
    insertTags(app, ticket, tags.map(normalizeTag))
    deleteUnusedTags(app)
    touchTicket(app, ticket)
    return ticketDetail(app, actor, ticket.id)
  })
}

export function addTags(app: App, actor: Actor, key: string, tags: string[]): AddTagsResult {
  return app.db.tx(() => {
    const ticket = ticketByKey(app, key)
    const names = [...new Set(tags.map(normalizeTag))]
    const existing = tagsOfProject(app, ticket.project_id).map(({ name }) => name)
    const created = names.filter((name) => !existing.includes(name))
    insertTags(app, ticket, names)
    touchTicket(app, ticket)
    const similar = created
      .map((name) => [name, existing.filter((other) => isSimilar(name, other))] as const)
      .filter(([, others]) => others.length > 0)
    return { ticket: ticketDetail(app, actor, ticket.id), created, similar: Object.fromEntries(similar) }
  })
}

export function removeTag(app: App, actor: Actor, key: string, tag: string): TicketDetail {
  return app.db.tx(() => {
    const ticket = ticketByKey(app, key)
    app.db.run(
      'DELETE FROM ticket_tags WHERE ticket_id = ? AND tag_id IN (SELECT id FROM tags WHERE name = ?)',
      ticket.id,
      normalizeTag(tag),
    )
    deleteUnusedTags(app)
    touchTicket(app, ticket)
    return ticketDetail(app, actor, ticket.id)
  })
}

export function isSimilar(a: string, b: string): boolean {
  const [short, long] = a.length <= b.length ? [a, b] : [b, a]
  return (short.length >= MIN_COMMON_PREFIX && long.startsWith(short)) || distance(a, b) <= MAX_DISTANCE
}

/** Levenshtein distance. */
function distance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index)
  for (let row = 1; row <= a.length; row++) {
    const current = [row]
    for (let column = 1; column <= b.length; column++) {
      const replaced = previous[column - 1]! + (a[row - 1] === b[column - 1] ? 0 : 1)
      current.push(Math.min(replaced, previous[column]! + 1, current[column - 1]! + 1))
    }
    previous = current
  }
  return previous[b.length]!
}
