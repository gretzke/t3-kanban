import type { ParseArgsConfig } from 'node:util'
import {
  LIMITS,
  STATUSES,
  type AddTagsResult,
  type Comment,
  type OrchestratorInfo,
  type Project,
  type Question,
  type Status,
  type Tag,
  type TicketDetail,
  type TicketSummary,
} from '../shared/types.ts'
import { usageError, type Client } from './client.ts'
import {
  addedTags,
  commentText,
  orchestratorText,
  projectList,
  questionLine,
  questionList,
  questionText,
  tagList,
  ticketLine,
  ticketList,
  ticketText,
} from './format.ts'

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

const ticketPath = (key: string) => `/agent/tickets/${encodeURIComponent(key)}`
const questionPath = (key: string) => `/agent/questions/${encodeURIComponent(key)}`
const ticketOutput = (ticket: TicketDetail): Output => ({ json: ticket, text: ticketLine(ticket) })

export const COMMANDS: Record<string, Command> = {
  list: {
    usage: 'list [--all] [--status S]... [--tag T]... [--limit N]',
    options: { all: flag, status: list, tag: list, limit: text },
    args: [0, 0],
    async run({ client, values }) {
      const query = new URLSearchParams()
      if (values.flag('all')) query.set('all', '1')
      for (const status of values.list('status')) query.append('status', statusOf(status))
      for (const tag of values.list('tag')) query.append('tag', tag)
      const limit = values.text('limit')
      if (limit !== undefined) query.set('limit', limit)
      const tickets = await client.get<TicketSummary[]>(`/agent/tickets?${query}`)
      return { json: tickets, text: ticketList(tickets) }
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
    usage: 'create TITLE [--description TEXT|-] [--status S] [--tag T]... [--attach FILE]... [--claim]',
    options: { description: text, status: text, tag: list, attach: list, claim: flag },
    args: [1, 1],
    async run({ client, args, values }) {
      const status = values.text('status')
      const body = {
        title: args[0],
        description: await textOrInput(values.text('description')),
        status: status === undefined ? 'todo' : statusOf(status),
        tags: values.list('tag'),
        claim: values.flag('claim'),
        mediaIds: await client.upload(values.list('attach')),
      }
      return ticketOutput(await client.send('POST', '/agent/tickets', body))
    },
  },
  edit: {
    usage: 'edit KEY [--title T] [--description TEXT|-]',
    options: { title: text, description: text },
    args: [1, 1],
    async run({ client, args, values }) {
      const title = values.text('title')
      const description = await textOrInput(values.text('description'))
      if (title === undefined && description === undefined) throw usageError('Add --title or --description')
      return ticketOutput(await client.send('PATCH', ticketPath(args[0]!), { title, description }))
    },
  },
  claim: {
    usage: 'claim KEY [--takeover]',
    options: { takeover: flag },
    args: [1, 1],
    async run({ client, args, values }) {
      const body = { takeover: values.flag('takeover') }
      return ticketOutput(await client.send('POST', `${ticketPath(args[0]!)}/claim`, body))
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
      return ticketOutput(await client.send('POST', `${ticketPath(args[0]!)}/move`, body))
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
  delete: {
    usage: 'delete KEY --yes [--force]',
    options: { yes: flag, force: flag },
    args: [1, 1],
    async run({ client, args, values }) {
      const key = args[0]!
      if (!values.flag('yes')) throw usageError(`This deletes ${key} with its comments and media. Add --yes to confirm.`)
      await client.send('DELETE', `${ticketPath(key)}${values.flag('force') ? '?force=1' : ''}`)
      return { json: { deleted: key }, text: `Deleted ${key}` }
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
  orchestrator: {
    usage: 'orchestrator',
    args: [0, 0],
    async run({ client }) {
      const info = await client.get<OrchestratorInfo>('/agent/orchestrator')
      return { json: info, text: orchestratorText(info) }
    },
  },
  'orchestrator register': {
    usage: 'orchestrator register [--replace]',
    options: { replace: flag },
    args: [0, 0],
    async run({ client, values }) {
      const body = { replace: values.flag('replace') }
      const info = await client.send<OrchestratorInfo>('POST', '/agent/orchestrator', body)
      return { json: info, text: orchestratorText(info) }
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
      const question = await client.send<Question>('POST', '/agent/questions', body)
      return { json: question, text: `${questionLine(question)}\nThe answer arrives in this thread. Do not wait for it.` }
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
}

function statusOf(value: string): Status {
  const status = value.toLowerCase().replace('-', '_')
  const known = STATUSES.find((candidate) => candidate === status)
  if (!known) throw usageError(`"${value}" is not a status. Use one of ${STATUSES.join(', ')}.`)
  return known
}

function numberOf(name: string, value: string): number {
  if (!/^[1-9]\d{0,8}$/.test(value)) throw usageError(`${name} needs a whole number from 1`)
  return Number(value)
}

/** The text itself, or the standard input for "-". */
async function textOrInput(value: string | undefined): Promise<string | undefined> {
  if (value !== '-') return value
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) chunks.push(chunk)
  return Buffer.concat(chunks).toString('utf8').trimEnd()
}
