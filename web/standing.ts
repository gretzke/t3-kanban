import { h } from 'preact'
import type {
  PrCheck,
  StandingContent,
  StandingSummary,
  StandingDetail,
  EditStandingBody,
  StandingRun,
} from '../src/shared/types.ts'
import { PR_EVENTS } from '../src/shared/types.ts'
import { prCheckLines } from '../src/shared/checks.ts'
import { api, Failure } from './api.ts'

// Markdown can hide link targets, definitions and fence metadata the worker reads.
export function InstructionSource({ text }: { text: string }) {
  return h('p', null, text)
}

type State = Pick<
  StandingSummary,
  'pauseReason' | 'state' | 'pausedBy' | 'heldUntil' | 'waitsFor' | 'running' | 'needsApproval'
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
    question: 'Question asked',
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
    // One of both is empty.
    'Check script': check.kind === 'script' ? check.script.split('\n') : [],
    'Open pull requests on GitHub': check.kind === 'prs' ? prCheckLines(check) : [],
    'Check interval': [content.intervalMinutes + ' min'],
    'Starts per day': [String(content.maxStartsPerDay)],
    'Check time limit': [content.checkLimitMinutes + ' min'],
    'Worker time limit': [content.workerLimitMinutes + ' min'],
    Model: [content.model],
    'Worker command': content.workerCommand.map((arg) => JSON.stringify(arg)),
    Environment: Object.entries(content.env).map(([name, value]) => name + '=' + JSON.stringify(value)),
  }
}

// Repository order does not affect the search. Keep each choice on its own
// line so the comparison shows exactly which repositories and events changed.
function pullRequestChoices(check: PrCheck) {
  return [
    ...(check.repos.length ? [...check.repos].sort().map((repo) => 'Repository: ' + repo) : ['Repositories: all']),
    'Author: ' + (check.author ?? 'all'),
    ...check.events.map((event) => 'Event: ' + event),
    check.withBots ? 'Bots: count' : 'Bots: do not count',
  ]
}

export function changes(before: StandingContent, after: StandingContent) {
  const prior = values(before)
  const next = values(after)
  if (before.check.kind === 'prs' && after.check.kind === 'prs') {
    prior['Open pull requests on GitHub'] = pullRequestChoices(before.check)
    next['Open pull requests on GitHub'] = pullRequestChoices(after.check)
  }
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
  }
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
      return { ...data, prs: prs ?? null }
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
  const editing = !ended && editor?.key === task.key && editor.version === task.version
  const current = !ended && !stale && !conflict
  const canOpen = current && !editing
  return {
    task,
    ended,
    stale,
    editing,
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
    if (!(error instanceof Failure && error.status === 409)) throw error
    // The page refreshes its live copy after every action. Only Review may
    // switch the approval screen to that newer version.
    return { task: review, conflict: true }
  }
}
