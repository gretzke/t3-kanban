import { execFile } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PR_EVENTS, type PrCheck, type PrEvent } from '../src/shared/types.ts'
import { NODE, REPO } from './harness.ts'

const PROGRAM = [...NODE, join(REPO, 'src/checks/prs.ts')]

/** The repository acme/shop behind a fake gh. The login of gh is "worker". */

export interface FakeText {
  id: string
  by: string | null
  at: string
  body: string
}

export interface FakeReview extends FakeText {
  state: 'APPROVED' | 'CHANGES_REQUESTED' | 'COMMENTED' | 'DISMISSED' | 'PENDING'
  commit: string | null
  canWrite?: boolean
}

export interface FakeThread {
  isResolved: boolean
  path: string
  line: number | null
  comments: FakeText[]
}

export interface FakePull {
  id: string
  repo: string
  number: number
  title: string
  author: string | null
  state: 'OPEN' | 'MERGED' | 'CLOSED'
  updatedAt: string
  head: string
  isDraft: boolean
  mergeable: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN'
  reviewDecision: string | null
  checks: 'SUCCESS' | 'FAILURE' | 'ERROR' | 'PENDING' | 'EXPECTED' | null
  failedChecks: string[]
  reviews: FakeReview[]
  comments: FakeText[]
  threads: FakeThread[]
  mergedBy?: string
  mergeCommit?: string
  /** Without it the search has the open ones. */
  isInSearch?: boolean
  isGone?: boolean
}

export interface CheckResult {
  code: number
  output: string
  error: string
  // The tests read many fields of the JSON.
  lines: any[]
  /** Of gh during this check. */
  calls: string[][]
}

export class FakeShop {
  readonly folder: string
  readonly pulls: FakePull[] = []
  settings: {
    login: string
    /** The new name of a repository, or null for one that does not exist. */
    names?: Record<string, string | null>
    fail?: { on?: 'search' | 'nodes'; exit: number; output?: string; error?: string }
  } = { login: 'worker' }
  #ids = 0
  #time = Date.parse('2030-01-04T00:00:00Z')

  constructor(folder: string) {
    this.folder = folder
    mkdirSync(join(folder, 'bin'), { recursive: true })
    const command = join(folder, 'bin/gh')
    writeFileSync(command, `#!/bin/sh\nexec '${NODE[0]}' '${join(REPO, 'tests/fake-gh.mjs')}' '${folder}' "$@"\n`)
    chmodSync(command, 0o755)
    this.save()
  }

  /** For the environment of a task. */
  get path(): string {
    return `${join(this.folder, 'bin')}:/usr/bin:/bin`
  }

  get stateFile(): string {
    return join(this.folder, 'state')
  }

  get state(): any {
    return JSON.parse(readFileSync(this.stateFile, 'utf8'))
  }

  /** A pull request that is ready, apart from the approval. */
  open(fields: Partial<FakePull> = {}): FakePull {
    const number = this.pulls.length + 1
    const pull: FakePull = {
      id: `PR_${number}`,
      repo: 'acme/shop',
      number,
      title: `Change ${number}`,
      author: 'dana',
      state: 'OPEN',
      updatedAt: this.now(),
      head: 'commit-1',
      isDraft: false,
      mergeable: 'MERGEABLE',
      reviewDecision: 'REVIEW_REQUIRED',
      checks: 'SUCCESS',
      failedChecks: [],
      reviews: [],
      comments: [],
      threads: [],
      ...fields,
    }
    this.pulls.push(pull)
    return pull
  }

  now(): string {
    return new Date((this.#time += 1000)).toISOString()
  }

  text(body: string, by: string | null = 'robin'): FakeText {
    return { id: `text_${++this.#ids}`, by, at: this.now(), body }
  }

  /* Changes that also move updatedAt. A resolved thread, a check and a conflict do not. */

  review(pull: FakePull, state: FakeReview['state'], fields: Partial<FakeReview> = {}): FakeReview {
    const review = { ...this.text(''), state, commit: pull.head, ...fields }
    pull.reviews.push(review)
    if (state === 'APPROVED') pull.reviewDecision = 'APPROVED'
    pull.updatedAt = this.now()
    return review
  }

  comment(pull: FakePull, body: string, by?: string | null): FakeText {
    const comment = this.text(body, by)
    pull.comments.push(comment)
    pull.updatedAt = this.now()
    return comment
  }

  thread(pull: FakePull, body: string, by?: string | null): FakeThread {
    const thread = { isResolved: false, path: 'src/a.ts', line: 4, comments: [this.text(body, by)] }
    pull.threads.push(thread)
    pull.updatedAt = this.now()
    return thread
  }

  push(pull: FakePull, head: string): void {
    pull.head = head
    pull.updatedAt = this.now()
  }

  save(): void {
    this.#write('prs.json', this.pulls)
    this.#write('gh.json', this.settings)
  }

  /** Takes over what gh changed. */
  load(): void {
    this.pulls.splice(0, this.pulls.length, ...JSON.parse(readFileSync(join(this.folder, 'prs.json'), 'utf8')))
  }

  /** The file is always complete. */
  #write(name: string, value: unknown): void {
    writeFileSync(join(this.folder, `${name}.new`), JSON.stringify(value))
    renameSync(join(this.folder, `${name}.new`), join(this.folder, name))
  }

  get calls(): string[][] {
    const file = join(this.folder, 'calls.jsonl')
    if (!existsSync(file)) return []
    return readFileSync(file, 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line))
  }

  /** Runs the check as the board does. */
  async check(fields: Partial<PrCheck> = {}, path = this.path, program: readonly string[] = PROGRAM): Promise<CheckResult> {
    this.save()
    const before = this.calls.length
    const check: PrCheck = { kind: 'prs', repos: ['acme/shop'], author: null, events: [...PR_EVENTS], withBots: false, ...fields }
    const [node, ...args] = [...program, JSON.stringify(check)]
    const env = { PATH: path, KANBAN_STATE: this.stateFile }
    const { code, output, error } = await new Promise<Omit<CheckResult, 'lines' | 'calls'>>((resolve) => {
      execFile(node!, args, { env, timeout: 60_000, maxBuffer: 1024 * 1024 }, (failure, output, error) =>
        resolve({ code: failure ? Number(failure.code ?? 1) : 0, output, error }),
      )
    })
    const lines = code === 0 && output !== '' ? output.split('\n').map((line) => JSON.parse(line)) : []
    return { code, output, error, lines, calls: this.calls.slice(before) }
  }

  /** One text for each news, for example "#1 approval robin". */
  async news(fields: Partial<PrCheck> = {}): Promise<string[]> {
    const { code, error, lines } = await this.check(fields)
    if (code !== 0) throw new Error(`The check failed: ${error}`)
    return lines.flatMap(({ pr, news }) => news.map((entry: Record<string, unknown>) => `${pr.replace('acme/shop', '')} ${textOf(entry)}`))
  }
}

function textOf({ event, by, state, changed, isMerged, text }: Record<string, unknown>): string {
  const what: Record<PrEvent, unknown[]> = {
    approval: [changed ? 'changed' : by],
    comments: [by, text],
    checks: [state],
    conflict: [],
    closed: [isMerged ? 'merged' : 'closed', by],
  }
  return [event, ...what[event as PrEvent]].filter((part) => part !== '' && part !== null).join(' ')
}
