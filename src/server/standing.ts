import {
  STANDING_DEFAULTS,
  type Author,
  type EditStandingBody,
  type StandingBody,
  type StandingCheck,
  type StandingContent,
  type StandingDetail,
  type StandingEnd,
  type StandingOutcome,
  type StandingRun,
  type StandingState,
  type StandingSummary,
  type Tokens,
} from '../shared/types.ts'
import { requireHuman, type Actor, type App } from './app.ts'
import { environmentProblem, expandHome } from './config.ts'
import { now } from './db.ts'
import { badRequest, conflict, notFound } from './errors.ts'
import { notifyStandingApproval, endStandingNotifications } from './notifications.ts'
import { projectById, threadRef } from './projects.ts'
import { withdrawStandingQuestions } from './questions.ts'

/*
 * Standing tasks and their versions. Each change of the content makes a version, and only the version that
 * the user approved can run. The runs are in standing-runs.ts.
 */

const DEFAULT_PATH = '~/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin'
const ONLY_THE_USER = 'Only the user can start it, on the board.'
const LISTED_RUNS = 50
const RUNS_IN_SUMMARY = 3
const MINUTE_MS = 60_000
const TOKEN_DAYS_MS = 7 * 24 * 3_600_000

export interface StandingRow {
  id: number
  project_id: string
  state: StandingState
  version: number
  approved_version: number | null
  paused_by: 'human' | 'agent' | 'board' | null
  pause_reason: 'change' | 'failures' | null
  held_until: string | null
  held_by: Author | null
  check_state: Uint8Array | null
  next_check_at: string | null
  last_check_at: string | null
  retry_at: string | null
  run_ref: string | null
  run_group: number | null
  run_started_at: string | null
  failures: number
  is_login_retry: number
  limited_until: string | null
  error: string | null
  ends_at: string | null
  ended_by_time: number
  created_at: string
  updated_at: string
}

interface VersionRow {
  version: number
  content_json: string
  author: Author
  thread_id: string | null
  approved_at: string | null
}

interface RunRow {
  id: number
  kind: 'check' | 'worker'
  version: number
  started_at: string
  ended_at: string | null
  outcome: StandingOutcome | null
  log: string
  error: string | null
  denied_json: string
  ticket_key: string | null
  question_number: number | null
  input_tokens: number | null
  cached_tokens: number | null
  output_tokens: number | null
}

export const standingKey = (id: number): string => `S-${id}`

export function standingById(app: App, id: number): StandingRow {
  return app.db.get<StandingRow>('SELECT * FROM standing_tasks WHERE id = ?', id)!
}

function standingByKey(app: App, key: string): StandingRow {
  const match = /^s-(\d{1,15})$/i.exec(key)
  const row = match && app.db.get<StandingRow>('SELECT * FROM standing_tasks WHERE id = ?', Number(match[1]))
  if (!row) throw notFound(`Standing task ${key} does not exist`)
  return row
}

function versionOf(app: App, id: number, version: number): VersionRow {
  const row = app.db.get<VersionRow>(
    'SELECT * FROM standing_versions WHERE standing_id = ? AND version = ?',
    id,
    version,
  )
  if (!row) throw notFound(`${standingKey(id)} has no version ${version}`)
  return row
}

function contentOf(app: App, id: number, version: number): StandingContent {
  return parseContent(versionOf(app, id, version).content_json)
}

/** A version from before the end of a task has no field for it. */
function parseContent(json: string): StandingContent {
  const parsed = JSON.parse(json) as StandingContent
  return { ...parsed, end: parsed.end ?? null }
}

/** The name in the newest version. */
export function standingName(app: App, id: number): string {
  return contentOf(app, id, standingById(app, id).version).name
}

/**
 * The only source of content that runs: the newest version, if the user approved it. Null if the task must not
 * run now.
 */
export function readyContent(app: App, id: number): { version: number; content: StandingContent } | null {
  const row = app.db.get<{ version: number; content_json: string }>(
    `SELECT v.version, v.content_json FROM standing_tasks t
       JOIN projects p ON p.id = t.project_id
       JOIN standing_versions v ON v.standing_id = t.id AND v.version = t.approved_version
     WHERE t.id = ? AND t.state = 'active' AND t.approved_version IS t.version AND v.approved_at IS NOT NULL
       AND p.hidden = 0`,
    id,
  )
  return row ? { version: row.version, content: parseContent(row.content_json) } : null
}

/* Changes. Each one runs in one transaction. */

export function reportStanding(app: App, id: number): void {
  app.db.run('UPDATE standing_tasks SET updated_at = ? WHERE id = ?', now(), id)
  app.db.changed('standing', standingKey(id))
}

export function createStanding(app: App, actor: Actor, projectId: string, input: StandingBody): StandingDetail {
  return app.db.tx(() => {
    const project = projectById(app, projectId)
    if (project.hidden) throw badRequest('The project is archived or deleted in T3 Code')
    const { workerCommand, workerModel: model } = app.config
    const defaults = { ...STANDING_DEFAULTS, permissions: [], workerCommand, model, end: null }
    const content = finalContent({ ...defaults, ...input, env: newEnvironment(app, input.env ?? {}) })
    checkNewEnd(content.end)
    const time = now()
    const id = app.db.insert(
      "INSERT INTO standing_tasks (project_id, state, version, created_at, updated_at) VALUES (?, 'draft', 0, ?, ?)",
      project.id,
      time,
      time,
    )
    addVersion(app, actor, standingById(app, id), content)
    return standingDetail(app, id)
  })
}

export function editStanding(app: App, actor: Actor, key: string, input: EditStandingBody): StandingDetail {
  return app.db.tx(() => {
    const row = standingByKey(app, key)
    checkCanChange(row)
    const { baseVersion, env, ...changes } = input
    if (baseVersion !== undefined && baseVersion !== row.version) {
      throw conflict(`${standingKey(row.id)} changed since you opened it`)
    }
    const old = contentOf(app, row.id, row.version)
    const newEnv = env === undefined ? {} : { env: newEnvironment(app, env) }
    const content = finalContent({ ...old, ...changes, ...newEnv })
    if (!isSameEnd(content.end, old.end)) checkNewEnd(content.end)
    if (JSON.stringify(content) !== JSON.stringify(old)) {
      if (row.state === 'active') pause(app, row.id, actor.type, 'change')
      if (row.state === 'paused') app.db.run("UPDATE standing_tasks SET pause_reason = 'change' WHERE id = ?", row.id)
      addVersion(app, actor, row, content)
    }
    return standingDetail(app, row.id)
  })
}

/** An active task must be paused before, because the database refuses a new version of it. */
function addVersion(app: App, actor: Actor, row: StandingRow, content: StandingContent): void {
  const version = row.version + 1
  app.db.run(
    'INSERT INTO standing_versions (standing_id, version, content_json, author, thread_id, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    row.id,
    version,
    JSON.stringify(content),
    actor.type,
    actor.type === 'agent' ? actor.threadId : null,
    now(),
  )
  app.db.run('UPDATE standing_tasks SET version = ? WHERE id = ?', version, row.id)
  if (actor.type === 'agent') {
    notifyStandingApproval(app, { ...row, name: content.name }, version, row.state === 'draft')
  }
  reportStanding(app, row.id)
}

/** With final values and in a fixed order, so that the same content always gives the same text. */
function finalContent(content: StandingContent): StandingContent {
  const [program, ...args] = content.workerCommand as [string, ...string[]]
  return {
    name: content.name,
    instructions: content.instructions,
    permissions: content.permissions,
    check: finalCheck(content.check),
    intervalMinutes: content.intervalMinutes,
    workerCommand: [expandHome(program), ...args],
    env: content.env,
    model: content.model,
    maxStartsPerDay: content.maxStartsPerDay,
    checkLimitMinutes: content.checkLimitMinutes,
    workerLimitMinutes: content.workerLimitMinutes,
    end: finalEnd(content.end),
  }
}

function finalCheck(check: StandingCheck): StandingCheck {
  if (check.kind === 'script') return { kind: 'script', script: check.script }
  const { repos, author, events, withBots } = check
  // Their order has no meaning, and a new version would forget the state of the check.
  return { kind: 'prs', repos: repos.toSorted(), author, events, withBots }
}

/** A time is cut to the minute, because the form shows no seconds. */
function finalEnd(end: StandingEnd | null): StandingEnd | null {
  if (end === null) return null
  if (end.kind === 'after') return { kind: 'after', minutes: end.minutes }
  return { kind: 'at', at: new Date(Math.floor(Date.parse(end.at) / MINUTE_MS) * MINUTE_MS).toISOString() }
}

function checkNewEnd(end: StandingEnd | null): void {
  if (end?.kind === 'at' && end.at <= now()) throw badRequest('The end is in the past')
}

function isSameEnd(a: StandingEnd | null, b: StandingEnd | null): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

/** The values of the config, and the given ones, which win. */
function newEnvironment(app: App, given: Record<string, string>): Record<string, string> {
  const env = { PATH: DEFAULT_PATH, ...app.config.workerEnv, ...given }
  const problem = environmentProblem(env)
  if (problem) throw badRequest(`"env" ${problem}, with the values of the config`)
  const expand = (name: string, value: string) =>
    name === 'PATH' ? value.split(':').map(expandHome).join(':') : expandHome(value)
  return Object.fromEntries(
    Object.entries(env)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([name, value]) => [name, expand(name, value)]),
  )
}

/**
 * The only place that approves a version and makes a task active. Only the user can call it, and the version is
 * the one that the user saw. An agent route must never reach it.
 */
export function startStanding(app: App, actor: Actor, key: string, version: number, showsEnd: boolean): StandingDetail {
  requireHuman(actor)
  return app.db.tx(() => {
    const row = standingByKey(app, key)
    checkCanChange(row)
    if (row.version !== version) throw conflict(`${standingKey(row.id)} has a newer version. Read it before you start it.`)
    const time = now()
    const endsAt = endOfStart(app, row, time, showsEnd)
    if (row.approved_version !== null && hasOtherCheck(app, row)) forgetCheck(app, row.id)
    // A start of a held task that runs already orders the worker now. In all other cases the date stays.
    const endsHold = row.state === 'active' || (row.held_until !== null && row.held_until <= time)
    app.db.run(
      'UPDATE standing_versions SET approved_at = COALESCE(approved_at, ?) WHERE standing_id = ? AND version = ?',
      time,
      row.id,
      version,
    )
    app.db.run(
      `UPDATE standing_tasks SET state = 'active', approved_version = version, paused_by = NULL, pause_reason = NULL,
         held_until = CASE WHEN :ends THEN NULL ELSE held_until END, held_by = CASE WHEN :ends THEN NULL ELSE held_by END,
         failures = 0, is_login_retry = 0, retry_at = NULL, error = NULL, limited_until = NULL, next_check_at = :time,
         ends_at = :endsAt
       WHERE id = :id`,
      { ends: Number(endsHold), time, endsAt, id: row.id },
    )
    endStandingNotifications(app, row.id)
    reportStanding(app, row.id)
    return standingDetail(app, row.id)
  })
}

/** Only a new or changed end counts from this start. So a pause does not move the end. */
function endOfStart(app: App, row: StandingRow, time: string, showsEnd: boolean): string | null {
  const { end } = contentOf(app, row.id, row.version)
  const approved = row.approved_version === null ? null : contentOf(app, row.id, row.approved_version).end
  // Such a page would call a version without a visible change the same.
  if (!showsEnd && (end !== null || approved !== null)) {
    throw conflict(`Load the board again. This page does not show the end of ${standingKey(row.id)}.`)
  }
  if (isSameEnd(end, approved)) return row.ends_at
  if (end === null) return null
  const endsAt = end.kind === 'at' ? end.at : new Date(Date.parse(time) + end.minutes * MINUTE_MS).toISOString()
  if (hasReachedEnd({ ends_at: endsAt }, time)) {
    throw conflict(`The end of ${standingKey(row.id)} is in the past. Change it first.`)
  }
  return endsAt
}

function hasOtherCheck(app: App, row: StandingRow): boolean {
  const checkOf = (version: number) => JSON.stringify(contentOf(app, row.id, version).check)
  return checkOf(row.version) !== checkOf(row.approved_version!)
}

/** The first check of a new script reports the present state, so the old news would come twice. */
function forgetCheck(app: App, id: number): void {
  app.db.run('UPDATE standing_tasks SET check_state = NULL WHERE id = ?', id)
  app.db.run('DELETE FROM standing_news WHERE standing_id = ? AND question_number IS NULL', id)
}

/** With a time the task stays active: checks go on, and no worker starts before it. */
export function pauseStanding(app: App, actor: Actor, key: string, until: string | undefined): StandingDetail {
  return app.db.tx(() => {
    const row = standingByKey(app, key)
    checkCanChange(row)
    if (until !== undefined) hold(app, actor, row, until)
    else if (row.state === 'active') pause(app, row.id, actor.type, null)
    else if (row.state !== 'paused') throw conflict(notActive(row))
    // The user takes over the pause, so that no agent can end it. An agent changes nothing.
    else if (actor.type === 'human') pause(app, row.id, 'human', row.pause_reason)
    else return standingDetail(app, row.id)
    reportStanding(app, row.id)
    return standingDetail(app, row.id)
  })
}

export function pause(app: App, id: number, by: 'human' | 'agent' | 'board', reason: StandingRow['pause_reason']): void {
  app.db.run("UPDATE standing_tasks SET state = 'paused', paused_by = ?, pause_reason = ? WHERE id = ?", by, reason, id)
}

function hold(app: App, actor: Actor, row: StandingRow, until: string): void {
  if (row.state !== 'active') throw conflict(notActive(row))
  if (until <= now()) throw badRequest('The time is in the past')
  if (actor.type === 'agent' && row.held_by === 'human') throw conflict(heldByUser(row))
  app.db.run('UPDATE standing_tasks SET held_until = ?, held_by = ? WHERE id = ?', until, actor.type, row.id)
}

/** An agent takes back a pause of an agent. The user uses startStanding for all of this. */
export function resumeStanding(app: App, key: string): StandingDetail {
  return app.db.tx(() => {
    const row = standingByKey(app, key)
    checkCanChange(row)
    const isOwnPause = row.paused_by === 'agent' && row.pause_reason === null && row.approved_version === row.version
    if (row.state === 'active') {
      if (row.held_by === 'human') throw conflict(`${heldByUser(row)} ${ONLY_THE_USER}`)
      if (row.held_by === null) throw conflict(`${standingKey(row.id)} is already active`)
      app.db.run('UPDATE standing_tasks SET held_until = NULL, held_by = NULL WHERE id = ?', row.id)
    } else if (isOwnPause) {
      app.db.run("UPDATE standing_tasks SET state = 'active', paused_by = NULL WHERE id = ?", row.id)
    } else throw conflict(notActive(row))
    makeDue(app, row.id)
    return standingDetail(app, row.id)
  })
}

export function runStanding(app: App, key: string): StandingDetail {
  return app.db.tx(() => {
    const row = standingByKey(app, key)
    checkCanChange(row)
    if (row.state !== 'active') throw conflict(notActive(row))
    if (row.held_until !== null) throw conflict(`${standingKey(row.id)} starts no worker before ${row.held_until}`)
    if (row.run_ref !== null) throw conflict(`${standingKey(row.id)} already runs`)
    makeDue(app, row.id)
    return standingDetail(app, row.id)
  })
}

function makeDue(app: App, id: number): void {
  app.db.run('UPDATE standing_tasks SET next_check_at = ?, retry_at = NULL WHERE id = ?', now(), id)
  reportStanding(app, id)
}

export function endStanding(app: App, key: string): StandingDetail {
  return app.db.tx(() => {
    const row = standingByKey(app, key)
    checkNotEnded(row)
    finish(app, row.id, false)
    return standingDetail(app, row.id)
  })
}

/** Only for the runner. Nothing of the task runs, and no last worker is left. */
export function endByTime(app: App, id: number): void {
  app.db.tx(() => finish(app, id, true))
}

function finish(app: App, id: number, isByTime: boolean): void {
  app.db.run(
    `UPDATE standing_tasks SET state = 'ended', paused_by = NULL, pause_reason = NULL, held_until = NULL, held_by = NULL,
       ended_by_time = ?
     WHERE id = ?`,
    Number(isByTime),
    id,
  )
  app.db.run('DELETE FROM standing_news WHERE standing_id = ?', id)
  withdrawQuestions(app, id)
  endStandingNotifications(app, id)
  reportStanding(app, id)
}

const withdrawQuestions = (app: App, id: number) => withdrawStandingQuestions(app, id, `${standingKey(id)} ended`)

/** The end has passed, but the task still runs or a last worker is left. In the transaction of the runner. */
export function endChecks(app: App, id: number): void {
  app.db.run('UPDATE standing_tasks SET next_check_at = NULL WHERE id = ?', id)
  withdrawQuestions(app, id)
  reportStanding(app, id)
}

/** Whether the time is the end of the task or later. A task without an end never reaches it. */
export function hasReachedEnd({ ends_at: end }: Pick<StandingRow, 'ends_at'>, time: string): boolean {
  return end !== null && end <= time
}

function checkNotEnded(row: StandingRow): void {
  if (row.state === 'ended') throw conflict(`${standingKey(row.id)} has ended`)
}

export function checkEndNotReached(row: StandingRow): void {
  if (hasReachedEnd(row, now())) throw conflict(`${standingKey(row.id)} has reached its end`)
}

/** After its end a task takes no order, so nothing starts it again. */
function checkCanChange(row: StandingRow): void {
  checkNotEnded(row)
  checkEndNotReached(row)
}

function heldByUser(row: StandingRow): string {
  return `The user paused ${standingKey(row.id)} until ${row.held_until}.`
}

/** Why the task is not active, and who can change that. */
function notActive(row: StandingRow): string {
  const key = standingKey(row.id)
  if (row.state === 'ended') return `${key} has ended`
  if (row.state === 'draft') return `${key} was never started. ${ONLY_THE_USER}`
  if (row.approved_version !== row.version) {
    return `${key} is paused, because it has a new version that the user did not approve. ${ONLY_THE_USER}`
  }
  if (row.pause_reason === 'failures') return `${key} is paused, because its runs failed. ${ONLY_THE_USER}`
  if (row.paused_by === 'agent') return `${key} is paused. Resume it first.`
  return `The user paused ${key}. ${ONLY_THE_USER}`
}

/* What the board and the command show. */

/** Null means all projects. */
export function listStanding(app: App, filter: { projectId: string | null; ended: boolean }): StandingSummary[] {
  return app.db
    .all<StandingRow>(
      `SELECT * FROM standing_tasks WHERE (:project IS NULL OR project_id = :project) AND (:ended OR state <> 'ended')
       ORDER BY project_id, id`,
      { project: filter.projectId, ended: Number(filter.ended) },
    )
    .map((row) => toSummary(app, row, contentOf(app, row.id, row.version)))
}

/** For the board: all that did not end. */
export function standingSummaries(app: App): StandingSummary[] {
  return listStanding(app, { projectId: null, ended: false })
}

export function getStanding(app: App, key: string, shownVersion?: number): StandingDetail {
  return standingDetail(app, standingByKey(app, key).id, shownVersion)
}

function standingDetail(app: App, id: number, shownVersion?: number): StandingDetail {
  const row = standingById(app, id)
  const { version, approved_version: approved } = row
  const { author, thread_id: threadId } = versionOf(app, id, version)
  const content = contentOf(app, id, version)
  const shown = shownVersion === undefined ? null : versionOf(app, id, shownVersion)
  return {
    ...toSummary(app, row, content),
    content,
    approved: approved === null || approved === version ? null : { version: approved, content: contentOf(app, id, approved) },
    shown: shown && {
      version: shown.version,
      content: parseContent(shown.content_json),
      approvedAt: shown.approved_at,
    },
    author,
    thread: threadId === null ? null : threadRef(app, threadId),
    runs: runsOf(app, id, 'TRUE', LISTED_RUNS),
  }
}

function toSummary(app: App, row: StandingRow, content: StandingContent): StandingSummary {
  const isActive = row.state === 'active'
  const time = now()
  const nextCheckAt = latest(row.next_check_at, row.retry_at)
  const hasNextCheck = isActive && nextCheckAt !== null && !hasReachedEnd(row, latest(nextCheckAt, time)!)
  const newest = runsOf(app, row.id, "r.kind = 'worker'", 1)[0]
  const isWorker = newest !== undefined && newest.endedAt === null
  return {
    key: standingKey(row.id),
    projectId: row.project_id,
    name: content.name,
    state: row.state,
    pausedBy: row.paused_by,
    pauseReason: row.pause_reason,
    heldUntil: row.held_until,
    heldBy: row.held_by,
    needsApproval: (row.state === 'draft' || row.state === 'paused') && row.approved_version !== row.version,
    version: row.version,
    approvedVersion: row.approved_version,
    intervalMinutes: content.intervalMinutes,
    running: row.run_ref === null ? null : isWorker ? 'worker' : 'check',
    waitsFor: isActive ? limitOf(app, row, content.maxStartsPerDay) : null,
    lastCheckAt: row.last_check_at,
    nextCheckAt: hasNextCheck ? nextCheckAt : null,
    endsAt: row.ends_at,
    isEnding: isActive && hasReachedEnd(row, time),
    endedByTime: row.ended_by_time === 1,
    error: row.error,
    lastRuns: runsOf(app, row.id, "r.outcome IS NOT 'nothing'", RUNS_IN_SUMMARY),
    tokens: tokensOf(app, row.id),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function latest(a: string | null, b: string | null): string | null {
  return a !== null && b !== null && b > a ? b : a
}

function limitOf(app: App, row: StandingRow, maxStarts: number): StandingSummary['waitsFor'] {
  const time = new Date()
  if (row.limited_until !== null && row.limited_until > time.toISOString()) return 'usage_limit'
  return startsOfDay(app, row.id, time) >= maxStarts ? 'daily_limit' : null
}

/** The day is the one of this Mac. A start that ended at a usage limit or for the login did no work. */
export function startsOfDay(app: App, id: number, time: Date): number {
  const midnight = new Date(time.getFullYear(), time.getMonth(), time.getDate())
  return app.db.get<{ count: number }>(
    `SELECT COUNT(*) AS count FROM standing_runs WHERE standing_id = ? AND kind = 'worker' AND started_at >= ?
       AND COALESCE(outcome, '') NOT IN ('limited', 'login')`,
    id,
    midnight.toISOString(),
  )!.count
}

function runsOf(app: App, id: number, condition: string, limit: number): StandingRun[] {
  const rows = app.db.all<RunRow>(
    `SELECT r.*, p.prefix || '-' || t.number AS ticket_key FROM standing_runs r
       LEFT JOIN tickets t ON t.id = r.ticket_id LEFT JOIN projects p ON p.id = t.project_id
     WHERE r.standing_id = ? AND ${condition} ORDER BY r.id DESC LIMIT ?`,
    id,
    limit,
  )
  return rows.map((row) => ({
    id: row.id,
    kind: row.kind,
    version: row.version,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    outcome: row.outcome,
    log: row.log,
    error: row.error,
    denied: JSON.parse(row.denied_json) as string[],
    ticketKey: row.ticket_key,
    questionKey: row.question_number === null ? null : `Q-${row.question_number}`,
    tokens:
      row.input_tokens === null
        ? null
        : { input: row.input_tokens, cached: row.cached_tokens!, output: row.output_tokens! },
  }))
}

function tokensOf(app: App, id: number): Tokens {
  const tokens = app.db.get<Tokens>(
    `SELECT COALESCE(SUM(input_tokens), 0) AS input, COALESCE(SUM(cached_tokens), 0) AS cached,
       COALESCE(SUM(output_tokens), 0) AS output
     FROM standing_runs WHERE standing_id = ? AND started_at >= ?`,
    id,
    new Date(Date.now() - TOKEN_DAYS_MS).toISOString(),
  )!
  return { ...tokens }
}
