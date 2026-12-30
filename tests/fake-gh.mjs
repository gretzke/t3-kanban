/**
 * A gh for the tests. The first argument is a folder of the test with prs.json (a list of pull requests) and
 * gh.json ({ login, fail?: { on?, exit, output?, error? } }). It records each call in calls.jsonl.
 * It answers only the fields that a query names.
 */
import { appendFileSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const [folder, ...args] = process.argv.slice(2)
const read = (name) => JSON.parse(readFileSync(join(folder, name), 'utf8'))
const pulls = read('prs.json')
const { login, fail } = read('gh.json')
appendFileSync(join(folder, 'calls.jsonl'), `${JSON.stringify(args)}\n`)

const end = (code, output = '', error = '') => {
  process.exitCode = code
  process.stderr.write(error)
  process.stdout.write(output)
}

if (args[0] === 'api' && args[1] === 'graphql') answerQuery()
else if (args[0] === 'pr') answerPull(args[1], args.slice(2))
else end(1, '', `unknown command ${args.join(' ')}\n`)

/* The API */

function answerQuery() {
  const values = {}
  for (let index = 2; index < args.length; index += 2) {
    if (args[index] !== '-f') return end(1, '', `unknown option ${args[index]}\n`)
    const [, name, isList, value] = /^(\w+)(\[\])?=([^]*)$/.exec(args[index + 1])
    if (isList) (values[name] ??= []).push(value)
    else values[name] = value
  }
  const { query } = values
  const kind = query.includes('search(') ? 'search' : query.includes('nodes(ids:') ? 'nodes' : 'node'
  if (fail && (fail.on ?? kind) === kind) return end(fail.exit, fail.output, fail.error)
  const words = new Set(query.match(/\w+/g))
  if (kind === 'search') return end(0, JSON.stringify({ data: named(search(values), words) }))
  if (kind === 'node') return end(0, JSON.stringify({ data: named({ node: toNode(find(values.id), values) }, words) }))
  const nodes = values.ids.map((id) => find(id) && toNode(find(id), values))
  const errors = nodes.flatMap((node, index) =>
    node ? [] : [{ type: 'NOT_FOUND', path: ['nodes', index], message: 'Could not resolve to a node' }],
  )
  const answer = { data: named({ nodes }, words), ...(errors.length > 0 ? { errors } : {}) }
  end(errors.length > 0 ? 1 : 0, JSON.stringify(answer), errors.map(({ message }) => `gh: ${message}\n`).join(''))
}

function find(id) {
  return pulls.find((pull) => pull.id === id && !pull.isGone) ?? null
}

function named(value, words) {
  if (Array.isArray(value)) return value.map((item) => named(item, words))
  if (typeof value !== 'object' || value === null) return value
  const entries = Object.entries(value).filter(([name]) => words.has(name))
  return Object.fromEntries(entries.map(([name, item]) => [name, named(item, words)]))
}

function search({ query, q, after }) {
  const [, places, author] = /^is:pr is:open archived:false(?: \((repo:\S+(?: OR repo:\S+)*)\))?(?: author:(\S+))?$/.exec(q)
  const repos = places?.split(' OR ').map((place) => place.slice(5))
  const wanted = author === '@me' ? login : author?.replace(/^app\//, '')
  const found = pulls.filter(
    (pull) =>
      !pull.isGone &&
      (pull.isInSearch ?? pull.state === 'OPEN') &&
      (!repos || repos.includes(pull.repo)) &&
      (!wanted || pull.author === wanted),
  )
  const size = Number(/search\([^)]*first: (\d+)/.exec(query)[1])
  const start = Number(after ?? 0)
  return {
    viewer: { login },
    search: {
      issueCount: found.length,
      pageInfo: { hasNextPage: start + size < found.length, endCursor: String(start + size) },
      nodes: found.slice(start, start + size).map((pull) => toNode(pull, { query })),
    },
  }
}

/** A login that ends with [bot] is a bot. */
function toActor(name) {
  if (name === null) return null
  return { __typename: name.endsWith('[bot]') ? 'Bot' : 'User', login: name.replace('[bot]', '') }
}

function toCommit(oid) {
  return oid ? { oid } : null
}

function toNode(pull, { query, before }) {
  const { number, repo } = pull
  const comment = ({ id, by, at, body }) => {
    return { id, body, url: `https://github.com/${repo}/pull/${number}#${id}`, createdAt: at, author: toActor(by) }
  }
  const reviews = pull.reviews.map((review) => ({
    ...comment(review),
    state: review.state,
    submittedAt: review.state === 'PENDING' ? null : review.at,
    commit: toCommit(review.commit),
  }))
  const lastThread = Number(before ?? pull.threads.length)
  const firstThread = Math.max(0, lastThread - 100)
  return {
    id: pull.id,
    number,
    title: pull.title,
    url: `https://github.com/${repo}/pull/${number}`,
    state: pull.state,
    updatedAt: pull.updatedAt,
    headRefOid: pull.head,
    repository: { nameWithOwner: repo },
    author: toActor(pull.author),
    isDraft: pull.isDraft,
    mergeable: pull.mergeable,
    reviewDecision: pull.reviewDecision,
    latestOpinionatedReviews: { nodes: latestReviews(pull, reviews, query.includes('writersOnly: true')) },
    commits: { nodes: [{ commit: { statusCheckRollup: toRollup(pull) } }] },
    reviews: { nodes: reviews.slice(-50) },
    comments: { nodes: pull.comments.slice(-50).map(comment) },
    reviewThreads: {
      pageInfo: { hasPreviousPage: firstThread > 0, startCursor: String(firstThread) },
      nodes: pull.threads.slice(firstThread, lastThread).map(({ isResolved, path, line, comments }) => ({
        isResolved,
        path,
        line,
        start: { nodes: comments.slice(0, 1).map(comment) },
        comments: { nodes: comments.slice(-10).map(comment) },
      })),
    },
    closedAt: pull.state === 'OPEN' ? null : pull.updatedAt,
    mergedBy: toActor(pull.mergedBy ?? null),
    mergeCommit: toCommit(pull.mergeCommit),
  }
}

/** The last one of each person that approves or asks for changes. */
function latestReviews(pull, reviews, areWriters) {
  const latest = new Map()
  reviews.forEach((review, index) => {
    const { by, canWrite = true } = pull.reviews[index]
    if ((canWrite || !areWriters) && ['APPROVED', 'CHANGES_REQUESTED'].includes(review.state)) latest.set(by, review)
  })
  return [...latest.values()]
}

function toRollup({ checks, failedChecks }) {
  if (checks === null) return null
  const runs = failedChecks.map((name) => ({ __typename: 'CheckRun', name, conclusion: 'FAILURE' }))
  const good = { __typename: 'CheckRun', name: 'lint', conclusion: 'SUCCESS' }
  const running = { __typename: 'CheckRun', name: 'slow', conclusion: null }
  return { state: checks, contexts: { nodes: [good, running, ...runs, { __typename: 'StatusContext', context: 'docs', state: 'SUCCESS' }] } }
}

/* The commands of the worker */

function answerPull(command, words) {
  const options = { '--repo': null, '--json': null, '--match-head-commit': null }
  const rest = []
  for (let index = 0; index < words.length; index++) {
    if (words[index] in options) options[words[index]] = words[++index]
    else rest.push(words[index])
  }
  const [number, ...flags] = rest
  const pull = pulls.find((item) => item.repo === options['--repo'] && String(item.number) === number)
  if (!pull) return end(1, '', 'no pull request found, name it with --repo\n')
  if (command === 'view') {
    const { state, head, reviewDecision, mergeable, isDraft } = pull
    return end(0, `${JSON.stringify({ state, headRefOid: head, reviewDecision, mergeable, isDraft })}\n`)
  }
  if (command !== 'merge') return end(1, '', `unknown command pr ${command}\n`)
  if (flags.length !== 1 || !['--squash', '--merge', '--rebase'].includes(flags[0])) {
    return end(1, '', 'exactly one of --merge, --rebase, or --squash required\n')
  }
  if (!options['--match-head-commit']) return end(1, '', '--match-head-commit is missing\n')
  if (pull.state !== 'OPEN') return end(1, '', 'the pull request is not open\n')
  if (pull.head !== options['--match-head-commit']) return end(1, '', 'Head branch was modified. Review and try the merge again.\n')
  Object.assign(pull, { state: 'MERGED', mergedBy: login, mergeCommit: `merge-${number}`, updatedAt: new Date().toISOString() })
  writeFileSync(join(folder, 'prs.tmp'), JSON.stringify(pulls))
  renameSync(join(folder, 'prs.tmp'), join(folder, 'prs.json'))
  end(0)
}
