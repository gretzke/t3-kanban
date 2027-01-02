import { lstatSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { parse } from 'node:path'
import type { ParseArgsConfig } from 'node:util'
import { cutToLine } from '../server/input.ts'
import { localTime, parseTime } from '../shared/time.ts'
import {
  LIMITS,
  PR_EVENTS,
  PRIORITIES,
  STATUSES,
  type AddCommitsResult,
  type AddTagsResult,
  type AgentList,
  type Comment,
  type DispatcherInfo,
  type Doc,
  type DocSummary,
  type EditStandingBody,
  type HandOverInfo,
  type LookupBody,
  type LookupResult,
  type OrchestratorInfo,
  type Priority,
  type Project,
  type AskedQuestion,
  type Question,
  type SearchHit,
  type SignIn,
  type SignInDone,
  type SignInReport,
  type StandingCheck,
  type StandingDetail,
  type StandingEnd,
  type StandingSummary,
  type Status,
  type SubProject,
  type Tag,
  type TicketDetail,
  type TicketSummary,
  type AccountLimit,
  type TokenSaver,
  type UpdateDocResult,
} from '../shared/types.ts'
import { CliError, usageError, type Client } from './client.ts'
import {
  addedTags,
  agentList,
  commentText,
  dispatcherText,
  docList,
  hitList,
  lookupText,
  orchestratorText,
  partOf,
  projectList,
  questionLine,
  questionList,
  questionText,
  signInDoneText,
  signInList,
  standingLine,
  standingList,
  standingText,
  subProjectLine,
  subProjectList,
  subProjectText,
  subticketList,
  tagList,
  ticketLine,
  ticketList,
  ticketText,
  ticketWithOpenWork,
  updatedDoc,
} from './format.ts'
import { batchesOf, borderCommits, checkNoOption, hashesOf, pathInRepo, readCommit, resolveCommit } from './git.ts'

type Options = NonNullable<ParseArgsConfig['options']>

export interface Values {
  text(name: string): string | undefined
  list(name: string): string[]
  flag(name: string): boolean
}

export interface Invocation {
  client: Client
  args: string[]
  values: Values
}

/** The API object for --json and the text for all other calls. */
export interface Output {
  json: unknown
  text: string
  /** The text goes out as it is, without a line break at the end. */
  isExact?: boolean
}

export interface Command {
  usage: string
  options?: Options
  /** Smallest and largest number of arguments. */
  args: [number, number]
  run(invocation: Invocation): Promise<Output>
}

const text = { type: 'string' } as const
const list = { type: 'string', multiple: true } as const
const flag = { type: 'boolean' } as const

const CONTENT_OPTIONS = {
  instructions: text,
  check: text,
  prs: flag,
  repo: list,
  author: text,
  on: list,
  'with-bots': flag,
  every: text,
  allow: list,
  model: text,
  env: list,
  worker: text,
  'max-starts': text,
  'check-limit': text,
  'worker-limit': text,
  for: text,
  'end-at': text,
}
const PRS_USAGE = '--prs [--repo OWNER/NAME]... [--author LOGIN|@me] [--on EVENT]... [--with-bots]'
const CONTENT_USAGE =
  '[--every TIME] [--allow RULE]... [--model M] [--env NAME=VALUE]... [--worker JSON] [--max-starts N] ' +
  '[--check-limit TIME] [--worker-limit TIME] [--for TIME|none | --end-at WHEN|none]'
const ONLY_THE_USER = 'Only the user can start it, on the board.'

const ticketPath = (key: string) => `/agent/tickets/${encodeURIComponent(key)}`
const docPath = (key: string) => `/agent/docs/${encodeURIComponent(key)}`
const questionPath = (key: string) => `/agent/questions/${encodeURIComponent(key)}`
const standingPath = (key: string) => `/agent/standing/${encodeURIComponent(key)}`
const subProjectPath = (name: string) => `/agent/sub-projects/${encodeURIComponent(name)}`
const ticketOutput = (ticket: TicketDetail): Output => ({ json: ticket, text: ticketLine(ticket) })

async function withTokenSaver(client: Client, values: Values, output: Output): Promise<Output> {
  if (values.flag('json')) return output
  // A failure to read the notice must not make a successful claim look like a failure.
  const mode = await client.get<TokenSaver>('/agent/token-saver').catch(() => null)
  return mode?.notice ? { ...output, text: `${mode.notice}\n\n${output.text}` } : output
}

function weeklyLimit(account: AccountLimit): string {
  const { name, status, used, elapsed, left, resetsAt, checkedAt } = account
  const start = `- ${name}: `
  if (status === 'none') return start + 'no weekly limit'
  if (used === null) return start + 'no current value'
  const missing = status === 'missing' ? 'no current value, last value: ' : ''
  return start + missing + `${Math.round(used)}% used, ${Math.round(elapsed!)}% of the week elapsed, ${Math.round(left!)}% left, ` +
    `resets ${localTime(new Date(resetsAt!))}, read ${localTime(new Date(checkedAt!))}`
}

export const COMMANDS: Record<string, Command> = {
  'token-saver': {
    usage: 'token-saver',
    args: [0, 0],
    async run({ client }) {
      const mode = await client.get<TokenSaver>('/agent/token-saver')
      const rules = mode.rules.map((rule) => `- ${rule}`).join('\n')
      const level = mode.level === 'urgent' ? 'on, only urgent tickets' : mode.level
      const auto = mode.choice === 'auto'
      const first = `Token saver mode is ${level}.` + (auto ? ' It is set to Auto.' : '')
      const lines = [first, '', 'Rules while it is on:', rules]
      if (auto) lines.push('', 'Weekly limits:', ...mode.accounts.map(weeklyLimit))
      return { json: mode, text: lines.join('\n') }
    },
  },
  list: {
    usage:
      'list [--all] [--archived] [--scheduled] [--parent KEY] [--sub-project NAME|none] [--whole-project] [--status S]... ' +
      '[--priority P]... [--tag T]... [--limit N]',
    options: {
      all: flag,
      archived: flag,
      scheduled: flag,
      parent: text,
      'sub-project': text,
      'whole-project': flag,
      status: list,
      priority: list,
      tag: list,
      limit: text,
    },
    args: [0, 0],
    async run({ client, values }) {
      const query = new URLSearchParams()
      const parent = values.text('parent')
      if (values.flag('scheduled')) {
        if (parent !== undefined || values.flag('archived') || values.list('status').length > 0) {
          throw usageError('Use --scheduled without --parent, --archived and --status')
        }
        query.set('scheduled', '1')
      }
      if (parent !== undefined) {
        if (values.flag('all') || values.flag('archived')) throw usageError('Use --parent without --all and --archived')
        query.set('parent', parent)
      }
      const subProject = values.text('sub-project')
      const scopes = [values.flag('all'), parent !== undefined, subProject !== undefined, values.flag('whole-project')]
      if (scopes.filter(Boolean).length > 1) {
        throw usageError('Use only one of --all, --parent, --sub-project and --whole-project')
      }
      if (subProject !== undefined) query.set('subProject', subProject)
      if (values.flag('whole-project')) query.set('wholeProject', '1')
      if (values.flag('all')) query.set('all', '1')
      if (values.flag('archived')) query.set('archived', '1')
      for (const status of values.list('status')) query.append('status', statusOf(status))
      for (const priority of values.list('priority')) query.append('priority', priorityOf(priority))
      for (const tag of values.list('tag')) query.append('tag', tag)
      const limit = values.text('limit')
      if (limit !== undefined) query.set('limit', limit)
      const tickets = await client.get<TicketSummary[]>(`/agent/tickets?${query}`)
      const text = parent === undefined ? ticketList(tickets) : subticketList(tickets)
      return withTokenSaver(client, values, { json: tickets, text })
    },
  },
  show: {
    usage: 'show KEY',
    args: [1, 1],
    async run({ client, args }) {
      const ticket = await client.get<TicketDetail>(ticketPath(args[0]!))
      return { json: ticket, text: ticketText(ticket) }
    },
  },
  create: {
    usage:
      'create TITLE [--parent KEY] [--sub-project NAME|none] [--description TEXT|-] [--status S] [--priority P] [--start-at WHEN] [--tag T]... [--attach FILE]... [--claim]',
    options: {
      parent: text,
      'sub-project': text,
      description: text,
      status: text,
      priority: text,
      'start-at': text,
      tag: list,
      attach: list,
      claim: flag,
    },
    args: [1, 1],
    async run({ client, args, values }) {
      const status = values.text('status')
      const newStatus = status === undefined ? undefined : statusOf(status)
      const priority = values.text('priority')
      const newPriority = priority === undefined ? undefined : priorityOf(priority)
      const when = values.text('start-at')
      const startAt = when === undefined ? undefined : startTimeOf(when)
      if (startAt !== undefined) checkNewStart(startAt, newStatus, values.flag('claim'))
      const body = {
        title: args[0],
        parentKey: values.text('parent'),
        subProject: values.text('sub-project'),
        description: await textOrInput(values.text('description')),
        status: newStatus,
        priority: newPriority,
        startAt,
        tags: values.list('tag'),
        claim: values.flag('claim'),
        mediaIds: await client.upload(values.list('attach')),
      }
      return ticketOutput(await client.send('POST', '/agent/tickets', body))
    },
  },
  edit: {
    usage:
      'edit KEY [--title T] [--description TEXT|-] [--priority P] [--parent KEY|none] [--sub-project NAME|none] ' +
      '[--start-at WHEN|none]',
    options: { title: text, description: text, priority: text, parent: text, 'sub-project': text, 'start-at': text },
    args: [1, 1],
    async run({ client, args, values }) {
      const title = values.text('title')
      const level = values.text('priority')
      const parent = values.text('parent')
      const when = values.text('start-at')
      const subProject = values.text('sub-project')
      if ([title, values.text('description'), level, parent, subProject, when].every((value) => value === undefined)) {
        throw usageError('Add --title, --description, --priority, --parent, --sub-project or --start-at')
      }
      const priority = level === undefined ? undefined : priorityOf(level)
      const parentKey = isNone(parent) ? null : parent
      const startAt = when === undefined ? undefined : isNone(when) ? null : startTimeOf(when)
      const description = await textOrInput(values.text('description'))
      const body = { title, description, priority, parentKey, subProject, startAt }
      return ticketOutput(await client.send('PATCH', ticketPath(args[0]!), body))
    },
  },
  claim: {
    usage: 'claim KEY [--takeover]',
    options: { takeover: flag },
    args: [1, 1],
    async run({ client, args, values }) {
      const body = { takeover: values.flag('takeover') }
      const ticket = await client.send<TicketDetail>('POST', `${ticketPath(args[0]!)}/claim`, body)
      return withTokenSaver(client, values, ticketOutput(ticket))
    },
  },
  move: {
    usage: 'move KEY STATUS [--comment TEXT|-] [--attach FILE]...',
    options: { comment: text, attach: list },
    args: [2, 2],
    async run({ client, args, values }) {
      const body = {
        status: statusOf(args[1]!),
        comment: await textOrInput(values.text('comment')),
        mediaIds: await client.upload(values.list('attach')),
      }
      const ticket = await client.send<TicketDetail>('POST', `${ticketPath(args[0]!)}/move`, body)
      const isFinished = ticket.status === 'review' || ticket.status === 'done'
      return isFinished ? { json: ticket, text: ticketWithOpenWork(ticket) } : ticketOutput(ticket)
    },
  },
  comment: {
    usage: 'comment KEY TEXT|- [--attach FILE]...',
    options: { attach: list },
    args: [2, 2],
    async run({ client, args, values }) {
      const body = { body: await textOrInput(args[1]), mediaIds: await client.upload(values.list('attach')) }
      const comment = await client.send<Comment>('POST', `${ticketPath(args[0]!)}/comments`, body)
      return { json: comment, text: commentText(comment) }
    },
  },
  attach: {
    usage: 'attach KEY FILE...',
    args: [2, 1 + LIMITS.mediaPerRequest],
    async run({ client, args }) {
      const mediaIds = await client.upload(args.slice(1))
      return ticketOutput(await client.send('POST', `${ticketPath(args[0]!)}/media`, { mediaIds }))
    },
  },
  'tag add': {
    usage: 'tag add KEY TAG...',
    args: [2, 1 + LIMITS.tagsPerRequest],
    async run({ client, args }) {
      const path = `${ticketPath(args[0]!)}/tags`
      const result = await client.send<AddTagsResult>('POST', path, { tags: args.slice(1) })
      return { json: result, text: addedTags(result) }
    },
  },
  'tag remove': {
    usage: 'tag remove KEY TAG...',
    args: [2, 1 + LIMITS.tagsPerRequest],
    async run({ client, args }) {
      const [key, ...tags] = args
      let ticket: TicketDetail | undefined
      for (const tag of tags) {
        ticket = await client.send<TicketDetail>('DELETE', `${ticketPath(key!)}/tags/${encodeURIComponent(tag)}`)
      }
      return ticketOutput(ticket!)
    },
  },
  tags: {
    usage: 'tags',
    args: [0, 0],
    async run({ client }) {
      const tags = await client.get<Tag[]>('/agent/tags')
      return { json: tags, text: tagList(tags) }
    },
  },
  archive: {
    usage: 'archive KEY',
    args: [1, 1],
    async run({ client, args }) {
      const ticket = await client.send<TicketDetail>('POST', `${ticketPath(args[0]!)}/archive`)
      return { json: ticket, text: ticketWithOpenWork(ticket) }
    },
  },
  restore: {
    usage: 'restore KEY',
    args: [1, 1],
    async run({ client, args }) {
      return ticketOutput(await client.send('POST', `${ticketPath(args[0]!)}/restore`))
    },
  },
  delete: {
    usage: 'delete KEY --yes [--subtickets] [--force]',
    options: { yes: flag, subtickets: flag, force: flag },
    args: [1, 1],
    async run({ client, args, values }) {
      const key = args[0]!
      if (!values.flag('yes')) throw usageError(`This deletes ${key} with its comments, docs and media. Add --yes to confirm.`)
      const query = ['subtickets', 'force'].filter((name) => values.flag(name)).map((name) => `${name}=1`).join('&')
      await client.send('DELETE', ticketPath(key) + (query && `?${query}`))
      return { json: { deleted: key }, text: `Deleted ${key}` }
    },
  },
  'doc add': {
    usage: 'doc add KEY FILE|- [--title T]',
    options: { title: text },
    args: [2, 2],
    async run({ client, args, values }) {
      const [key, file] = args as [string, string]
      const body = await docBody(file)
      const title = docTitle(values.text('title') ?? headingOf(body) ?? (file === '-' ? undefined : parse(file).name))
      const doc = await client.send<Doc>('POST', `${ticketPath(key)}/docs`, { title, body }, LIMITS.largeJsonBytes)
      return { json: doc, text: doc.key }
    },
  },
  'doc update': {
    usage: 'doc update D-KEY FILE|- [--title T]',
    options: { title: text },
    args: [2, 2],
    async run({ client, args, values }) {
      const title = values.text('title')
      const body = { title: title === undefined ? undefined : docTitle(title), body: await docBody(args[1]!) }
      const result = await client.send<UpdateDocResult>('PUT', docPath(args[0]!), body, LIMITS.largeJsonBytes)
      return { json: result, text: updatedDoc(result) }
    },
  },
  'doc show': {
    usage: 'doc show D-KEY [--version N]',
    options: { version: text },
    args: [1, 1],
    async run({ client, args, values }) {
      const version = values.text('version')
      const query = version === undefined ? '' : `?version=${numberOf('--version', version)}`
      const doc = await client.get<Doc>(docPath(args[0]!) + query)
      return { json: doc, text: doc.body, isExact: true }
    },
  },
  'doc list': {
    usage: 'doc list [KEY]',
    args: [0, 1],
    async run({ client, args }) {
      const query = args.length === 0 ? '' : `?ticket=${encodeURIComponent(args[0]!)}`
      const docs = await client.get<DocSummary[]>(`/agent/docs${query}`)
      return { json: docs, text: docList(docs) }
    },
  },
  'doc delete': {
    usage: 'doc delete D-KEY --yes',
    options: { yes: flag },
    args: [1, 1],
    async run({ client, args, values }) {
      const key = args[0]!
      if (!values.flag('yes')) throw usageError(`This deletes ${key} with all its versions. Add --yes to confirm.`)
      await client.send('DELETE', docPath(key))
      return { json: { deleted: key }, text: `Deleted ${key}` }
    },
  },
  'commit add': {
    usage: 'commit add KEY [REV|RANGE]...',
    args: [1, Infinity],
    async run({ client, args }) {
      const [key, ...revisions] = args as [string, ...string[]]
      const hashes = await hashesOf(revisions.length === 0 ? ['HEAD'] : revisions)
      const border = await borderCommits()
      const cut = hashes.find((hash) => border.has(hash))
      if (cut !== undefined) {
        throw new CliError(
          'internal',
          `The commit ${cut} is the oldest one in this shallow clone, so git does not know which files it changed.`,
          'Run "git fetch --deepen=1" or "git fetch --unshallow" and try again.',
        )
      }
      const commits = []
      for (const hash of hashes) {
        const { commit, skipped } = await readCommit(hash)
        for (const path of skipped) {
          console.error(`Warning: ${hash.slice(0, 7)} without the file ${JSON.stringify(path)}, because the board cannot store its name`)
        }
        commits.push(commit)
      }
      const total: AddCommitsResult = { added: 0, replaced: 0, known: 0 }
      for (const batch of batchesOf(commits)) {
        const path = `${ticketPath(key)}/commits`
        const result = await client.send<AddCommitsResult>('POST', path, { commits: batch }, LIMITS.largeJsonBytes)
        total.added += result.added
        total.replaced += result.replaced
        total.known += result.known
      }
      return { json: total, text: `${total.added} new, ${total.replaced} replaced, ${total.known} known` }
    },
  },
  lookup: {
    usage: 'lookup PATH|COMMIT [--path|--commit]',
    options: { path: flag, commit: flag },
    args: [1, 1],
    async run({ client, args, values }) {
      const { target, label } = await lookupTarget(args[0]!, values.flag('path'), values.flag('commit'))
      const result = await client.send<LookupResult>('POST', '/agent/lookup', target, LIMITS.largeJsonBytes)
      return { json: result, text: lookupText(label, 'hash' in target, result) }
    },
  },
  search: {
    usage: 'search WORDS... [--all] [--limit N]',
    options: { all: flag, limit: text },
    args: [1, Infinity],
    async run({ client, args, values }) {
      const query = new URLSearchParams({ q: args.join(' ') })
      if (values.flag('all')) query.set('all', '1')
      const limit = values.text('limit')
      if (limit !== undefined) query.set('limit', limit)
      const hits = await client.get<SearchHit[]>(`/agent/search?${query}`)
      return { json: hits, text: hitList(hits) }
    },
  },
  projects: {
    usage: 'projects',
    args: [0, 0],
    async run({ client }) {
      const projects = await client.get<Project[]>('/agent/projects')
      return { json: projects, text: projectList(projects) }
    },
  },
  agents: {
    usage: 'agents [--all] [--sub-project NAME|none]',
    options: { all: flag, 'sub-project': text },
    args: [0, 0],
    async run({ client, values }) {
      const query = partQuery(values)
      if (values.flag('all')) query.set('all', '1')
      const list = await client.get<AgentList>(`/agent/agents?${query}`)
      if (list.orchestrator) return { json: list, text: agentList(list, Date.now()) }
      return { json: list, text: orchestratorText(await client.get<OrchestratorInfo>(`/agent/orchestrator?${query}`)) }
    },
  },
  orchestrator: {
    usage: 'orchestrator [--sub-project NAME|none]',
    options: { 'sub-project': text },
    args: [0, 0],
    async run({ client, values }) {
      const info = await client.get<OrchestratorInfo>(`/agent/orchestrator?${partQuery(values)}`)
      return { json: info, text: orchestratorText(info) }
    },
  },
  'orchestrator register': {
    usage:
      'orchestrator register --user-asked [--replace] [--sub-project NAME [--responsible-for TEXT|-] [--folder PATH]...]',
    options: { 'user-asked': flag, replace: flag, 'sub-project': text, 'responsible-for': text, folder: list },
    args: [0, 0],
    async run({ client, values }) {
      const subProject = values.text('sub-project')
      const role = await roleOf(values)
      if (subProject === undefined && (role.responsibility !== undefined || role.folders !== undefined)) {
        throw usageError('--responsible-for and --folder need --sub-project')
      }
      const body = { userAsked: values.flag('user-asked'), replace: values.flag('replace'), subProject, ...role }
      const info = await client.send<OrchestratorInfo>('POST', '/agent/orchestrator', body)
      return { json: info, text: orchestratorText(info) }
    },
  },
  'sub-project list': {
    usage: 'sub-project list',
    args: [0, 0],
    async run({ client }) {
      const subProjects = await client.get<SubProject[]>('/agent/sub-projects')
      return { json: subProjects, text: subProjectList(subProjects) }
    },
  },
  'sub-project show': {
    usage: 'sub-project show NAME',
    args: [1, 1],
    async run({ client, args }) {
      const subProject = await client.get<SubProject>(subProjectPath(args[0]!))
      return { json: subProject, text: subProjectText(subProject) }
    },
  },
  'sub-project create': {
    usage: 'sub-project create NAME --user-asked [--responsible-for TEXT|-] [--folder PATH]... [--no-chat]',
    options: { 'user-asked': flag, 'responsible-for': text, folder: list, 'no-chat': flag },
    args: [1, 1],
    async run({ client, args, values }) {
      const chat = values.flag('no-chat') ? null : 'new'
      const body = { name: args[0], userAsked: values.flag('user-asked'), ...(await roleOf(values)), chat }
      const subProject = await client.send<SubProject>('POST', '/agent/sub-projects', body)
      return { json: subProject, text: subProjectLine(subProject) }
    },
  },
  'sub-project edit': {
    usage: 'sub-project edit NAME [--name NAME] [--responsible-for TEXT|-] [--folder PATH|none]...',
    options: { name: text, 'responsible-for': text, folder: list },
    args: [1, 1],
    async run({ client, args, values }) {
      const body = { name: values.text('name'), ...(await roleOf(values)) }
      if (Object.values(body).every((value) => value === undefined)) {
        throw usageError('Add --name, --responsible-for or --folder')
      }
      const subProject = await client.send<SubProject>('PATCH', subProjectPath(args[0]!), body)
      return { json: subProject, text: subProjectText(subProject) }
    },
  },
  dispatcher: {
    usage: 'dispatcher [--sub-project NAME|none]',
    options: { 'sub-project': text },
    args: [0, 0],
    async run({ client, values }) {
      return dispatcherOutput(await client.get(`/agent/dispatcher?${partQuery(values)}`))
    },
  },
  'dispatcher register': {
    usage: 'dispatcher register [--replace]',
    options: { replace: flag },
    args: [0, 0],
    async run({ client, values }) {
      return dispatcherOutput(await client.send('POST', '/agent/dispatcher', { replace: values.flag('replace') }))
    },
  },
  'dispatcher remove': {
    usage: 'dispatcher remove',
    args: [0, 0],
    async run({ client }) {
      return dispatcherOutput(await client.send('DELETE', '/agent/dispatcher'))
    },
  },
  'dispatcher renew': {
    usage: 'dispatcher renew',
    args: [0, 0],
    run: renewDispatcher,
  },
  // The same, for a dispatcher with old instructions.
  'dispatcher hand-over': {
    usage: 'dispatcher hand-over',
    args: [0, 0],
    run: renewDispatcher,
  },
  'dispatcher send': {
    usage: 'dispatcher send TEXT|-',
    args: [1, 1],
    async run({ client, args }) {
      const body = { body: await textOrInput(args[0]) }
      const info = await client.send<DispatcherInfo>('POST', '/agent/dispatcher/messages', body)
      return { json: info, text: noteText(info) }
    },
  },
  'question ask': {
    usage:
      'question ask QUESTION --option TEXT --option TEXT [...] [--recommend N] [--context TEXT|-] [--ticket KEY] [--blocking] [--attach FILE]...',
    options: { option: list, recommend: text, context: text, ticket: text, blocking: flag, attach: list },
    args: [1, 1],
    async run({ client, args, values }) {
      const recommend = values.text('recommend')
      const body = {
        question: args[0],
        options: values.list('option'),
        recommended: recommend === undefined ? undefined : numberOf('--recommend', recommend) - 1,
        context: await textOrInput(values.text('context')),
        ticketKey: values.text('ticket'),
        blocking: values.flag('blocking'),
        mediaIds: await client.upload(values.list('attach')),
      }
      const question = await client.send<AskedQuestion>('POST', '/agent/questions', body)
      return { json: question, text: `${questionLine(question)}\n${question.instructions}` }
    },
  },
  'question list': {
    usage: 'question list [--all] [--status open|answered|withdrawn]',
    options: { all: flag, status: text },
    args: [0, 0],
    async run({ client, values }) {
      const query = new URLSearchParams()
      if (values.flag('all')) query.set('all', '1')
      const status = values.text('status')
      if (status !== undefined) query.set('status', status)
      const questions = await client.get<Question[]>(`/agent/questions?${query}`)
      return { json: questions, text: questionList(questions) }
    },
  },
  'question show': {
    usage: 'question show Q-KEY',
    args: [1, 1],
    async run({ client, args }) {
      const question = await client.get<Question>(questionPath(args[0]!))
      return { json: question, text: questionText(question) }
    },
  },
  'question pass-on': {
    usage: 'question pass-on Q-KEY',
    args: [1, 1],
    async run({ client, args }) {
      const path = `${questionPath(args[0]!)}/pass-on`
      const result = await client.send<{ question: Question; isOwn: boolean }>('POST', path)
      const next = result.isOwn
        ? 'This thread asked, so continue with the answer here. No message comes.'
        : 'The board sends this answer to the thread that asked.'
      return { json: result, text: `${questionLine(result.question)}\n${next}` }
    },
  },
  'question withdraw': {
    usage: 'question withdraw Q-KEY [--reason TEXT]',
    options: { reason: text },
    args: [1, 1],
    async run({ client, args, values }) {
      const path = `${questionPath(args[0]!)}/withdraw`
      const question = await client.send<Question>('POST', path, { reason: values.text('reason') })
      return { json: question, text: questionLine(question) }
    },
  },
  'sign-in ended': {
    usage: 'sign-in ended NAME [--note TEXT|-]',
    options: { note: text },
    args: [1, 1],
    async run({ client, args, values }) {
      const body = { name: args[0], note: await textOrInput(values.text('note')) }
      const report = await client.send<SignInReport>('POST', '/agent/sign-ins', body)
      return { json: report, text: report.instructions }
    },
  },
  'sign-in done': {
    usage: 'sign-in done NAME',
    args: [1, 1],
    async run({ client, args }) {
      const path = `/agent/sign-ins/${encodeURIComponent(args[0]!)}/done`
      const done = await client.send<SignInDone>('POST', path)
      return { json: done, text: signInDoneText(done) }
    },
  },
  'sign-in list': {
    usage: 'sign-in list',
    args: [0, 0],
    async run({ client }) {
      const entries = await client.get<SignIn[]>('/agent/sign-ins')
      return { json: entries, text: signInList(entries) }
    },
  },
  'standing create': {
    usage: `standing create NAME --instructions TEXT|- (--check FILE|- | ${PRS_USAGE}) ${CONTENT_USAGE}`,
    options: CONTENT_OPTIONS,
    args: [1, 1],
    async run({ client, args, values }) {
      if (values.text('instructions') === undefined) throw usageError('Add --instructions')
      const body = { name: args[0], ...(await standingContent(values)) }
      if (!body.check) throw usageError('Add --check or --prs')
      const task = await client.send<StandingDetail>('POST', '/agent/standing', body)
      return { json: task, text: `${task.key}\n${ONLY_THE_USER}` }
    },
  },
  'standing edit': {
    usage: `standing edit S-KEY [--name NAME] [--instructions TEXT|-] [--check FILE|- | ${PRS_USAGE}] ${CONTENT_USAGE}`,
    options: { name: text, ...CONTENT_OPTIONS },
    args: [1, 1],
    async run({ client, args, values }) {
      const name = values.text('name')
      const body = { ...(name === undefined ? {} : { name }), ...(await standingContent(values)) }
      if (Object.keys(body).length === 0) throw usageError('Add an option with a new value')
      const task = await client.send<StandingDetail>('PATCH', standingPath(args[0]!), body)
      const waits = `${task.key} is paused until the user starts the new version.`
      const ends = task.endsAt === null ? '' : ` It still ends at ${localTime(new Date(task.endsAt))}.`
      const note = task.needsApproval ? `\n${task.state === 'draft' ? ONLY_THE_USER : waits}${ends}` : ''
      return { json: task, text: standingLine(task, Date.now()) + note }
    },
  },
  'standing list': {
    usage: 'standing list [--all] [--ended]',
    options: { all: flag, ended: flag },
    args: [0, 0],
    async run({ client, values }) {
      const query = ['all', 'ended'].filter((name) => values.flag(name)).map((name) => `${name}=1`).join('&')
      const tasks = await client.get<StandingSummary[]>(`/agent/standing?${query}`)
      return { json: tasks, text: standingList(tasks, Date.now()) }
    },
  },
  'standing show': {
    usage: 'standing show S-KEY [--version N]',
    options: { version: text },
    args: [1, 1],
    async run({ client, args, values }) {
      const version = values.text('version')
      const query = version === undefined ? '' : `?version=${numberOf('--version', version)}`
      const task = await client.get<StandingDetail>(standingPath(args[0]!) + query)
      return { json: task, text: standingText(task, Date.now()) }
    },
  },
  'standing pause': {
    usage: 'standing pause S-KEY [--until WHEN]',
    options: { until: text },
    args: [1, 1],
    async run({ client, args, values }) {
      const until = values.text('until')
      const body = until === undefined ? {} : { until: startTimeOf(until) }
      return standingOutput(await client.send('POST', `${standingPath(args[0]!)}/pause`, body))
    },
  },
  'standing resume': {
    usage: 'standing resume S-KEY',
    args: [1, 1],
    async run({ client, args }) {
      return standingOutput(await client.send('POST', `${standingPath(args[0]!)}/resume`))
    },
  },
  'standing run': {
    usage: 'standing run S-KEY',
    args: [1, 1],
    async run({ client, args }) {
      return standingOutput(await client.send('POST', `${standingPath(args[0]!)}/run`))
    },
  },
  'standing end': {
    usage: 'standing end S-KEY --yes',
    options: { yes: flag },
    args: [1, 1],
    async run({ client, args, values }) {
      const key = args[0]!
      if (!values.flag('yes')) throw usageError(`This ends ${key} for ever. Add --yes to confirm.`)
      return standingOutput(await client.send('POST', `${standingPath(key)}/end`))
    },
  },
}

async function renewDispatcher({ client }: Invocation): Promise<Output> {
  const info = await client.send<HandOverInfo>('POST', '/agent/dispatcher/hand-over')
  return { json: info, text: info.instructions }
}

function dispatcherOutput(info: DispatcherInfo): Output {
  return { json: info, text: dispatcherText(info) }
}

/** Without the option the server takes the part of the project whose chat or dispatcher the caller is. */
function partQuery(values: Values): URLSearchParams {
  const name = values.text('sub-project')
  return new URLSearchParams(name === undefined ? {} : { subProject: name })
}

/** What a sub-project is responsible for, only the options that are there. */
async function roleOf(values: Values): Promise<{ responsibility: string | undefined; folders: string[] | undefined }> {
  const responsibility = await textOrInput(values.text('responsible-for'))
  return { responsibility, folders: listOrNone(values, 'folder') ?? undefined }
}

function noteText(info: DispatcherInfo): string {
  const { handedOverAt } = info
  const part = partOf(info)
  if (part.inactiveOrchestrator?.reason === 'settled') {
    return 'The orchestrator chat is settled in T3 Code. The board keeps the message until the user reopens it.'
  }
  if (handedOverAt !== null) return 'The dispatcher handed over. The board keeps the message for the next one.'
  if (!part.dispatcher) {
    return part.orchestrator
      ? 'The board sends it to the orchestrator chat.'
      : `${part.label} has no orchestrator chat. The board keeps the message for the next one.`
  }
  return part.dispatcher.lost?.reason === 'gone'
    ? 'The dispatcher is archived or deleted. The board keeps the message for the next one.'
    : 'The board sends it to the dispatcher.'
}

function standingOutput(task: StandingDetail): Output {
  return { json: task, text: standingLine(task, Date.now()) }
}

/** Only the options that are there. */
async function standingContent(values: Values): Promise<EditStandingBody> {
  const instructions = values.text('instructions')
  const file = values.text('check')
  if (instructions === '-' && file === '-') throw usageError('Only one of --instructions and --check can read the standard input')
  const body: EditStandingBody = {}
  const every = values.text('every')
  const checkLimit = values.text('check-limit')
  const workerLimit = values.text('worker-limit')
  const maxStarts = values.text('max-starts')
  const model = values.text('model')
  const worker = values.text('worker')
  const rules = listOrNone(values, 'allow')
  const variables = listOrNone(values, 'env')
  if (every !== undefined) body.intervalMinutes = minutesOf('--every', every)
  if (checkLimit !== undefined) body.checkLimitMinutes = minutesOf('--check-limit', checkLimit)
  if (workerLimit !== undefined) body.workerLimitMinutes = minutesOf('--worker-limit', workerLimit)
  if (maxStarts !== undefined) body.maxStartsPerDay = numberOf('--max-starts', maxStarts)
  if (model !== undefined) body.model = model
  if (worker !== undefined) body.workerCommand = commandOf(worker)
  if (rules) body.permissions = rules
  if (variables) body.env = Object.fromEntries(variables.map(variableOf))
  if (instructions !== undefined) body.instructions = (await textOrInput(instructions))!
  const end = endOf(values)
  if (end !== undefined) body.end = end
  const prs = prCheckOf(values)
  if (file !== undefined && prs) throw usageError('Use --check or --prs, not both')
  if (file !== undefined) body.check = { kind: 'script', script: await textOfFile(file, LIMITS.checkScript) }
  if (prs) body.check = prs
  return body
}

/** Null without --prs. */
function prCheckOf(values: Values): StandingCheck | null {
  const repos = values.list('repo')
  const author = values.text('author') ?? null
  const events = values.list('on')
  const withBots = values.flag('with-bots')
  if (!values.flag('prs')) {
    if (repos.length > 0 || author !== null || events.length > 0 || withBots) {
      throw usageError('--repo, --author, --on and --with-bots need --prs')
    }
    return null
  }
  if (repos.length === 0 && author === null) throw usageError('--prs needs --repo or --author')
  for (const event of events) {
    if (!PR_EVENTS.some((known) => known === event)) throw usageError(`--on must be one of ${PR_EVENTS.join(', ')}`)
  }
  return { kind: 'prs', repos, author, events: PR_EVENTS.filter((event) => events.length === 0 || events.includes(event)), withBots }
}

/** Undefined without the options. The word none removes the end. */
function endOf(values: Values): StandingEnd | null | undefined {
  const length = values.text('for')
  const at = values.text('end-at')
  if (length !== undefined && at !== undefined) throw usageError('Use --for or --end-at, not both')
  if (isNone(length) || isNone(at)) return null
  if (length !== undefined) return { kind: 'after', minutes: minutesOf('--for', length) }
  return at === undefined ? undefined : { kind: 'at', at: startTimeOf(at) }
}

/** Null without the option. The word none alone is an empty list. */
function listOrNone(values: Values, name: string): string[] | null {
  const given = values.list(name)
  if (given.length === 0) return null
  if (!given.some(isNone)) return given
  if (given.length > 1) throw usageError(`Use "--${name} none" alone`)
  return []
}

function minutesOf(name: string, value: string): number {
  const [, count, unit] = /^([1-9]\d{0,5})([mhd])$/.exec(value) ?? []
  if (count === undefined) throw usageError(`${name} needs a number with m, h or d, for example 15m`)
  return Number(count) * { m: 1, h: 60, d: 1440 }[unit as 'm' | 'h' | 'd']
}

function variableOf(value: string): [string, string] {
  const end = value.indexOf('=')
  if (end < 1) throw usageError('--env needs NAME=VALUE')
  return [value.slice(0, end), value.slice(end + 1)]
}

function commandOf(value: string): string[] {
  let command: unknown
  try {
    command = JSON.parse(value)
  } catch {
    command = null
  }
  if (Array.isArray(command) && command.every((word) => typeof word === 'string')) return command
  throw usageError('--worker needs a JSON list of texts, for example \'["my-worker", "--model", "{model}"]\'')
}

function statusOf(value: string): Status {
  const status = value.toLowerCase().replace('-', '_')
  const known = STATUSES.find((candidate) => candidate === status)
  if (!known) throw usageError(`"${value}" is not a status. Use one of ${STATUSES.join(', ')}.`)
  return known
}

function priorityOf(value: string): Priority {
  const known = PRIORITIES.find((candidate) => candidate === value.toLowerCase())
  if (!known) throw usageError(`"${value}" is not a priority. Use one of ${PRIORITIES.join(', ')}.`)
  return known
}

function isNone(value: string | undefined): boolean {
  return value?.toLowerCase() === 'none'
}

/** The command knows the time zone of this Mac, so the server gets an instant. */
function startTimeOf(value: string): string {
  const time = parseTime(value)
  if (!time) {
    throw usageError(
      `"${value}" is not a date and time`,
      'Use for example 2030-01-04T01:00, in the local time of this Mac, or add an offset such as +01:00 or Z. ' +
        'A time that the clock change skips does not exist.',
    )
  }
  return time.toISOString()
}

/** The checks of the server, before a file is uploaded. */
function checkNewStart(startAt: string, status: Status | undefined, claim: boolean): void {
  if (claim) throw usageError('A ticket with a start time cannot be claimed now')
  if (status !== undefined && status !== 'backlog') {
    throw usageError('A ticket with a start time must be in Backlog until then')
  }
  if (Date.parse(startAt) <= Date.now()) throw usageError('The start time is in the past')
}

function numberOf(name: string, value: string): number {
  if (!/^[1-9]\d{0,8}$/.test(value)) throw usageError(`${name} needs a whole number from 1`)
  return Number(value)
}

/** The text itself, or the standard input for "-". */
async function textOrInput(value: string | undefined): Promise<string | undefined> {
  return value === '-' ? (await readInput()).toString('utf8').trimEnd() : value
}

async function readInput(): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) chunks.push(chunk)
  return Buffer.concat(chunks)
}

const docBody = (file: string) => textOfFile(file, LIMITS.docBody)

async function textOfFile(file: string, limit: number): Promise<string> {
  if (file !== '-' && !statSync(file, { throwIfNoEntry: false })?.isFile()) throw usageError(`${file} is not a file`)
  const content = file === '-' ? await readInput() : await readFile(file)
  let body: string
  try {
    body = new TextDecoder('utf-8', { fatal: true }).decode(content)
  } catch {
    throw usageError(`${file === '-' ? 'The input' : file} is not a UTF-8 text`)
  }
  if (body.length > limit) throw usageError(`The text is too long. The limit is ${limit} characters.`)
  return body
}

/** The first heading "# ..." that is not in a code block. */
export function headingOf(body: string): string | undefined {
  /** The marks that opened the code block. Only the same marks, and at least as many, close it. */
  let fence: string | null = null
  for (const line of body.split('\n')) {
    const [start, marks] = /^ {0,3}(`{3,}|~{3,})/.exec(line) ?? []
    const rest = start === undefined ? line : line.slice(start.length)
    if (fence !== null) {
      if (marks?.startsWith(fence) && rest.trim() === '') fence = null
    } else if (marks !== undefined && !(marks.startsWith('`') && rest.includes('`'))) {
      fence = marks
    } else if (line.startsWith('# ')) {
      const title = withoutClosingMarks(line.slice(2).trim())
      if (title !== '') return title
    }
  }
  return undefined
}

/** A heading can end with marks after a space, as in "# Title #". */
function withoutClosingMarks(heading: string): string {
  let end = heading.length
  while (heading[end - 1] === '#') end--
  return end === 0 || /\s/.test(heading[end - 1]!) ? heading.slice(0, end).trimEnd() : heading
}

function docTitle(title: string | undefined): string {
  if (title === undefined) throw usageError('The text has no heading "# ...". Add --title.')
  return cutToLine(title, LIMITS.docTitle)
}

/** What the argument of a lookup means. A file or folder that exists comes before a commit. */
async function lookupTarget(
  argument: string,
  isPath: boolean,
  isCommit: boolean,
): Promise<{ target: LookupBody; label: string }> {
  checkNoOption(argument)
  if (isPath && isCommit) throw usageError('Use only one of --path and --commit')
  if (!isPath && (isCommit || !lstatSync(argument, { throwIfNoEntry: false }))) {
    const hash = await resolveCommit(argument)
    if (hash !== null) {
      const label = `Commit ${hash.slice(0, 7)}`
      if ((await borderCommits()).has(hash)) return { target: { hash, patchId: null, files: [] }, label }
      const { patchId, files } = (await readCommit(hash)).commit
      return { target: { hash, patchId, files: files.slice(0, LIMITS.lookupFiles) }, label }
    }
    if (/^[0-9a-f]{7,64}$/i.test(argument)) {
      return { target: { hash: argument, patchId: null, files: [] }, label: `Commit ${argument}` }
    }
    if (isCommit) throw usageError(`"${argument}" is not a commit in this repository`)
  }
  const path = await pathInRepo(argument)
  return { target: { path }, label: path === '' ? 'Path . (the whole repository)' : `Path ${path}` }
}
