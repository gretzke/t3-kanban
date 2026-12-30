import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { buffer, text as textOf } from 'node:stream/consumers'
import { CHECK_LIMITS, type PrCheck, type PrEvent } from '../shared/types.ts'

/*
 * The built-in check for pull requests. The runner starts it as a program of its own, with the contract of each
 * other check: news on stdout, the state in the file KANBAN_STATE, and an exit code. The argument is the definition
 * from the approved version. Texts of pull requests go only into the output.
 */

const MAX_PULLS = 200
const DETAILS_IN_QUERY = 10
const MAX_LINE_BYTES = 40 * 1024
const MAX_OUTPUT_BYTES = CHECK_LIMITS.outputBytes - 10 * 1024
const MAX_TEXT = 4000
const MAX_SHORT_TEXT = 300
const MAX_FAILED_CHECKS = 20
const MAX_CHECK_NAME = 100
const MAX_FORGOTTEN = 300
const FORGET_MS = 7 * 24 * 3_600_000

/* The queries */

const ACTOR = '{ __typename login }'
const IDENTITY = 'id number title url state updatedAt headRefOid repository { nameWithOwner }'

/**
 * The advanced search needs OR between repositories. In the other one the meaning of a space can change. The search
 * finds nothing in a repository that is gone or has another name, so the query also asks for each one.
 */
const searchQuery = (repos: string[]) => `query($q: String!, $after: String${repos.map((_, n) => `, $owner${n}: String!, $name${n}: String!`).join('')}) {
  viewer { login }
  ${repos.map((_, n) => `r${n}: repository(owner: $owner${n}, name: $name${n}) { nameWithOwner }`).join('\n  ')}
  search(query: $q, type: ISSUE_ADVANCED, first: 25, after: $after) {
    issueCount
    pageInfo { hasNextPage endCursor }
    nodes { ... on PullRequest {
      ${IDENTITY} author ${ACTOR} isDraft mergeable reviewDecision
      latestOpinionatedReviews(first: 50, writersOnly: true) { nodes { id state submittedAt author ${ACTOR} commit { oid } } }
      commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
    } }
  }
}`

const DETAILS = `query($ids: [ID!]!) {
  nodes(ids: $ids) { ... on PullRequest {
    id
    reviews(last: 50) { nodes { id state body url submittedAt author ${ACTOR} commit { oid } } }
    comments(last: 50) { nodes { id body url createdAt author ${ACTOR} } }
    reviewThreads(last: 100) {
      pageInfo { hasPreviousPage startCursor }
      nodes {
        isResolved path line
        opening: comments(first: 1) { nodes { author ${ACTOR} } }
        comments(last: 10) { nodes { id body url createdAt author ${ACTOR} } }
      }
    }
    commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 100) { nodes {
      __typename
      ... on CheckRun { name conclusion }
      ... on StatusContext { context state }
    } } } } } }
  } }
}`

const OLDER_THREADS = `query($id: ID!, $before: String!) {
  node(id: $id) { ... on PullRequest {
    reviewThreads(last: 100, before: $before) {
      pageInfo { hasPreviousPage startCursor }
      nodes { isResolved opening: comments(first: 1) { nodes { author ${ACTOR} } } }
    }
  } }
}`

const ENDED = `query($ids: [ID!]!) {
  nodes(ids: $ids) { ... on PullRequest {
    ${IDENTITY} author { login } closedAt mergedBy { login } mergeCommit { oid }
  } }
}`

/* What the answers become */

interface Pull {
  id: string
  name: string
  url: string
  title: string
  author: string
  updatedAt: string
  headCommit: string
  isOpen: boolean
}

interface OpenPull extends Pull {
  isDraft: boolean
  reviewDecision: string | null
  mergeable: string
  checks: 'passed' | 'failed' | 'pending' | 'none'
  approvals: { hash: string; by: string; commit: string | null; at: string }[]
}

interface EndedPull extends Pull {
  commit: string | null
  by: string | null
  at: string
  isMerged: boolean
}

interface Details {
  /** Reviews and comments. Without an entry it is no news. One that waits is news if its thread opens again. */
  texts: { hash: string; entry: Entry | null; isWaiting: boolean }[]
  failedChecks: string[]
  unresolvedThreads: number
  unresolvedBotThreads: number
}

type Entry = { event: PrEvent; at?: string } & Record<string, unknown>

/** What the state has for a pull request. */
interface Known {
  /** Empty if something waits that did not fit into the output. */
  updatedAt: string
  /** Hashes of the reviews and comments that the last answer had and that need no news any more. */
  texts: string[]
  /** Hashes that were in an answer before. After a deletion GitHub gives an older comment again. */
  forgotten: string[]
  /** Hashes of the reviews that approve. */
  approvals: string[]
  /** The state of an approved pull request that was told last. */
  settled: string | null
  /** The head commit whose failure was told. */
  failedCommit: string | null
  hasConflict: boolean
  /** It was closed without a merge, and that was told. It can open again. */
  isClosed: boolean
  /** Since then it is not in the search. After 7 days it leaves the state. */
  missingSince: string | null
}

const UNKNOWN: Known = {
  updatedAt: '',
  texts: [],
  forgotten: [],
  approvals: [],
  settled: null,
  failedCommit: null,
  hasConflict: false,
  isClosed: false,
  missingSince: null,
}

type State = Map<string, Known>

class CheckError extends Error {
  readonly code: number

  constructor(message: string, code = 1) {
    super(message)
    this.code = code
  }
}

/* The calls of gh */

type Fields = Record<string, unknown>

/** Each variable is a text for gh, so no value has a special meaning. */
async function query(text: string, variables: [string, string][]): Promise<Fields> {
  const { code, output, errorText } = await gh([
    'api',
    'graphql',
    ...[['query', text] as const, ...variables].flatMap(([name, value]) => ['-f', `${name}=${value}`]),
  ])
  const answer = parse(output)
  const errors = Array.isArray(answer?.errors) ? answer.errors : []
  // gh also fails for a pull request that is gone. GitHub gives null for it, and the other ones are complete.
  const isComplete = answer !== null && (errors.length > 0 ? errors.every((error) => isGone(error, answer.data)) : code === 0)
  if (isComplete) return record(answer, 'data')
  const messages = errors.map((error) => (isRecord(error) ? String(error.message) : '')).join('\n')
  throw new CheckError(errorText.trim() || messages.trim() || 'gh gave an answer that is not JSON', code || 1)
}

function gh(args: string[]): Promise<{ code: number; output: string; errorText: string }> {
  const child = spawn('gh', args, { shell: false, stdio: ['ignore', 'pipe', 'pipe'] })
  const ended = new Promise<number>((resolve, reject) => {
    child.on('error', (error) => reject(new CheckError(`The program gh did not start. ${error.message}`)))
    child.on('close', (code) => resolve(code ?? 1))
  })
  return Promise.all([ended, buffer(child.stdout), textOf(child.stderr)]).then(([code, output, errorText]) => ({
    code,
    output: output.toString('utf8'),
    errorText,
  }))
}

function parse(text: string): Fields | null {
  try {
    const value: unknown = JSON.parse(text)
    return isRecord(value) ? value : null
  } catch {
    return null
  }
}

/** The error of a whole pull request, and not of a part of it. */
function isGone(error: unknown, data: unknown): boolean {
  if (!isRecord(error) || error.type !== 'NOT_FOUND' || !Array.isArray(error.path) || error.path.length !== 2) return false
  const [field, index] = error.path as unknown[]
  return field === 'nodes' && typeof index === 'number' && isRecord(data) && Array.isArray(data.nodes) && data.nodes[index] === null
}

/* Checked reading of an answer. A missing field ends the check, so that it never counts as "nothing new". */

function isRecord(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const wrong = (name: string) => new CheckError(`The answer of GitHub has no valid "${name}"`)

function record(from: Fields, name: string): Fields {
  const value = from[name]
  if (!isRecord(value)) throw wrong(name)
  return value
}

/** The field is there, but it can be null. */
function optionalRecord(from: Fields, name: string): Fields | null {
  return from[name] === null ? null : record(from, name)
}

function string(from: Fields, name: string): string {
  const value = from[name]
  if (typeof value !== 'string') throw wrong(name)
  return value
}

function optionalString(from: Fields, name: string): string | null {
  return from[name] === null ? null : string(from, name)
}

function boolean(from: Fields, name: string): boolean {
  const value = from[name]
  if (typeof value !== 'boolean') throw wrong(name)
  return value
}

function list(from: Fields, name: string): (Fields | null)[] {
  const value = from[name]
  if (!Array.isArray(value) || !value.every((item) => item === null || isRecord(item))) throw wrong(name)
  return value
}

/** The entries of a connection. */
function nodes(from: Fields, name: string): Fields[] {
  return list(record(from, name), 'nodes').filter((node) => node !== null)
}

/** The account of a deleted user is null. */
function loginOf(from: Fields, name = 'author'): string {
  const actor = optionalRecord(from, name)
  return actor === null ? 'ghost' : string(actor, 'login')
}

function isBot(from: Fields): boolean {
  return optionalRecord(from, 'author')?.__typename === 'Bot'
}

function rollupOf(pull: Fields): Fields | null {
  const [last] = nodes(pull, 'commits')
  return last === undefined ? null : optionalRecord(record(last, 'commit'), 'statusCheckRollup')
}

/** An id goes back to GitHub as a variable, so it must look like one. */
function idOf(from: Fields): string {
  const id = string(from, 'id')
  if (!/^[A-Za-z0-9_=+/-]{1,200}$/.test(id)) throw wrong('id')
  return id
}

const hashOf = (id: string): string => createHash('sha256').update(id).digest('hex').slice(0, 10)

/** Cuts also by the size in JSON, where a control character has six bytes. So each entry fits into a line. */
function cut(text: string, max: number): string {
  let part = text.slice(0, max)
  while (jsonBytes(part) > 4 * max) part = part.slice(0, part.length / 2)
  if (part.length === text.length) return text
  // The cut can leave half of a character at the end.
  return `${part.replace(/[\uD800-\uDBFF]$/, '')} [cut, the text has ${text.length} characters]`
}

function toPull(pull: Fields): Pull {
  const number = pull.number
  if (typeof number !== 'number') throw wrong('number')
  return {
    id: idOf(pull),
    name: `${string(record(pull, 'repository'), 'nameWithOwner')}#${number}`,
    url: string(pull, 'url'),
    title: cut(string(pull, 'title'), MAX_SHORT_TEXT),
    author: loginOf(pull),
    updatedAt: string(pull, 'updatedAt'),
    headCommit: string(pull, 'headRefOid'),
    isOpen: string(pull, 'state') === 'OPEN',
  }
}

const CHECKS = { SUCCESS: 'passed', FAILURE: 'failed', ERROR: 'failed', PENDING: 'pending', EXPECTED: 'pending' } as const

function toOpenPull(pull: Fields, withBots: boolean): OpenPull {
  const rollup = rollupOf(pull)
  const checks = rollup === null ? 'none' : CHECKS[string(rollup, 'state') as keyof typeof CHECKS]
  if (checks === undefined) throw wrong('state')
  const approvals = nodes(pull, 'latestOpinionatedReviews').filter(
    (review) => string(review, 'state') === 'APPROVED' && (withBots || !isBot(review)),
  )
  return {
    ...toPull(pull),
    isDraft: boolean(pull, 'isDraft'),
    reviewDecision: optionalString(pull, 'reviewDecision'),
    mergeable: string(pull, 'mergeable'),
    checks,
    approvals: approvals.map((review) => ({
      hash: hashOf(string(review, 'id')),
      by: loginOf(review),
      commit: commitOf(review, 'commit'),
      at: string(review, 'submittedAt'),
    })),
  }
}

function commitOf(from: Fields, name: string): string | null {
  const commit = optionalRecord(from, name)
  return commit === null ? null : string(commit, 'oid')
}

/* Reading GitHub */

async function searchPulls(check: PrCheck): Promise<{ me: string; pulls: OpenPull[] }> {
  const { repos, author, withBots } = check
  const places = repos.length === 0 ? '' : ` (${repos.map((repo) => `repo:${repo}`).join(' OR ')})`
  const words = `is:pr is:open archived:false${places}${author === null ? '' : ` author:${author}`}`
  const found = new Map<string, OpenPull>()
  let after: string | null = null
  for (;;) {
    const data: Fields = await query(
      searchQuery(after === null ? repos : []),
      after === null ? [['q', words], ...repos.flatMap(repoVariables)] : [['q', words], ['after', after]],
    )
    if (after === null) checkNames(repos, data)
    const search = record(data, 'search')
    if (typeof search.issueCount !== 'number') throw wrong('issueCount')
    for (const node of nodes(data, 'search')) {
      const pull = toOpenPull(node, withBots)
      found.set(pull.id, pull)
    }
    if (search.issueCount > MAX_PULLS || found.size > MAX_PULLS) {
      throw new CheckError(`More than ${MAX_PULLS} open pull requests. Choose fewer repositories or an author.`)
    }
    const page = record(search, 'pageInfo')
    if (!boolean(page, 'hasNextPage')) return { me: string(record(data, 'viewer'), 'login'), pulls: [...found.values()] }
    after = string(page, 'endCursor')
  }
}

function repoVariables(repo: string, index: number): [string, string][] {
  const [owner, name] = repo.split('/') as [string, string]
  return [[`owner${index}`, owner], [`name${index}`, name]]
}

/** GitHub also answers to the old name of a repository. */
function checkNames(repos: string[], data: Fields): void {
  repos.forEach((repo, index) => {
    const name = string(record(data, `r${index}`), 'nameWithOwner')
    if (name.toLowerCase() !== repo.toLowerCase()) throw new CheckError(`${repo} is now ${name}. Change the check.`)
  })
}

/** For each id its pull request, or null if GitHub does not know it any more. */
async function readNodes(text: string, ids: string[]): Promise<Map<string, Fields | null>> {
  const found = new Map<string, Fields | null>()
  for (let start = 0; start < ids.length; start += DETAILS_IN_QUERY) {
    const part = ids.slice(start, start + DETAILS_IN_QUERY)
    const answer = list(await query(text, part.map((id) => ['ids[]', id])), 'nodes')
    if (answer.length !== part.length) throw wrong('nodes')
    part.forEach((id, index) => found.set(id, answer[index]!))
  }
  return found
}

/** GitHub does not know a pull request without details any more. */
async function readDetails(pulls: OpenPull[], me: string, withBots: boolean): Promise<Map<string, Details>> {
  const found = await readNodes(DETAILS, pulls.map(({ id }) => id))
  const details = new Map<string, Details>()
  for (const { id, approvals } of pulls) {
    const pull = found.get(id)!
    if (pull === null) continue
    const threads = nodes(pull, 'reviewThreads')
    // The number must be complete before a worker merges. For news the last page is enough.
    const older = approvals.length > 0 ? await olderThreads(id, record(pull, 'reviewThreads')) : []
    const open = [...older, ...threads].filter((thread) => !boolean(thread, 'isResolved'))
    const ofBots = open.filter((thread) => nodes(thread, 'opening').some(isBot)).length
    details.set(id, {
      texts: [...reviewTexts(pull), ...commentTexts(pull), ...threads.flatMap(threadTexts)]
        .map(({ node, entry, isResolved = false }) => {
          const counts = loginOf(node) !== me && (withBots || !isBot(node))
          const isNews = counts && !isResolved
          return { hash: hashOf(string(node, 'id')), entry: isNews ? entry : null, isWaiting: counts && isResolved }
        })
        .sort((a, b) => Date.parse(a.entry?.at ?? '1970') - Date.parse(b.entry?.at ?? '1970')),
      failedChecks: failedChecks(pull),
      unresolvedThreads: withBots ? open.length : open.length - ofBots,
      unresolvedBotThreads: ofBots,
    })
  }
  return details
}

async function olderThreads(id: string, lastPage: Fields): Promise<Fields[]> {
  const threads: Fields[] = []
  let page = record(lastPage, 'pageInfo')
  while (boolean(page, 'hasPreviousPage')) {
    const data = await query(OLDER_THREADS, [['id', id], ['before', string(page, 'startCursor')]])
    const pull = record(data, 'node')
    threads.push(...nodes(pull, 'reviewThreads'))
    page = record(record(pull, 'reviewThreads'), 'pageInfo')
  }
  return threads
}

interface FoundText {
  node: Fields
  entry: Entry | null
  /** Its thread is resolved. */
  isResolved?: boolean
}

function reviewTexts(pull: Fields): FoundText[] {
  // A review that its author did not send yet is visible only to the author.
  const reviews = nodes(pull, 'reviews').filter((review) => string(review, 'state') !== 'PENDING')
  return reviews.map((node) => {
    const state = string(node, 'state')
    const body = string(node, 'body')
    const at = string(node, 'submittedAt')
    if (state !== 'CHANGES_REQUESTED' && body.trim() === '') return { node, entry: null }
    const entry = { event: 'comments' as const, by: loginOf(node), at, url: string(node, 'url'), review: state }
    return { node, entry: { ...entry, commit: commitOf(node, 'commit'), text: cut(body, MAX_TEXT) } }
  })
}

function commentTexts(from: Fields, place: Fields = {}): FoundText[] {
  return nodes(from, 'comments').map((node) => ({
    node,
    entry: {
      event: 'comments',
      by: loginOf(node),
      at: string(node, 'createdAt'),
      url: string(node, 'url'),
      ...place,
      text: cut(string(node, 'body'), MAX_TEXT),
    },
  }))
}

function threadTexts(thread: Fields): FoundText[] {
  const texts = commentTexts(thread, { path: cut(string(thread, 'path'), MAX_SHORT_TEXT), line: thread.line ?? null })
  return texts.map((text) => ({ ...text, isResolved: boolean(thread, 'isResolved') }))
}

const GOOD_ENDS = [null, 'SUCCESS', 'NEUTRAL', 'SKIPPED', 'STALE', 'PENDING', 'EXPECTED']

function failedChecks(pull: Fields): string[] {
  const rollup = rollupOf(pull)
  return (rollup === null ? [] : nodes(rollup, 'contexts'))
    .map((check) =>
      check.__typename === 'CheckRun'
        ? { name: string(check, 'name'), end: optionalString(check, 'conclusion') }
        : { name: string(check, 'context'), end: string(check, 'state') },
    )
    .filter(({ end }) => !GOOD_ENDS.includes(end))
    .slice(0, MAX_FAILED_CHECKS)
    .map(({ name }) => cut(name, MAX_CHECK_NAME))
}

async function readEnded(ids: string[]): Promise<Map<string, EndedPull | null>> {
  const found = await readNodes(ENDED, ids)
  const toEnded = (pull: Fields): EndedPull => ({
    ...toPull(pull),
    commit: commitOf(pull, 'mergeCommit'),
    by: optionalRecord(pull, 'mergedBy') && loginOf(pull, 'mergedBy'),
    at: optionalString(pull, 'closedAt') ?? '',
    isMerged: string(pull, 'state') === 'MERGED',
  })
  return new Map([...found].map(([id, pull]) => [id, pull && toEnded(pull)]))
}

/* News */

/** Something to tell. `tell` changes the state, also if the user does not want this event. */
interface News {
  entries: Entry[]
  tell(known: Known): void
}

function checkNews({ checks, headCommit }: OpenPull, { failedCommit }: Known): News[] {
  const news = (state: string, told: string | null): News => ({
    entries: [{ event: 'checks', state, commit: headCommit }],
    tell: (known) => (known.failedCommit = told),
  })
  if (checks === 'failed' && failedCommit !== headCommit) return [news('failed', headCommit)]
  return checks === 'passed' && failedCommit !== null ? [news('passed', null)] : []
}

function conflictNews({ mergeable }: OpenPull, { hasConflict }: Known): News[] {
  if (mergeable !== 'CONFLICTING' || hasConflict) return []
  return [{ entries: [{ event: 'conflict' }], tell: (known) => (known.hasConflict = true) }]
}

/** A new approval, or another state of an approved pull request when nothing in it is still open. */
function approvalNews(pull: OpenPull, { unresolvedThreads }: Details, known: Known): News[] {
  const { headCommit, checks, mergeable, isDraft, reviewDecision, approvals } = pull
  if (approvals.length === 0) return []
  const fresh = approvals.filter(({ hash }) => !known.approvals.includes(hash))
  const isSettled = checks !== 'pending' && mergeable !== 'UNKNOWN'
  const settled = JSON.stringify([headCommit, checks, mergeable, isDraft, reviewDecision, unresolvedThreads])
  const hasChanged = isSettled && settled !== known.settled
  if (fresh.length === 0 && !hasChanged) return []
  const entries: Entry[] = fresh.map(({ by, commit, at }) => ({ event: 'approval', by, commit, at }))
  return [
    {
      entries: entries.length > 0 ? entries : [{ event: 'approval', changed: true }],
      tell: (next) => {
        next.approvals = approvals.map(({ hash }) => hash)
        // When it is settled again it is news, also if it is the same as before this approval.
        next.settled = isSettled ? settled : null
      },
    },
  ]
}

function textNews({ texts }: Details, known: Known): News[] {
  const old = new Set([...known.texts, ...known.forgotten])
  return texts.flatMap(({ hash, entry }) =>
    entry === null || old.has(hash) ? [] : [{ entries: [entry], tell: (next) => void next.texts.push(hash) }],
  )
}

/** What the state keeps before something is told. */
function carryOver(pull: OpenPull, details: Details | undefined, known: Known): Known {
  const { mergeable, approvals, updatedAt } = pull
  return {
    ...known,
    ...(details && carryTexts(details, known)),
    updatedAt,
    approvals: approvals.map(({ hash }) => hash).filter((hash) => known.approvals.includes(hash)),
    hasConflict: known.hasConflict && mergeable !== 'MERGEABLE',
    isClosed: false,
    missingSince: null,
  }
}

function carryTexts(details: Details, known: Known): Pick<Known, 'texts' | 'forgotten'> {
  const old = new Set([...known.texts, ...known.forgotten])
  const texts = details.texts
    .filter(({ hash, entry, isWaiting }) => old.has(hash) || (entry === null && !isWaiting))
    .map(({ hash }) => hash)
  const present = new Set(texts)
  // The oldest ones are at the start.
  const forgotten = [...known.forgotten, ...known.texts].filter((hash) => !present.has(hash))
  return { texts, forgotten: forgotten.slice(-MAX_FORGOTTEN) }
}

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(toLine(value))
}

/** Always one line, also for programs that see a line break in one of these characters. */
function toLine(value: unknown): string {
  return JSON.stringify(value).replace(
    /[\x7f-\x9f\u2028\u2029]/g,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`,
  )
}

/** Not complete means that more news of this pull request comes with the next check. */
function lineOf(pull: OpenPull, details: Details, news: Entry[], isComplete: boolean): object {
  const { name, url, title, author, headCommit, isDraft, reviewDecision, checks, mergeable } = pull
  const { failedChecks, unresolvedThreads, unresolvedBotThreads } = details
  const approvals = pull.approvals.map(({ by, commit }) => ({ by, commit, isHead: commit === headCommit }))
  const facts = { pr: name, url, title, author, headCommit, isDraft, reviewDecision, approvals, checks, failedChecks }
  return { ...facts, mergeable, unresolvedThreads, unresolvedBotThreads, isComplete, news }
}

interface Report {
  /** Null without news. */
  line: string | null
  /** For the state when the line was written, or without a line. */
  told: Known
  /** For the state when the line must wait. */
  untold: Known
}

function report(pull: OpenPull, details: Details | undefined, known: Known, events: PrEvent[]): Report {
  const base = carryOver(pull, details, known)
  const untold = { ...base, updatedAt: '' }
  // Either nothing changed, or it disappeared after the search. Then the next check looks again.
  if (!details) return { line: null, told: { ...base, updatedAt: known.updatedAt }, untold }
  const next = { ...base, texts: [...base.texts] }
  const all = [
    ...approvalNews(pull, details, known),
    ...checkNews(pull, known),
    ...conflictNews(pull, known),
    ...textNews(details, known),
  ]
  const news: Entry[] = []
  let isComplete = true
  let size = jsonBytes(lineOf(pull, details, [], false))
  for (const { entries, tell } of all) {
    if (events.includes(entries[0]!.event)) {
      size += jsonBytes(entries)
      if (size > MAX_LINE_BYTES) {
        // The rest comes with the next check.
        isComplete = false
        next.updatedAt = ''
        break
      }
      news.push(...entries)
    }
    tell(next)
  }
  return { line: news.length === 0 ? null : toLine(lineOf(pull, details, news, isComplete)), told: next, untold }
}

function endedLine({ name, url, title, author, headCommit, commit, by, at, isMerged }: EndedPull): string {
  const news = [{ event: 'closed', isMerged, by, commit, at }]
  return toLine({ pr: name, url, title, author, headCommit, news })
}

/* The state */

function readState(file: string): State {
  const value = existsSync(file) ? parse(readFileSync(file, 'utf8')) : null
  if (value?.version !== 1 || !isRecord(value.pulls)) return new Map()
  const pulls = Object.entries(value.pulls)
  return pulls.every((entry): entry is [string, Known] => isKnown(entry[1])) ? new Map(pulls) : new Map()
}

function isKnown(value: unknown): value is Known {
  if (!isRecord(value)) return false
  const { updatedAt, texts, forgotten, approvals, settled, failedCommit, hasConflict, isClosed, missingSince } = value
  const areTexts = (items: unknown) => Array.isArray(items) && items.every((item) => typeof item === 'string')
  const areOptional = [settled, failedCommit, missingSince].every((item) => item === null || typeof item === 'string')
  const areBooleans = typeof hasConflict === 'boolean' && typeof isClosed === 'boolean'
  return typeof updatedAt === 'string' && [texts, forgotten, approvals].every(areTexts) && areOptional && areBooleans
}

/* The check */

async function run(check: PrCheck, stateFile: string): Promise<string> {
  const { events, withBots } = check
  const state = readState(stateFile)
  const next: State = new Map()
  const lines: string[] = []
  let size = 0
  /** False if the line must wait for the next check. */
  const write = (line: string): boolean => {
    const bytes = Buffer.byteLength(line) + 1
    if (size + bytes > MAX_OUTPUT_BYTES) return false
    size += bytes
    lines.push(line)
    return true
  }

  const { me, pulls } = await searchPulls(check)
  // The search can still have one that is closed.
  const open = new Map(pulls.filter(({ isOpen }) => isOpen).map((pull) => [pull.id, pull]))
  const needsDetails = (pull: OpenPull) => {
    const known = state.get(pull.id) ?? UNKNOWN
    const hasNews = checkNews(pull, known).length + conflictNews(pull, known).length > 0
    return hasNews || pull.approvals.length > 0 || pull.updatedAt !== known.updatedAt
  }
  const details = await readDetails([...open.values()].filter(needsDetails), me, withBots)
  const missing = [...state].filter(([id]) => !open.has(id))
  // One that is closed comes back with the search if it opens again.
  const ended = await readEnded(missing.filter(([, { isClosed }]) => !isClosed).map(([id]) => id))

  for (const [id, old] of missing) {
    const time = new Date().toISOString()
    const known = { ...old, missingSince: old.missingSince ?? time }
    const pull = ended.get(id)
    if (pull && !pull.isOpen) {
      const isNews = !(pull.isMerged && pull.by === me) && events.includes('closed')
      if (isNews && !write(endedLine(pull))) next.set(id, known)
      else if (!pull.isMerged) next.set(id, { ...known, isClosed: true, settled: null, missingSince: time })
    } else if (Date.now() - Date.parse(known.missingSince) < FORGET_MS) next.set(id, known)
  }
  for (const [id, pull] of open) {
    const known = state.get(id) ?? UNKNOWN
    const result = report(pull, details.get(id), known, events)
    next.set(id, result.line === null || write(result.line) ? result.told : result.untold)
  }

  const text = JSON.stringify({ version: 1, pulls: Object.fromEntries(next) })
  if (Buffer.byteLength(text) > CHECK_LIMITS.stateBytes) {
    throw new CheckError('The pull requests have too many comments. Choose fewer repositories or an author.')
  }
  writeFileSync(stateFile, text)
  return lines.join('\n')
}

try {
  const output = await run(JSON.parse(process.argv[2]!) as PrCheck, process.env.KANBAN_STATE!)
  process.stdout.write(output)
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = error instanceof CheckError ? error.code : 1
}
