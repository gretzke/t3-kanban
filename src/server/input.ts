import { hasOffset, parseTime } from '../shared/time.ts'
import {
  LIMITS,
  PRIORITIES,
  STATUSES,
  STATUS_LABELS,
  type EditTicketBody,
  type Priority,
  type QuestionStatus,
  type Status,
} from '../shared/types.ts'
import { badRequest } from './errors.ts'

/** Turns values of a request into checked values. */

export type Fields = Record<string, unknown>

const CONTROL_CHARACTER = /[\p{Cc}\u2028\u2029]/u

export function hasControlCharacter(value: string): boolean {
  return CONTROL_CHARACTER.test(value)
}

/** SQLite ends a text at NUL in some functions, so the rest would be lost. */
function checkNoNul(name: string, value: string): void {
  if (value.includes('\0')) throw badRequest(`"${name}" must not contain a NUL character`)
}

export function textField(fields: Fields, name: string, max: number): string {
  const value = fields[name]
  if (typeof value !== 'string') throw badRequest(`"${name}" must be a text`)
  if (value.length > max) throw badRequest(`"${name}" is too long. The limit is ${max} characters.`)
  checkNoNul(name, value)
  return value
}

export function optionalText(fields: Fields, name: string, max: number): string | undefined {
  return fields[name] === undefined ? undefined : textField(fields, name, max)
}

/** A text that is not empty after the trim. */
export function requiredText(fields: Fields, name: string, max: number): string {
  const value = textField(fields, name, max).trim()
  if (value === '') throw badRequest(`"${name}" must not be empty`)
  return value
}

/** A required text without line breaks and control characters. */
export function lineField(fields: Fields, name: string, max: number): string {
  const value = requiredText(fields, name, max)
  if (hasControlCharacter(value)) throw badRequest(`"${name}" must not contain line breaks or control characters`)
  return value
}

/** The command gives the same error before it sends the request. */
export function tooLargeText(maxBytes: number): string {
  return `The request is larger than ${maxBytes / 1024 / 1024} MB`
}

/** On one line and not longer than max. */
export function cutToLine(value: string, max: number): string {
  const line = value.replace(/[\p{Cc}\u2028\u2029]+/gu, ' ').trim()
  // The cut can leave half of a character at the end.
  return line.length <= max ? line : line.slice(0, max).replace(/[\uD800-\uDBFF]$/, '').trimEnd()
}

export function listField(fields: Fields, name: string, max: number): string[] {
  const value = fields[name] ?? []
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
    throw badRequest(`"${name}" must be a list of texts`)
  }
  if (value.length > max) throw badRequest(`"${name}" has too many entries. The limit is ${max}.`)
  for (const item of value) checkNoNul(name, item)
  return value
}

export function mediaIdsField(fields: Fields): string[] {
  return listField(fields, 'mediaIds', LIMITS.mediaPerRequest)
}

export function booleanField(fields: Fields, name: string): boolean {
  const value = fields[name] ?? false
  if (typeof value !== 'boolean') throw badRequest(`"${name}" must be true or false`)
  return value
}

export function optionalIndex(fields: Fields, name: string): number | undefined {
  const value = fields[name]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw badRequest(`"${name}" must be a zero-based index`)
  }
  return value
}

/** A whole number in the query of a request. */
export function numberParameter(query: URLSearchParams, name: string, max: number): number | undefined {
  const value = query.get(name)
  if (value === null) return undefined
  const number = Number(value)
  if (!Number.isInteger(number) || number < 1 || number > max) {
    throw badRequest(`The ${name} must be a whole number from 1 to ${max}`)
  }
  return number
}

export function statusValue(value: unknown): Status {
  const status = STATUSES.find((known) => known === value)
  if (!status) throw badRequest(`The status must be one of ${STATUSES.join(', ')}`)
  return status
}

export function priorityValue(value: unknown): Priority {
  const priority = PRIORITIES.find((known) => known === value)
  if (!priority) throw badRequest(`The priority must be one of ${PRIORITIES.join(', ')}`)
  return priority
}

export function newPriorityField(fields: Fields): Priority {
  return fields.priority === undefined ? 'medium' : priorityValue(fields.priority)
}

/** A ticket with a start time waits in Backlog. */
export function newStatusField(fields: Fields): Status {
  return statusValue(fields.status ?? (fields.startAt === undefined ? 'todo' : 'backlog'))
}

/** An instant as toISOString() writes it. The server never guesses a time zone. */
export function timeField(fields: Fields, name: string): string | undefined {
  const value = optionalText(fields, name, 40)
  if (value === undefined) return undefined
  const time = hasOffset(value) ? parseTime(value) : null
  if (!time) throw badRequest(`"${name}" must be a date and time with an offset, for example 2030-01-04T01:00:00+01:00`)
  return time.toISOString()
}

export function statusLabel(status: Status): string {
  return STATUS_LABELS[status]
}

export function clientIdField(fields: Fields): string {
  const value = textField(fields, 'clientId', 36).toLowerCase()
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value)) throw badRequest('"clientId" must be a UUID')
  return value
}

export function parentKeyField(fields: Fields): string | undefined {
  return fields.parentKey === undefined ? undefined : requiredText(fields, 'parentKey', 100)
}

export function ticketChanges(fields: Fields): EditTicketBody {
  const changes: EditTicketBody = {}
  if (fields.title !== undefined) changes.title = lineField(fields, 'title', LIMITS.title)
  if (fields.description !== undefined) changes.description = textField(fields, 'description', LIMITS.description)
  if (fields.parentKey !== undefined) changes.parentKey = fields.parentKey === null ? null : parentKeyField(fields)!
  if (fields.startAt !== undefined) changes.startAt = fields.startAt === null ? null : timeField(fields, 'startAt')!
  if (fields.priority !== undefined) changes.priority = priorityValue(fields.priority)
  return changes
}

export interface DeleteOptions {
  force: boolean
  /** The keys that the user confirmed, or all. */
  subtickets: 'all' | string[]
}

export function deleteOptions(query: URLSearchParams): DeleteOptions {
  const subtickets = query.get('subtickets') ?? ''
  return {
    force: query.get('force') === '1',
    subtickets: subtickets === '1' ? 'all' : subtickets.split(',').filter(Boolean),
  }
}

export function docVersion(query: URLSearchParams): number | undefined {
  return numberParameter(query, 'version', Number.MAX_SAFE_INTEGER)
}

export function docText(fields: Fields): string {
  const body = textField(fields, 'body', LIMITS.docBody)
  if (body.trim() === '') throw badRequest('"body" must not be empty')
  return body
}

export function docChanges(fields: Fields): { title?: string; body?: string } {
  const changes: { title?: string; body?: string } = {}
  if (fields.title !== undefined) changes.title = lineField(fields, 'title', LIMITS.docTitle)
  if (fields.body !== undefined) changes.body = docText(fields)
  return changes
}

export function questionStatus(query: URLSearchParams): QuestionStatus | null {
  const value = query.get('status')
  if (value === null || value === 'open' || value === 'answered' || value === 'withdrawn') return value
  throw badRequest('The status must be one of open, answered, withdrawn')
}
