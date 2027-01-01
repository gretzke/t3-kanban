import { hasOffset, parseTime } from '../shared/time.ts'
import {
  LIMITS,
  PR_EVENTS,
  PRIORITIES,
  STATUSES,
  STATUS_LABELS,
  type EditStandingBody,
  type EditSubProjectBody,
  type EditTicketBody,
  type PrCheck,
  type Priority,
  type QuestionStatus,
  type SaveDraftBody,
  type StandingBody,
  type StandingCheck,
  type StandingEnd,
  type Status,
} from '../shared/types.ts'
import { environmentProblem } from './config.ts'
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

export function signInName(value: unknown): string {
  const name = typeof value === 'string' ? value.trim().toLowerCase() : ''
  if (name.length > LIMITS.signInName || !/^[a-z0-9][a-z0-9-]*$/.test(name)) {
    throw badRequest(`Use a sign-in name like codex or claude-work, at most ${LIMITS.signInName} characters.`)
  }
  return name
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

export function checkOptions(options: string[], recommended: number | null): void {
  if (options.length < LIMITS.minOptions || options.length > LIMITS.maxOptions) {
    throw badRequest(`A question needs ${LIMITS.minOptions} to ${LIMITS.maxOptions} options`)
  }
  if (recommended !== null && recommended >= options.length) throw badRequest('The recommended option does not exist')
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

export function uuidField(fields: Fields, name: string): string {
  const value = textField(fields, name, 36).toLowerCase()
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value)) throw badRequest(`"${name}" must be a UUID`)
  return value
}

export function clientIdField(fields: Fields): string {
  return uuidField(fields, 'clientId')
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

/** The web app names a sub-project by its id. Missing is undefined. */
export function subProjectIdField(fields: Fields): number | undefined {
  return fields.subProjectId === undefined ? undefined : versionField(fields, 'subProjectId')
}

/** An agent names it by its name. Null and none are the main part. */
export function subProjectField(fields: Fields): string | null | undefined {
  if (fields.subProject === undefined || fields.subProject === null) return fields.subProject
  return lineField(fields, 'subProject', LIMITS.subProjectName)
}

/** The checks of the text only. sub-projects.ts knows the project folder. */
export function subProjectChanges(fields: Fields): EditSubProjectBody {
  const changes: EditSubProjectBody = {}
  if (fields.name !== undefined) changes.name = lineField(fields, 'name', LIMITS.subProjectName)
  if (fields.responsibility !== undefined) {
    changes.responsibility = textField(fields, 'responsibility', LIMITS.responsibility)
  }
  if (fields.folders !== undefined) changes.folders = listField(fields, 'folders', LIMITS.folders)
  return changes
}

export function newSubProjectFields(fields: Fields): { name: string; responsibility: string; folders: string[] } {
  return { responsibility: '', folders: [], ...subProjectChanges(fields), name: lineField(fields, 'name', LIMITS.subProjectName) }
}

/** A draft can be incomplete, so nothing is trimmed, and nobody checks that the project, the parent or the tags exist. */
export function draftFields(fields: Fields): SaveDraftBody {
  const subProjectId = subProjectIdField(fields)
  return {
    title: textField(fields, 'title', LIMITS.title),
    description: textField(fields, 'description', LIMITS.description),
    projectId: textField(fields, 'projectId', 200),
    ...(subProjectId === undefined ? {} : { subProjectId }),
    parentKey: fields.parentKey === null ? null : textField(fields, 'parentKey', 100),
    status: statusValue(fields.status),
    priority: priorityValue(fields.priority),
    startInput: textField(fields, 'startInput', 40),
    tags: listField(fields, 'tags', LIMITS.draftTags).map((tag) => textField({ tags: tag }, 'tags', LIMITS.tag)),
    tagInput: textField(fields, 'tagInput', LIMITS.tag),
    baseVersion: draftVersion(fields.baseVersion, 'baseVersion'),
    writer: uuidField(fields, 'writer'),
    seq: versionField(fields, 'seq'),
    mediaIds: listField(fields, 'mediaIds', LIMITS.draftFiles),
  }
}

/** 0 is a draft that the browser did not get an answer for yet. */
export function draftVersion(value: unknown, name: string): number {
  return value === 0 ? 0 : versionField({ [name]: value }, name)
}

/** The draft that becomes a ticket. */
export function draftReference(fields: Fields): { id: string; version: number } | undefined {
  if (fields.draft === undefined) return undefined
  if (typeof fields.draft !== 'object' || fields.draft === null) throw badRequest('"draft" must be an object')
  const draft = fields.draft as Fields
  return { id: uuidField(draft, 'id'), version: versionField(draft, 'version') }
}

/** A new standing task. */
export function standingFields(fields: Fields): StandingBody {
  return {
    ...standingChanges(fields),
    name: lineField(fields, 'name', LIMITS.standingName),
    instructions: requiredText(fields, 'instructions', LIMITS.instructions),
    check: checkField(fields),
  }
}

export function standingChanges(fields: Fields): EditStandingBody {
  const changes: EditStandingBody = {}
  if (fields.name !== undefined) changes.name = lineField(fields, 'name', LIMITS.standingName)
  if (fields.instructions !== undefined) {
    changes.instructions = requiredText(fields, 'instructions', LIMITS.instructions)
  }
  if (fields.permissions !== undefined) {
    changes.permissions = listField(fields, 'permissions', LIMITS.permissions).map((permission) =>
      lineField({ permission }, 'permission', LIMITS.permission),
    )
  }
  if (fields.check !== undefined) changes.check = checkField(fields)
  if (fields.workerCommand !== undefined) changes.workerCommand = commandField(fields)
  if (fields.env !== undefined) changes.env = environmentField(fields)
  if (fields.model !== undefined) changes.model = lineField(fields, 'model', LIMITS.standingName)
  const numbers = {
    intervalMinutes: LIMITS.intervalMinutes,
    maxStartsPerDay: LIMITS.startsPerDay,
    checkLimitMinutes: LIMITS.checkLimitMinutes,
    workerLimitMinutes: LIMITS.workerLimitMinutes,
  } as const
  for (const [name, max] of Object.entries(numbers) as [keyof typeof numbers, number][]) {
    if (fields[name] !== undefined) changes[name] = countField(fields, name, max)
  }
  if (fields.end !== undefined) changes.end = endField(fields)
  if (fields.baseVersion !== undefined) changes.baseVersion = versionField(fields, 'baseVersion')
  checkVisible(changes)
  return changes
}

/**
 * Characters that show nothing or reorder the text, and control characters except a tab and a line break. Emoji use
 * U+200D and the variation selectors U+FE00 to U+FE0F, so these are allowed.
 */
const HIDDEN = /(?![\u200D\uFE00-\uFE0F])\p{Default_Ignorable_Code_Point}|\r(?!\n)|[\0-\x08\v\f\x0E-\x1F\x7F-\x9F]/u

/** The user approves what the screen shows, so no text can look different from what runs. */
function checkVisible(changes: EditStandingBody): void {
  for (const [name, value] of Object.entries(changes)) {
    const texts = typeof value === 'string' ? [value] : Object.entries(value ?? {}).flat()
    for (const text of texts) {
      const [hidden] = HIDDEN.exec(String(text)) ?? []
      if (hidden === undefined) continue
      const code = hidden.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')
      throw badRequest(`"${name}" must not contain the hidden character U+${code}`)
    }
  }
}

export function versionField(fields: Fields, name: string): number {
  return countField(fields, name, Number.MAX_SAFE_INTEGER)
}

function countField(fields: Fields, name: string, max: number): number {
  const value = fields[name]
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > max) {
    throw badRequest(`"${name}" must be a whole number from 1 to ${max}`)
  }
  return value
}

function checkField(fields: Fields): StandingCheck {
  const check = fields.check as Fields | null | undefined
  if (check?.kind === 'prs') return prCheck(check)
  if (check?.kind !== 'script') throw badRequest('"check" must have the kind "script" or "prs"')
  const script = textField(check, 'script', LIMITS.checkScript)
  if (script.trim() === '') throw badRequest('"script" must not be empty')
  return { kind: 'script', script }
}

/** A repository and an author become a part of a search, so nothing else can stand in them. */
function prCheck(fields: Fields): PrCheck {
  const repos = listField(fields, 'repos', LIMITS.checkRepos)
  for (const repo of repos) {
    if (repo.length > 150 || !/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(repo)) {
      throw badRequest('Each entry of "repos" must be OWNER/NAME, for example acme/shop')
    }
  }
  const author = fields.author ?? null
  if (author !== null && (typeof author !== 'string' || !/^(@me|(app\/)?[A-Za-z0-9][A-Za-z0-9_-]{0,99})$/.test(author))) {
    throw badRequest('"author" must be a login, @me or app/NAME')
  }
  if (repos.length === 0 && author === null) throw badRequest('The check needs a repository or an author')
  const events = fields.events === undefined ? [...PR_EVENTS] : listField(fields, 'events', 20)
  if (events.length === 0 || !events.every((event) => PR_EVENTS.some((known) => known === event))) {
    throw badRequest(`"events" must have one or more of ${PR_EVENTS.join(', ')}`)
  }
  return {
    kind: 'prs',
    repos: [...new Map(repos.map((repo) => [repo.toLowerCase(), repo])).values()],
    author,
    events: PR_EVENTS.filter((event) => events.includes(event)),
    withBots: booleanField(fields, 'withBots'),
  }
}

function endField(fields: Fields): StandingEnd | null {
  const end = fields.end as Fields | null
  if (end === null) return null
  if (end.kind === 'after') return { kind: 'after', minutes: countField(end, 'minutes', LIMITS.endMinutes) }
  const at = end.kind === 'at' ? timeField(end, 'at') : undefined
  if (at === undefined) throw badRequest('"end" must be null, or have the kind "after" or "at"')
  return { kind: 'at', at }
}

function commandField(fields: Fields): string[] {
  const command = listField(fields, 'workerCommand', LIMITS.workerCommand)
  if (!command[0]) throw badRequest('"workerCommand" must start with a program')
  for (const word of command) textField({ workerCommand: word }, 'workerCommand', LIMITS.workerArgument)
  return command
}

function environmentField(fields: Fields): Record<string, string> {
  const { env } = fields
  if (typeof env !== 'object' || env === null || Array.isArray(env)) throw badRequest('"env" must be an object with texts')
  const problem = environmentProblem(env as Fields)
  if (problem) throw badRequest(`"env" ${problem}`)
  return env as Record<string, string>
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
