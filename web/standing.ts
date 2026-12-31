import { h } from 'preact'
import type {
  PrCheck,
  StandingContent,
  StandingSummary,
  StandingDetail,
  StandingEnd,
  EditStandingBody,
  StandingRun,
} from '../src/shared/types.ts'
import { LIMITS, PR_EVENTS } from '../src/shared/types.ts'
import { lengthText } from '../src/shared/time.ts'
import { api, Failure } from './api.ts'
import { formatDate } from './dates.ts'
import { startChange, startInput } from './schedule.ts'

// Markdown can hide link targets, definitions and fence metadata the worker reads.
export function InstructionSource({ text }: { text: string }) {
  return h('p', null, text)
}

type State = Pick<
  StandingSummary,
  'pauseReason' | 'state' | 'pausedBy' | 'heldUntil' | 'waitsFor' | 'running' | 'needsApproval' | 'isEnding'
>

export function standingState(task: State) {
  if (task.state === 'ended') return 'Ended'
  if (task.state === 'draft') return 'Draft'
  if (task.pauseReason === 'failures') return 'Paused after failures'
  if (task.needsApproval) return 'Changed'
  if (task.state === 'paused') return task.pausedBy === 'agent' ? 'Paused by agent' : 'Paused'
  if (task.heldUntil) return 'Worker paused'
  if (task.running) return task.running === 'check' ? 'Checking' : 'Worker running'
  if (task.waitsFor) return task.waitsFor === 'daily_limit' ? 'Daily limit' : 'Usage limit'
  if (task.isEnding) return 'Ending'
  return 'Active'
}

export function needsReview(task: State) {
  return task.needsApproval || task.pauseReason === 'failures'
}

export function outcome(run: StandingRun) {
  if (!run.outcome) return 'Running'
  return {
    nothing: 'No action',
    done: 'Done',
    ticket: 'Ticket created',
    // After the end of the task a question goes only to the log.
    question: run.questionKey ? 'Question asked' : 'Question logged',
    failed: 'Failed',
    stopped: 'Stopped',
    limited: 'Usage limit',
    login: 'Sign-in failed',
  }[run.outcome]
}

export function values(content: StandingContent) {
  const { check } = content
  return {
    Permissions: content.permissions,
    Name: [content.name],
    Instructions: content.instructions.split('\n'),
    'Check script': check.kind === 'script' ? check.script.split('\n') : [],
    'Open pull requests on GitHub': check.kind === 'prs' ? pullRequestChoices(check) : [],
    'Check interval': [content.intervalMinutes + ' min'],
    'Starts per day': [String(content.maxStartsPerDay)],
    'Check time limit': [content.checkLimitMinutes + ' min'],
    'Worker time limit': [content.workerLimitMinutes + ' min'],
    End: [endText(content.end)],
    Model: [content.model],
    'Worker command': content.workerCommand.map((arg) => JSON.stringify(arg)),
    Environment: Object.entries(content.env).map(([name, value]) => name + '=' + JSON.stringify(value)),
  }
}

function endText(end: StandingEnd | null) {
  if (!end) return 'None'
  return end.kind === 'after' ? lengthText(end.minutes) + ' after Start' : formatDate(new Date(end.at), 'exact')
}

export function hasPastEnd({ end }: StandingContent, now = Date.now()) {
  return end?.kind === 'at' && Date.parse(end.at) <= now
}

// Keep each choice on its own line so the comparison shows exactly which
// repositories and events changed.
function pullRequestChoices(check: PrCheck) {
  const { kind, repos, author, events, withBots, ...rest } = check
  // A new field must be shown here before the user can approve it.
  rest satisfies Record<string, never>
  return [
    ...(repos.length ? repos.map((repo) => 'Repository: ' + repo) : ['Repositories: all']),
    'Author: ' + (author ?? 'All authors'),
    ...events.map((event) => 'Event: ' + event),
    withBots ? 'Bots: count' : 'Bots: do not count',
  ]
}

export function changes(before: StandingContent, after: StandingContent) {
  const prior = values(before)
  const next = values(after)
  return (Object.keys(next) as (keyof typeof next)[]).flatMap((field) => {
    const a = prior[field],
      b = next[field]
    return a.length === b.length && a.every((line, i) => line === b[i]) ? [] : [{ field, lines: diffLines(a, b) }]
  })
}

// Keep line numbers for review. Limit the common subsequence table for scripts
// with thousands of lines. A large replacement still shows every changed line.
export function diffLines(a: string[], b: string[]) {
  let first = 0,
    endA = a.length,
    endB = b.length
  while (first < endA && a[first] === b[first]) first++
  while (endA > first && endB > first && a[endA - 1] === b[endB - 1]) {
    endA--
    endB--
  }
  const width = endB - first + 1
  const size = width * (endA - first + 1)
  const table = size <= 1_000_000 ? new Uint32Array(size) : null
  const at = (i: number, j: number) => (i - first) * width + j - first
  if (table) {
    for (let i = endA - 1; i >= first; i--)
      for (let j = endB - 1; j >= first; j--) {
        table[at(i, j)] =
          a[i] === b[j] ? 1 + table[at(i + 1, j + 1)] : Math.max(table[at(i + 1, j)], table[at(i, j + 1)])
      }
  }
  const lines: { added: boolean; number: number; text: string }[] = []
  let i = first,
    j = first
  while (i < endA || j < endB) {
    if (i < endA && j < endB && a[i] === b[j]) {
      i++
      j++
    } else if (i < endA && (j === endB || !table || table[at(i + 1, j)] >= table[at(i, j + 1)])) {
      lines.push({ added: false, number: i + 1, text: a[i++] })
    } else lines.push({ added: true, number: j + 1, text: b[j++] })
  }
  return lines
}

export function editFields(task: Pick<StandingDetail, 'version' | 'content'>) {
  const c = task.content
  return {
    baseVersion: task.version,
    name: c.name,
    instructions: c.instructions,
    permissions: c.permissions.join('\n'),
    script: c.check.kind === 'script' ? c.check.script : null,
    prs:
      c.check.kind === 'prs'
        ? {
            repos: c.check.repos.join('\n'),
            author: c.check.author ?? '',
            events: c.check.events,
            withBots: c.check.withBots,
          }
        : null,
    model: c.model,
    intervalMinutes: String(c.intervalMinutes),
    maxStartsPerDay: String(c.maxStartsPerDay),
    checkLimitMinutes: String(c.checkLimitMinutes),
    workerLimitMinutes: String(c.workerLimitMinutes),
    end: endFields(c.end) as EndDraft | null,
  }
}

const UNITS = { min: 1, h: 60, d: 1440 }
export const endUnits = Object.keys(UNITS) as (keyof typeof UNITS)[]

export interface EndDraft {
  kind: 'none' | 'after' | 'at'
  count: string
  unit: keyof typeof UNITS
  at: string
  // The exact time and its text when the form opened. A repeated hour can denote two times.
  stored: { at: string; text: string } | null
}

function endFields(end: StandingEnd | null): EndDraft {
  const [count = '', unit = 'h'] = end?.kind === 'after' ? lengthText(end.minutes).split(' ') : []
  const stored = end?.kind === 'at' ? { at: end.at, text: startInput(end.at) } : null
  return { kind: end?.kind ?? 'none', count, unit: unit as EndDraft['unit'], at: stored?.text ?? '', stored }
}

function isEndDraft(end: EndDraft) {
  const { kind, count, unit, at, stored } = end
  return (
    ['none', 'after', 'at'].includes(kind) &&
    endUnits.includes(unit) &&
    typeof count === 'string' &&
    typeof at === 'string' &&
    (stored === null || (typeof stored?.at === 'string' && typeof stored.text === 'string'))
  )
}

// A draft can come from another time zone, where the text of the stored time was different.
// A date that the user typed stays, and without the stored time it cannot match that by accident.
function endInThisZone(end: EndDraft): EndDraft {
  const { at, stored } = end
  if (!stored) return end
  const text = startInput(stored.at)
  if (text === stored.text) return end
  return at === stored.text ? { ...end, at: text, stored: { at: stored.at, text } } : { ...end, stored: null }
}

export const mostOf = (unit: EndDraft['unit']) => Math.floor(LIMITS.endMinutes / UNITS[unit])

export function endError({ kind, at, stored }: EndDraft, now = Date.now()) {
  return (kind === 'at' && startChange(at, stored?.text, now, 'end').error) || ''
}

function endBody({ kind, count, unit, at, stored }: EndDraft): StandingEnd | null {
  if (kind === 'none') return null
  if (kind === 'after') return { kind, minutes: Number(count) * UNITS[unit] }
  if (stored && at === stored.text) return { kind, at: stored.at }
  return { kind, at: startChange(at, '', 0).startAt! }
}

export type StandingDraft = ReturnType<typeof editFields>

export type PullRequestDraft = NonNullable<StandingDraft['prs']>

export function repositories(text: string) {
  return text
    .split(/[,\n]/)
    .map((repo) => repo.trim())
    .filter(Boolean)
}

export function readStandingDraft(
  raw: string | null,
  task?: Pick<StandingDetail, 'version' | 'content'>,
): StandingDraft | null {
  if (!raw) return null
  try {
    const data = JSON.parse(raw)
    if (
      Number.isSafeInteger(data.baseVersion) &&
      data.baseVersion > 0 &&
      [
        'name',
        'instructions',
        'permissions',
        'model',
        'intervalMinutes',
        'maxStartsPerDay',
        'checkLimitMinutes',
        'workerLimitMinutes',
      ].every((k) => typeof data[k] === 'string') &&
      (data.script === null || typeof data.script === 'string')
    ) {
      // Older drafts kept only the script. Fill in the check from the same
      // version, never from a later edit that the user has not reviewed.
      if (task && task.version === data.baseVersion) {
        if ((data.script === null) !== (task.content.check.kind === 'prs')) return null
        data.prs ??= editFields(task).prs
        data.end ??= editFields(task).end
      }
      const prs = data.prs
      if (
        prs != null &&
        (data.script !== null ||
          typeof prs.repos !== 'string' ||
          typeof prs.author !== 'string' ||
          typeof prs.withBots !== 'boolean' ||
          !Array.isArray(prs.events) ||
          !prs.events.every((event: unknown) => PR_EVENTS.some((known) => known === event)))
      )
        return null
      if (data.end != null && !isEndDraft(data.end)) return null
      return { ...data, prs: prs ?? null, end: data.end ? endInThisZone(data.end) : null }
    }
  } catch {
    /* An incomplete draft cannot be used. */
  }
  return null
}

export function editBody(data: StandingDraft): EditStandingBody {
  const { prs, script } = data
  const check = prs
    ? {
        kind: 'prs' as const,
        repos: repositories(prs.repos),
        author: prs.author.trim() || null,
        events: prs.events,
        withBots: prs.withBots,
      }
    : script !== null
      ? { kind: 'script' as const, script }
      : null
  return {
    baseVersion: data.baseVersion,
    name: data.name,
    instructions: data.instructions,
    permissions: data.permissions
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean),
    ...(check && { check }),
    model: data.model,
    intervalMinutes: Number(data.intervalMinutes),
    maxStartsPerDay: Number(data.maxStartsPerDay),
    checkLimitMinutes: Number(data.checkLimitMinutes),
    workerLimitMinutes: Number(data.workerLimitMinutes),
    ...(data.end && { end: endBody(data.end) }),
  }
}

interface ReviewState {
  reviewed: StandingDetail
  conflict: boolean
  editor: { key: string; version: number } | null
}

// On mount reviewed is the live task. An open editor may stay on its original
// version during live changes, but a history entry cannot open it on a new one.
export function standingReview(live: StandingDetail, { reviewed, conflict, editor }: ReviewState) {
  const ended = live.state === 'ended'
  const stale = !ended && live.version !== reviewed.version
  const task = stale ? reviewed : live
  const ending = !ended && live.isEnding
  const editing = !ended && !ending && editor?.key === task.key && editor.version === task.version
  const current = !ended && !stale && !conflict
  const canEnd = current && !editing
  const canOpen = canEnd && !ending
  return {
    task,
    ended,
    stale,
    ending,
    editing,
    canEnd,
    canOpen,
    canStart: canOpen && (task.state !== 'active' || !!task.heldUntil),
    canSave: (baseVersion: number) => current && editing && baseVersion === task.version,
    canTakePause:
      canOpen &&
      task.state === 'paused' &&
      task.pausedBy === 'agent' &&
      task.pauseReason === null &&
      task.version === task.approvedVersion,
  }
}

export function clearStandingDraft(key: string, data: StandingDraft) {
  const storage = 'standing:' + key
  if (localStorage.getItem(storage) === JSON.stringify(data)) localStorage.removeItem(storage)
}

export async function approve(review: StandingDetail) {
  try {
    return { task: await api.startStanding(review.key, review.version), conflict: false }
  } catch (error) {
    if (!(error instanceof Failure && error.status === 409 && error.message.includes('has a newer version'))) throw error
    // The page refreshes its live copy after every action. Only Review may
    // switch the approval screen to that newer version.
    return { task: review, conflict: true }
  }
}
