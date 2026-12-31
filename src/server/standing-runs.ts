import { lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'
import { dayOf } from '../shared/time.ts'
import { CHECK_LIMITS, type Answer, type StandingCheck, type StandingContent, type StandingOutcome } from '../shared/types.ts'
import type { App } from './app.ts'
import { endLeftCommand, newRunReference, runCommand, type CommandResult, type RunningCommand } from './command.ts'
import { messageOf } from './errors.ts'
import { cutToLine } from './input.ts'
import { endStandingLimits, notifyStandingFailed, notifyStandingLimit } from './notifications.ts'
import { addTicketItem } from './outbox.ts'
import { refreshProjects } from './projects.ts'
import { answerOf, askStandingQuestion, optionsOf, questionByNumber } from './questions.ts'
import {
  endByTime,
  endChecks,
  hasReachedEnd,
  pause,
  readyContent,
  reportStanding,
  standingById,
  standingKey,
  startsOfDay,
  type StandingRow,
} from './standing.ts'
import { createTicket, ticketByKey } from './tickets.ts'
import {
  declaredPriorities,
  isLoginProblem,
  MAX_ERROR,
  readResult,
  workerArguments,
  workerPrompt,
  type WorkerEnd,
  type WorkerInput,
  type WorkerResult,
} from './worker.ts'

/*
 * The runs of the standing tasks: a check, and a worker if the check has news. This is the only place that starts
 * commands of tasks. What runs comes only from readyContent, in the transaction before the start.
 */

const MAX_RUNS = 3
const MINUTE_MS = 60_000
const MAX_WORKER_BYTES = 4 * 1024 * 1024
/** With more news no check runs until a worker took it. */
const MAX_NEWS_BYTES = 200 * 1024
/** The wait after 1 and 2 failures in a row. After the next one the board pauses the task. */
const RETRY_MINUTES = [5, 30]
const LIMIT_MINUTES = 30
const MAX_ENDED_LOG = 1500
const RECOVER_RETRY_MS = 5000
const BOARD_STOPPED = 'The board stopped'

export interface StandingRunner {
  /** Ends what a killed server left behind. Until then its tasks do not run. */
  recover(): Promise<void>
  /** Starts the runs that are due. */
  tick(time: Date): void
  /** After a change on the board: stops what must not run any more, then a tick. */
  pump(): void
  stop(): Promise<void>
}

type Kind = 'check' | 'worker'

interface Run {
  id: number
  kind: Kind
  ref: string
  version: number
  content: StandingContent
  startedAt: string
  /** The row of a worker. A check gets one only if it fails. */
  rowId: number | null
  checkState: Uint8Array | null
  news: NewsRow[]
  /** The end of the task, if this is its last worker. */
  lastEnd: string | null
}

interface NewsRow {
  id: number
  question_number: number | null
  body: string
  created_at: string
}

/** Taken before the first await, so that no second run of the task starts. */
interface Place {
  current: { run: Run; command: RunningCommand } | null
  done: Promise<void>
}

export function createStandingRunner(app: App, clock: () => Date = () => new Date()): StandingRunner {
  const places = new Map<number, Place>()
  /** Tasks whose old command still ends. Each one counts as a run. */
  let recovering = 0
  let isStopped = false

  function tick(time: Date): void {
    if (isStopped) return
    try {
      endHolds(app, time)
      endTasks(app, time)
      endStandingLimits(app, dayOf(time))
      const tasks = activeTasks(app).filter(({ id, run_ref }) => run_ref === null && !places.has(id))
      for (const task of tasks) tellDayLimit(app, task, time)
      const due = tasks.flatMap((task) => {
        const since = waitsSince(app, task, time)
        return since === null ? [] : [{ id: task.id, since }]
      })
      due.sort((a, b) => (a.since < b.since ? -1 : a.since > b.since ? 1 : a.id - b.id))
      for (const { id } of due.slice(0, Math.max(0, MAX_RUNS - places.size - recovering))) takePlace(id)
    } catch (error) {
      app.log('error', 'standing.tick', { error: messageOf(error) })
    }
  }

  function takePlace(id: number): void {
    const place: Place = { current: null, done: Promise.resolve() }
    places.set(id, place)
    place.done = runTask(id, place)
      .catch((error: unknown) => {
        app.log('error', 'standing.run', { key: standingKey(id), error: messageOf(error) })
        return false
      })
      .then((hasRun) => {
        places.delete(id)
        // Without a command nothing changed, for example without a connection. The next tick looks again.
        if (hasRun) tick(clock())
      })
  }

  /** Returns whether a command ran. */
  async function runTask(id: number, place: Place): Promise<boolean> {
    let hasRun = false
    for (const kind of ['check', 'worker'] as const) {
      if (!isDue(app, id, kind, clock())) continue
      if (!(await app.connection.isOnline()) || isStopped || !updateProjects(app)) break
      const run = begin(app, id, kind, clock())
      if (!run) continue
      hasRun = true
      await execute(run, place)
    }
    return hasRun
  }

  async function execute(run: Run, place: Place): Promise<void> {
    const command = startCommand(app, run)
    place.current = { run, command }
    try {
      app.db.run('UPDATE standing_tasks SET run_group = ? WHERE id = ? AND run_ref = ?', command.group, run.id, run.ref)
      const result = await command.result
      if (run.kind === 'check') saveCheck(app, run, result, clock())
      else saveWorker(app, run, result, clock(), isStopped ? BOARD_STOPPED : '')
    } catch (error) {
      // The place stays taken until the command is gone.
      command.stop()
      await command.result
      saveNotSaved(app, run, error, clock())
    }
    place.current = null
    removeFolder(app, run.id)
  }

  function pump(): void {
    for (const { current } of places.values()) if (current && !canGoOn(app, current.run, clock())) current.command.stop()
    tick(clock())
  }

  async function recoverTask({ id, run_ref: ref, run_group: group, run_started_at: startedAt }: StandingRow) {
    for (;;) {
      try {
        await endLeftCommand({ ref: ref!, group, startedAt: startedAt! })
        break
      } catch (error) {
        // While it is not known whether the old command still runs, the task waits.
        app.log('error', 'standing.recover', { key: standingKey(id), error: messageOf(error) })
        await sleep(RECOVER_RETRY_MS)
      }
    }
    if (isStopped) return
    app.db.tx(() => {
      app.db.run(
        "UPDATE standing_runs SET ended_at = ?, outcome = 'stopped', log = ? WHERE standing_id = ? AND ended_at IS NULL",
        clock().toISOString(),
        BOARD_STOPPED,
        id,
      )
      endMarks(app, id)
    })
    removeFolder(app, id)
  }

  return {
    async recover() {
      const left = app.db.all<StandingRow>('SELECT * FROM standing_tasks WHERE run_ref IS NOT NULL')
      recovering = left.length
      const recovered = left.map((task) =>
        recoverTask(task)
          .catch((error: unknown) => {
            app.log('error', 'standing.recover', { key: standingKey(task.id), error: messageOf(error) })
          })
          .finally(() => recovering--),
      )
      await Promise.all(recovered)
      tick(clock())
    },
    tick,
    pump,
    async stop() {
      isStopped = true
      for (const { current } of places.values()) current?.command.stop()
      await Promise.all([...places.values()].map(({ done }) => done))
    },
  }
}

/* What is due */

interface ActiveTask extends StandingRow {
  name: string
  max_starts: number
  news_bytes: number
  /** The time of the oldest news. */
  news_since: string | null
}

function activeTasks(app: App): ActiveTask[] {
  return app.db.all<ActiveTask>(
    `SELECT t.*, json_extract(v.content_json, '$.name') AS name,
       json_extract(v.content_json, '$.maxStartsPerDay') AS max_starts,
       (SELECT COALESCE(SUM(LENGTH(CAST(body AS BLOB))), 0) FROM standing_news WHERE standing_id = t.id) AS news_bytes,
       (SELECT MIN(created_at) FROM standing_news WHERE standing_id = t.id) AS news_since
     FROM standing_tasks t
       JOIN standing_versions v ON v.standing_id = t.id AND v.version = t.version
       JOIN projects p ON p.id = t.project_id
     WHERE t.state = 'active' AND p.hidden = 0`,
  )
}

/** Null or in the past. */
const hasPassed = (at: string | null, time: Date): boolean => at === null || at <= time.toISOString()

function isCheckDue(task: ActiveTask, time: Date): boolean {
  const { retry_at, next_check_at, news_bytes } = task
  if (hasReachedEnd(task, time.toISOString())) return false
  return hasPassed(retry_at, time) && next_check_at !== null && hasPassed(next_check_at, time) && news_bytes <= MAX_NEWS_BYTES
}

/** Apart from the limit of the day. */
function wantsWorker(task: ActiveTask, time: Date): boolean {
  const { news_since, retry_at, held_until, limited_until } = task
  return news_since !== null && [retry_at, held_until, limited_until].every((at) => hasPassed(at, time))
}

function canStartWorker(app: App, task: ActiveTask, time: Date): boolean {
  return wantsWorker(task, time) && startsOfDay(app, task.id, time) < task.max_starts
}

function isDue(app: App, id: number, kind: Kind, time: Date): boolean {
  const task = activeTasks(app).find((active) => active.id === id)
  if (!task) return false
  return kind === 'check' ? isCheckDue(task, time) : canStartWorker(app, task, time)
}

/** Null if nothing of the task can start now. */
function waitsSince(app: App, task: ActiveTask, time: Date): string | null {
  const starts = [
    isCheckDue(task, time) ? task.next_check_at! : null,
    canStartWorker(app, task, time) ? latest(task.news_since!, task.limited_until) : null,
  ].filter((at) => at !== null)
  return starts.length === 0 ? null : latest(starts.sort()[0]!, task.retry_at)
}

function latest(a: string, b: string | null): string {
  return b !== null && b > a ? b : a
}

function tellDayLimit(app: App, task: ActiveTask, time: Date): void {
  if (!wantsWorker(task, time) || startsOfDay(app, task.id, time) < task.max_starts) return
  app.db.tx(() => notifyStandingLimit(app, task, task.max_starts, dayOf(time)))
}

function endHolds(app: App, time: Date): void {
  const over = app.db.all<{ id: number }>('SELECT id FROM standing_tasks WHERE held_until <= ?', time.toISOString())
  if (over.length === 0) return
  app.db.tx(() => {
    for (const { id } of over) {
      app.db.run('UPDATE standing_tasks SET held_until = NULL, held_by = NULL WHERE id = ?', id)
      reportStanding(app, id)
    }
  })
}

/** Ends each task whose end has passed. One that still runs, or that has news for a last worker, ends later. */
function endTasks(app: App, time: Date): void {
  const over = app.db
    .all<Pick<StandingRow, 'id' | 'run_ref' | 'next_check_at'> & { has_last_worker: number }>(
      `SELECT t.id, t.run_ref, t.next_check_at, t.state = 'active' AND p.hidden = 0
           AND EXISTS (SELECT 1 FROM standing_news WHERE standing_id = t.id) AS has_last_worker
       FROM standing_tasks t JOIN projects p ON p.id = t.project_id
       WHERE t.state IN ('active', 'paused') AND t.ends_at <= ?`,
      time.toISOString(),
    )
    .map((task) => ({ ...task, isDone: task.run_ref === null && task.has_last_worker === 0 }))
    // Without a next check the board already shows the end.
    .filter(({ isDone, next_check_at }) => isDone || next_check_at !== null)
  if (over.length === 0) return
  app.db.tx(() => {
    for (const { id, isDone } of over) {
      if (isDone) endByTime(app, id)
      else endChecks(app, id)
    }
  })
}

/* The start of a command */

/** So that a project that was archived a moment ago starts nothing. Returns false after an error. */
function updateProjects(app: App): boolean {
  try {
    refreshProjects(app)
    return true
  } catch (error) {
    app.log('error', 'standing.projects', { error: messageOf(error) })
    return false
  }
}

/** Reads what the user approved and marks the run. Null if the task must not run any more. */
function begin(app: App, id: number, kind: Kind, time: Date): Run | null {
  return app.db.tx(() => {
    const ready = readyContent(app, id)
    const task = standingById(app, id)
    if (!ready || task.run_ref !== null || !isDue(app, id, kind, time)) return null
    const run: Run = {
      ...ready,
      id,
      kind,
      ref: newRunReference(),
      startedAt: time.toISOString(),
      rowId: null,
      checkState: task.check_state,
      news: [],
      lastEnd: kind === 'worker' && isLastWorker(task, time) ? task.ends_at : null,
    }
    app.db.run(
      'UPDATE standing_tasks SET run_ref = ?, run_group = NULL, run_started_at = ? WHERE id = ?',
      run.ref,
      run.startedAt,
      id,
    )
    if (kind === 'worker') {
      run.rowId = insertRun(app, run)
      run.news = app.db.all<NewsRow>('SELECT * FROM standing_news WHERE standing_id = ? ORDER BY id', id)
    }
    reportStanding(app, id)
    return run
  })
}

/** No check comes after it. Before the end an answer or an order can still start another one. */
function isLastWorker(task: StandingRow, time: Date): boolean {
  const { ends_at, next_check_at } = task
  if (ends_at === null) return false
  return hasReachedEnd(task, time.toISOString()) || next_check_at === null || hasReachedEnd(task, next_check_at)
}

function insertRun(app: App, { id, version, kind, startedAt }: Run): number {
  return app.db.insert(
    'INSERT INTO standing_runs (standing_id, version, kind, started_at) VALUES (?, ?, ?, ?)',
    id,
    version,
    kind,
    startedAt,
  )
}

/** While it runs: the task is active with the same approved version, and no hold stops the worker. */
function canGoOn(app: App, run: Run, time: Date): boolean {
  if (readyContent(app, run.id)?.version !== run.version) return false
  return run.kind === 'check' || hasPassed(standingById(app, run.id).held_until, time)
}

function startCommand(app: App, run: Run): RunningCommand {
  try {
    const folder = emptyFolder(app, run.id)
    return run.kind === 'check' ? startCheck(run, folder) : startWorker(app, run, folder)
  } catch (error) {
    return { group: null, result: Promise.resolve({ kind: 'not_started', error: messageOf(error) }), stop() {} }
  }
}

/** The check comes from the approved version. No data is an argument or a variable. */
function startCheck({ ref, content, checkState }: Run, folder: string): RunningCommand {
  if (checkState) writeFileSync(stateFile(folder), checkState, { mode: 0o600, flag: 'wx' })
  return runCommand({
    ref,
    argv: checkArguments(content.check, folder),
    env: { ...content.env, KANBAN_STATE: stateFile(folder) },
    folder,
    input: null,
    limitMs: content.checkLimitMinutes * MINUTE_MS,
    maxOutputBytes: CHECK_LIMITS.outputBytes,
  })
}

function checkArguments(check: StandingCheck, folder: string): string[] {
  if (check.kind === 'prs') {
    return [process.execPath, '--disable-warning=ExperimentalWarning', prCheckFile(), JSON.stringify(check)]
  }
  const file = join(folder, 'check')
  writeFileSync(file, check.script, { mode: 0o700, flag: 'wx' })
  return check.script.startsWith('#!') ? [file] : ['/bin/sh', file]
}

/** The build puts the check next to the bundled server. */
function prCheckFile(): string {
  const isBundled = import.meta.url.endsWith('/server.mjs')
  return fileURLToPath(new URL(isBundled ? './prs.mjs' : '../checks/prs.ts', import.meta.url))
}

/** The data goes only to the standard input. */
function startWorker(app: App, { ref, content, news, lastEnd }: Run, folder: string): RunningCommand {
  return runCommand({
    ref,
    argv: workerArguments(content),
    env: content.env,
    folder,
    input: workerPrompt({ ...newsOf(app, news), instructions: content.instructions, lastEnd }),
    limitMs: content.workerLimitMinutes * MINUTE_MS,
    maxOutputBytes: MAX_WORKER_BYTES,
  })
}

function newsOf(app: App, news: NewsRow[]): Pick<WorkerInput, 'checks' | 'answers'> {
  return {
    checks: news
      .filter(({ question_number }) => question_number === null)
      .map(({ created_at, body }) => ({ at: created_at, output: body })),
    answers: news.flatMap(({ question_number }) => {
      if (question_number === null) return []
      const row = questionByNumber(app, question_number)
      const { question, context } = row
      return [{ key: `Q-${row.number}`, question, context, options: optionsOf(row), answer: answerOf(row) as Answer }]
    }),
  }
}

/* The folder of a run. It holds nothing between two commands. */

const folderOf = (app: App, id: number) => join(app.home, 'standing', standingKey(id))
const stateFile = (folder: string) => join(folder, 'state')

function emptyFolder(app: App, id: number): string {
  const folder = folderOf(app, id)
  rmSync(folder, { recursive: true, force: true })
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  return folder
}

function removeFolder(app: App, id: number): void {
  try {
    rmSync(folderOf(app, id), { recursive: true, force: true })
  } catch (error) {
    // The next run empties it or fails.
    app.log('warn', 'standing.folder', { key: standingKey(id), error: messageOf(error) })
  }
}

/** Null without a file. */
function readState(app: App, id: number): Uint8Array | null {
  const file = stateFile(folderOf(app, id))
  const stats = lstatSync(file, { throwIfNoEntry: false })
  if (!stats) return null
  if (!stats.isFile() || stats.size > CHECK_LIMITS.stateBytes) throw new Error('The new state must be a file of at most 1 MB')
  return readFileSync(file)
}

/* The result. Each save is one transaction, and it does nothing if the run is not the current one. */

function isCurrent(app: App, { id, ref }: Run): boolean {
  return standingById(app, id).run_ref === ref
}

function endMarks(app: App, id: number): void {
  app.db.run('UPDATE standing_tasks SET run_ref = NULL, run_group = NULL, run_started_at = NULL WHERE id = ?', id)
  reportStanding(app, id)
}

const after = (time: Date, ms: number): string => new Date(time.getTime() + ms).toISOString()

type CheckEnd = { state: Uint8Array | null; news: string } | { error: string; isLogin: boolean }

function checkEnd(app: App, run: Run, result: Exclude<CommandResult, { kind: 'stopped' }>): CheckEnd {
  const failure = (error: string, isLogin = false) => ({ error: cutToLine(error, MAX_ERROR), isLogin })
  if (result.kind === 'time_limit') return failure('The check took too long')
  if (result.kind === 'too_large') return failure('The check printed more than 100 KB')
  if (result.kind === 'not_started') return failure(result.error)
  const { code, output, errorText } = result
  if (code !== 0) return failure(errorText || `The check ended with ${code}`, code === 4 || isLoginProblem(errorText))
  try {
    return { state: readState(app, run.id), news: output.toString('utf8').replaceAll('\0', '').trim() }
  } catch (error) {
    return failure(messageOf(error))
  }
}

function saveCheck(app: App, run: Run, result: CommandResult, time: Date): void {
  const end = result.kind === 'stopped' ? null : checkEnd(app, run, result)
  app.db.tx(() => {
    if (!isCurrent(app, run)) return
    endMarks(app, run.id)
    if (!end || readyContent(app, run.id)?.version !== run.version) return
    if ('error' in end) {
      const rowId = insertRun(app, run)
      const outcome = countFailure(app, run, rowId, end, time)
      saveRun(app, rowId, { outcome, error: end.error }, time)
      return
    }
    // The state and the news in one transaction, so that no news gets lost.
    app.db.run(
      'UPDATE standing_tasks SET check_state = ?, last_check_at = ?, next_check_at = ? WHERE id = ?',
      end.state,
      time.toISOString(),
      after(time, run.content.intervalMinutes * MINUTE_MS),
      run.id,
    )
    // In the same transaction, so that the board reports the end once.
    if (hasReachedEnd(standingById(app, run.id), time.toISOString())) endChecks(app, run.id)
    if (end.news !== '') {
      app.db.run(
        'INSERT INTO standing_news (standing_id, body, created_at) VALUES (?, ?, ?)',
        run.id,
        end.news,
        time.toISOString(),
      )
    }
    const isWaiting = app.db.get('SELECT 1 FROM standing_news WHERE standing_id = ?', run.id) !== undefined
    if (!isWaiting) endFailures(app, run.id)
    else if (!isLoginRetryOfWorker(app, run.id, time)) {
      app.db.run('UPDATE standing_tasks SET is_login_retry = 0 WHERE id = ?', run.id)
    }
  })
}

/** The worker starts directly after this check. If its login fails again, that must count. */
function isLoginRetryOfWorker(app: App, id: number, time: Date): boolean {
  const last = app.db.get<{ kind: Kind; outcome: StandingOutcome | null }>(
    'SELECT kind, outcome FROM standing_runs WHERE standing_id = ? ORDER BY id DESC LIMIT 1',
    id,
  )
  return last?.kind === 'worker' && last.outcome === 'login' && isDue(app, id, 'worker', time)
}

/** After an error of the database. It counts as a failure, so that the task waits before its next run. */
function saveNotSaved(app: App, run: Run, reason: unknown, time: Date): void {
  const error = cutToLine(`The run was not saved. ${messageOf(reason)}`, MAX_ERROR)
  app.log('error', 'standing.save', { key: standingKey(run.id), error })
  try {
    app.db.tx(() => {
      if (!isCurrent(app, run)) return
      endMarks(app, run.id)
      const rowId = run.rowId ?? insertRun(app, run)
      saveRun(app, rowId, { outcome: countFailure(app, run, rowId, { error, isLogin: false }, time), error }, time)
    })
  } catch (second) {
    app.log('error', 'standing.save', { key: standingKey(run.id), error: messageOf(second) })
  }
}

function saveWorker(app: App, run: Run, result: CommandResult, time: Date, stopLog: string): void {
  if (result.kind === 'stopped') {
    return saveEnd(app, run, time, () => ({ outcome: 'stopped', log: stopLog }))
  }
  const end = readResult(result, time)
  try {
    saveEnd(app, run, time, () => applyEnd(app, run, end, time))
  } catch (error) {
    const reason = cutToLine(`The result was not saved. ${messageOf(error)}`, MAX_ERROR)
    const failed = { ...end, kind: 'failed' as const, error: reason }
    saveEnd(app, run, time, () => applyEnd(app, run, failed, time))
  }
}

interface RunEnd {
  outcome: StandingOutcome
  log?: string
  error?: string
  ticketId?: number
  questionNumber?: number
  denied?: string[]
  tokens?: WorkerEnd['tokens']
}

/** The marks, the effect and the row of the run in one transaction. */
function saveEnd(app: App, run: Run, time: Date, effect: () => RunEnd): void {
  app.db.tx(() => {
    if (!isCurrent(app, run)) return
    endMarks(app, run.id)
    saveRun(app, run.rowId!, effect(), time)
  })
}

function saveRun(app: App, rowId: number, end: RunEnd, time: Date): void {
  const { outcome, log = '', error = null, ticketId = null, questionNumber = null, denied = [], tokens = null } = end
  app.db.run(
    `UPDATE standing_runs SET ended_at = ?, outcome = ?, log = ?, error = ?, ticket_id = ?, question_number = ?,
       denied_json = ?, input_tokens = ?, cached_tokens = ?, output_tokens = ?
     WHERE id = ?`,
    time.toISOString(),
    outcome,
    log,
    error,
    ticketId,
    questionNumber,
    JSON.stringify(denied),
    tokens?.input ?? null,
    tokens?.cached ?? null,
    tokens?.output ?? null,
    rowId,
  )
}

function applyEnd(app: App, run: Run, end: WorkerEnd, time: Date): RunEnd {
  const { denied, tokens } = end
  if (end.kind === 'result') {
    for (const { id } of run.news) app.db.run('DELETE FROM standing_news WHERE id = ?', id)
    endFailures(app, run.id)
    return { denied, tokens, ...applyResult(app, run, end.result, time) }
  }
  const { error } = end
  if (end.kind === 'limited') {
    const until = end.until?.toISOString() ?? after(time, LIMIT_MINUTES * MINUTE_MS)
    app.db.run('UPDATE standing_tasks SET limited_until = ? WHERE id = ?', until, run.id)
    return { denied, tokens, outcome: 'limited', error }
  }
  const outcome = countFailure(app, run, run.rowId!, { error, isLogin: end.kind === 'login' }, time)
  return { denied, tokens, outcome, error }
}

function applyResult(app: App, run: Run, result: WorkerResult, time: Date): RunEnd {
  const { log } = result
  const task = standingById(app, run.id)
  if (result.result === 'ticket') {
    const { title, description, priority } = result.ticket
    const isDeclared = priority !== null && declaredPriorities(run.content.instructions).includes(priority)
    const { key } = createTicket(app, { type: 'agent', threadId: null }, {
      clientId: null,
      projectId: task.project_id,
      title,
      description,
      status: 'todo',
      priority: isDeclared ? priority : 'medium',
      tags: [],
      mediaIds: [],
      claim: false,
      standing: { id: run.id, version: run.version },
    })
    const ticket = ticketByKey(app, key)
    addTicketItem(app, ticket)
    return { outcome: 'ticket', log, ticketId: ticket.id }
  }
  if (result.result === 'question') {
    // No worker would read the answer.
    if (task.state === 'ended' || hasReachedEnd(task, time.toISOString())) {
      return { outcome: 'question', log: cutToLine(`${log} Question: ${result.question.question}`, MAX_ENDED_LOG) }
    }
    const question = { ...result.question, ticketKey: null, blocking: false, mediaIds: [] }
    return { outcome: 'question', log, questionNumber: askStandingQuestion(app, task, question) }
  }
  return { outcome: result.result, log }
}

/** After a good run. */
function endFailures(app: App, id: number): void {
  app.db.run('UPDATE standing_tasks SET failures = 0, is_login_retry = 0, retry_at = NULL, error = NULL WHERE id = ?', id)
}

/** The first failure for the login does not count, because its reason is often gone after a short time. */
function countFailure(
  app: App,
  run: Run,
  rowId: number,
  { error, isLogin }: { error: string; isLogin: boolean },
  time: Date,
): 'failed' | 'login' {
  const task = standingById(app, run.id)
  if (isLogin && task.is_login_retry === 0) {
    const retryAt = after(time, app.config.timing.loginRetryMs)
    app.db.run('UPDATE standing_tasks SET is_login_retry = 1, retry_at = ?, error = ? WHERE id = ?', retryAt, error, run.id)
    return 'login'
  }
  const failures = task.failures + 1
  const minutes = RETRY_MINUTES[failures - 1]
  app.db.run(
    'UPDATE standing_tasks SET failures = ?, is_login_retry = 0, retry_at = ?, error = ? WHERE id = ?',
    failures,
    minutes === undefined ? null : after(time, minutes * MINUTE_MS),
    error,
    run.id,
  )
  if (minutes === undefined && task.state === 'active') {
    const isOver = hasReachedEnd(task, time.toISOString())
    if (isOver) endByTime(app, run.id)
    else pause(app, run.id, 'board', 'failures')
    notifyStandingFailed(app, { ...task, name: run.content.name }, rowId, failures, isOver ? 'Ended' : 'Paused')
  }
  return 'failed'
}
