import type { SearchHit } from '../shared/types.ts'
import type { App } from './app.ts'
import { badRequest } from './errors.ts'

const SNIPPET_LENGTH = 160
const SNIPPET_BEFORE = 60

/**
 * All texts that a search looks at, one row for each hit. A doc has only its newest version, and an
 * open or withdrawn question is not there.
 */
export const SEARCH_TEXTS = `
  SELECT 'ticket' AS kind, project_id, id AS ticket_id, 0 AS number, title AS heading, description AS body,
    updated_at AS at
  FROM tickets
  UNION ALL
  SELECT 'comment', t.project_id, t.id, 0, '', c.body, c.created_at
  FROM comments c JOIN tickets t ON t.id = c.ticket_id
  UNION ALL
  SELECT 'doc', t.project_id, t.id, d.number, v.title, v.body, v.created_at
  FROM docs d JOIN tickets t ON t.id = d.ticket_id JOIN doc_versions v ON v.doc_number = d.number
    AND v.version = (SELECT MAX(version) FROM doc_versions WHERE doc_number = d.number)
  UNION ALL
  SELECT 'question', project_id, ticket_id, number, question, context || char(10) ||
    COALESCE(answer_text, json_extract(options_json, '$[' || answer_option || ']')), closed_at
  FROM questions WHERE status = 'answered'`

interface HitRow {
  kind: SearchHit['kind']
  number: number
  heading: string
  body: string
  at: string
  ticket_key: string | null
  ticket_title: string | null
  archived: number
}

/** So that "Uber" finds "über". */
function fold(text: string): string {
  return text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase()
}

export function wordsOf(query: string): string[] {
  return fold(query).split(/\s+/).filter((word) => word !== '')
}

/** The SQL function has_words(words, text). The words are the JSON list of wordsOf. */
export function hasWords(words: unknown, text: unknown): number {
  const folded = fold(String(text ?? ''))
  return (JSON.parse(String(words)) as string[]).every((word) => folded.includes(word)) ? 1 : 0
}

/** Hits in a title come first, then the newest. */
export function search(app: App, query: string, filter: { projectId: string | null; limit: number }): SearchHit[] {
  const words = wordsOf(query)
  if (words.length === 0) throw badRequest('Write at least one word to search for')
  const rows = app.db.all<HitRow>(
    `SELECT s.kind, s.number, s.heading, s.body, s.at, p.prefix || '-' || t.number AS ticket_key,
       t.title AS ticket_title, t.archived_at IS NOT NULL AS archived
     FROM (${SEARCH_TEXTS}) s LEFT JOIN tickets t ON t.id = s.ticket_id LEFT JOIN projects p ON p.id = t.project_id
     WHERE (:project IS NULL OR s.project_id = :project) AND has_words(:words, s.heading || char(10) || s.body)
     ORDER BY has_words(:words, s.heading) DESC, s.at DESC
     LIMIT :limit`,
    { project: filter.projectId, words: JSON.stringify(words), limit: filter.limit },
  )
  return rows.map((row) => ({
    kind: row.kind,
    key: keyOf(row),
    ticketKey: row.ticket_key,
    title: row.kind === 'comment' ? row.ticket_title! : row.heading,
    snippet: snippetOf(row.body, words),
    at: row.at,
    archived: row.archived === 1,
  }))
}

function keyOf(row: HitRow): string {
  if (row.kind === 'doc') return `D-${row.number}`
  return row.kind === 'question' ? `Q-${row.number}` : row.ticket_key!
}

/** The text around the first word that occurs in it, else its start. */
function snippetOf(text: string, words: string[]): string {
  const folded = fold(text)
  const found = words.map((word) => folded.indexOf(word)).find((index) => index >= 0) ?? 0
  const start = Math.max(0, originalIndex(text, found) - SNIPPET_BEFORE)
  const end = start + SNIPPET_LENGTH
  const line = text
    .slice(start, end)
    // The cut can leave half of a character at each end.
    .replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, '')
    .replace(/[\s\p{Cc}]+/gu, ' ')
    .trim()
  return `${start > 0 ? '…' : ''}${line}${end < text.length ? '…' : ''}`
}

/** A folded text can be shorter or longer than its original. */
function originalIndex(text: string, foldedIndex: number): number {
  let index = 0
  let foldedLength = 0
  for (const character of text) {
    foldedLength += character < '\x80' ? 1 : fold(character).length
    if (foldedLength > foldedIndex) break
    index += character.length
  }
  return index
}
