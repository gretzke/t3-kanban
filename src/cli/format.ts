import { localTime } from '../shared/time.ts'
import type {
  AddTagsResult,
  Agent,
  AgentList,
  Comment,
  Commit,
  Delivery,
  DocSummary,
  LookupMatch,
  LookupResult,
  LookupTicket,
  Media,
  OrchestratorInfo,
  Project,
  Question,
  SearchHit,
  Tag,
  TicketDetail,
  TicketSummary,
  UpdateDocResult,
} from '../shared/types.ts'

export function ticketLine(ticket: TicketSummary): string {
  return lineOf(ticket, parentMark(ticket.parent?.key))
}

/** For a place that already shows the parent. */
function lineWithoutParent(ticket: TicketSummary): string {
  return lineOf(ticket, '')
}

function lineOf(ticket: TicketSummary, parent: string): string {
  const { key, status, title, progress, archivedAt } = ticket
  const priority = ticket.priority === 'medium' ? '' : ticket.priority
  const tags = ticket.tags.map((tag) => `#${tag}`).join(' ')
  const done = progress ? `${progress.done}/${progress.total} sub-tickets done` : ''
  return line(key, status, priority, title, tags, startMark(ticket), done, parent, archivedMark(archivedAt !== null))
}

function startMark({ startAt, lateSince }: TicketSummary): string {
  if (startAt !== null) return `starts ${localTime(new Date(startAt))}`
  return lateSince === null ? '' : `not started since ${localTime(new Date(lateSince))}`
}

function parentMark(parentKey: string | null | undefined): string {
  return parentKey ? `(sub-ticket of ${parentKey})` : ''
}

/** The parts that are not empty. */
function line(...parts: string[]): string {
  return parts.filter((part) => part !== '').join('  ')
}

function archivedMark(isArchived: boolean): string {
  return isArchived ? '(archived)' : ''
}

export function ticketList(tickets: TicketSummary[]): string {
  return tickets.length === 0 ? 'No tickets.' : tickets.map(ticketLine).join('\n')
}

export function subticketList(tickets: TicketSummary[]): string {
  return tickets.length === 0 ? 'No tickets.' : tickets.map(lineWithoutParent).join('\n')
}

/** The ticket, and the names of its sub-tickets that are not in Done. */
export function ticketWithOpenWork(ticket: TicketDetail): string {
  const open = ticket.subtickets.filter(({ status }) => status !== 'done').map(({ key, status }) => `${key} (${status})`)
  return open.length === 0 ? ticketLine(ticket) : `${ticketLine(ticket)}\nOpen sub-tickets: ${open.join(', ')}`
}

export function ticketText(ticket: TicketDetail): string {
  const { parent, thread } = ticket
  const sections = [
    [
      lineWithoutParent(ticket),
      parent && `Parent: ${line(parent.key, parent.title)}`,
      `Created by ${authorName(ticket.createdBy)} at ${ticket.createdAt}, updated at ${ticket.updatedAt}`,
      ticket.archivedAt && `Archived: ${ticket.archivedAt}`,
      thread && `Claimed by thread: ${thread.link ?? thread.id}`,
    ]
      .filter(Boolean)
      .join('\n'),
    ticket.description,
    section('Sub-tickets', ticket.subtickets.map((subticket) => `  ${lineWithoutParent(subticket)}`)),
    section('Media', ticket.media.map(mediaLine)),
    section('Docs', ticket.docs.map(ticketDocLine)),
    section('Commits', ticket.commits.map(commitLine)),
    ...ticket.comments.map(commentText),
    ...ticket.questions.map(questionText),
  ]
  return sections.filter((section) => section !== '').join('\n\n')
}

function section(title: string, lines: string[]): string {
  return lines.length === 0 ? '' : [`${title}:`, ...lines].join('\n')
}

function ticketDocLine(doc: DocSummary): string {
  return `  ${line(doc.key, doc.title, `version ${doc.version}`, doc.updatedAt)}`
}

function commitLine(commit: Commit): string {
  return `  ${line(commit.hash.slice(0, 7), commit.subject)}`
}

function docLine(doc: DocSummary): string {
  return line(doc.key, doc.ticketKey, doc.title, `version ${doc.version}`, doc.updatedAt)
}

export function docList(docs: DocSummary[]): string {
  return docs.length === 0 ? 'No docs.' : docs.map(docLine).join('\n')
}

export function updatedDoc({ doc, changed }: UpdateDocResult): string {
  if (!changed) return `${doc.key} is the same as version ${doc.version}. There is no new version.`
  return line(doc.key, doc.title, `version ${doc.version}`)
}

const LOOKUP_NOTES: Record<LookupMatch, string> = {
  commit: '',
  patch: 'No ticket has this hash. These tickets have a commit with the same change, for example from before a rebase.',
  path: 'No ticket has this commit. These tickets changed the same files, so they are a hint and not a proof.',
}

export function lookupText(label: string, isCommit: boolean, { match, tickets }: LookupResult): string {
  if (tickets.length === 0) return `${label}\nNo ticket found.`
  const head = [label, isCommit ? LOOKUP_NOTES[match] : ''].filter((part) => part !== '').join('\n')
  return [head, ...tickets.map(lookupTicketText)].join('\n\n')
}

function lookupTicketText(ticket: LookupTicket): string {
  return [
    line(ticket.key, ticket.status, ticket.title, parentMark(ticket.parent?.key), archivedMark(ticket.archived)),
    section('Commits', ticket.commits.map(commitLine)),
    section('Docs', ticket.docs.map(ticketDocLine)),
    section('Answers of the user', ticket.questions.map((question) => `  ${questionLine(question)}`)),
  ]
    .filter((part) => part !== '')
    .join('\n')
}

export function hitList(hits: SearchHit[]): string {
  return hits.length === 0 ? 'Nothing found.' : hits.map(hitText).join('\n')
}

function hitText(hit: SearchHit): string {
  const ticketKey = hit.ticketKey === null || hit.ticketKey === hit.key ? '' : hit.ticketKey
  const title = hit.title.replace(/\s+/g, ' ')
  const head = line(hit.key, hit.kind, ticketKey, title, parentMark(hit.parentKey), archivedMark(hit.archived))
  return hit.snippet === '' ? head : `${head}\n  ${hit.snippet}`
}

export function commentText(comment: Comment): string {
  return [
    `Comment by ${authorName(comment.author)} at ${comment.createdAt}${deliveryNote(comment.delivery)}:`,
    comment.body,
    ...comment.media.map(mediaLine),
  ]
    .filter((line) => line !== '')
    .join('\n')
}

export function questionLine(question: Question): string {
  const parts = [question.key, question.status, question.question]
  if (question.answer) parts.push(`Answer: ${question.answer.text}`)
  return parts.join('  ')
}

export function questionList(questions: Question[]): string {
  return questions.length === 0 ? 'No questions.' : questions.map(questionLine).join('\n')
}

export function questionText(question: Question): string {
  const { answer } = question
  return [
    `${question.key}  ${question.status}${question.blocking ? '  blocking' : ''}${ticketNote(question)}`,
    `Question: ${question.question}`,
    question.context && `Context: ${question.context}`,
    ...question.options.map(
      (option, index) => `  ${index + 1}. ${option}${index === question.recommended ? ' (recommended)' : ''}`,
    ),
    ...question.media.map(mediaLine),
    answer &&
      `Answer of the user${answer.option === null ? ' (own words)' : ''}: ${answer.text}${deliveryNote(question.delivery)}`,
    question.withdrawReason && `Withdrawn: ${question.withdrawReason}`,
  ]
    .filter(Boolean)
    .join('\n')
}

function ticketNote(question: Question): string {
  return question.ticketKey ? `  ${question.ticketKey}` : ''
}

export function projectList(projects: Project[]): string {
  return projects
    .map(({ prefix, label, root, hidden }) => line(prefix, label, root, hidden ? '(gone in T3 Code)' : ''))
    .join('\n')
}

export function orchestratorText({ project, orchestrator, isThisThread }: OrchestratorInfo): string {
  if (!orchestrator) {
    return `${project.label} has no orchestrator chat. Register this chat with: kanban orchestrator register`
  }
  const name = [orchestrator.title, orchestrator.link ?? orchestrator.id].filter(Boolean).join('  ')
  return `Orchestrator chat of ${project.label}: ${name}${isThisThread ? '  (this chat)' : ''}`
}

export function agentList({ agents, more }: AgentList, time: number): string {
  const lines = agents.map((agent) => agentLine(agent, time))
  if (more > 0) lines.push(`${more} more with --all`)
  return lines.length === 0 ? 'No agents.' : lines.join('\n')
}

function agentLine(agent: Agent, time: number): string {
  return line(
    agentState(agent),
    agent.title,
    agent.parent ? `(started by ${agent.parent.title})` : '',
    agent.model ?? '',
    `active ${duration(time - Date.parse(agent.lastActivityAt))} ago`,
    contextNote(agent.context),
    cacheNote(agent, time),
    agent.threadId,
  )
}

const WAITS_FOR = {
  user: 'the user',
  limit: 'a limit',
  background: 'a background task',
  agents: 'its agents',
} as const

function agentState({ state, waitsFor, lostTask }: Agent): string {
  if (waitsFor !== null) return `waiting for ${WAITS_FOR[waitsFor]}`
  return `${state.replace('_', ' ')}${lostTask ? ', lost its background task' : ''}`
}

function contextNote(context: Agent['context']): string {
  if (!context) return 'context unknown'
  const { usedTokens, maxTokens, compactAt } = context
  const share = Math.round((usedTokens / maxTokens) * 100)
  const compacts = compactAt === null ? '' : `, compacts at ${thousands(compactAt)}`
  return `${thousands(usedTokens)} of ${thousands(maxTokens)} tokens (${share}%)${compacts}`
}

function thousands(value: number): string {
  return `${Math.round(value / 1000)}k`
}

function cacheNote({ cacheExpiresAt, cacheWarm }: Agent, time: number): string {
  if (cacheExpiresAt === null) return 'cache unknown'
  return cacheWarm ? `cache warm for ${duration(Date.parse(cacheExpiresAt) - time)}` : 'cache cold'
}

function duration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  if (seconds < 60) return `${seconds} s`
  return seconds < 3600 ? `${Math.floor(seconds / 60)} min` : `${Math.floor(seconds / 3600)} h`
}

export function tagList(tags: Tag[]): string {
  return tags.length === 0 ? 'No tags.' : tags.map((tag) => `${tag.name}  ${tag.tickets}`).join('\n')
}

export function addedTags(result: AddTagsResult): string {
  const lines = [ticketLine(result.ticket)]
  for (const tag of result.created) {
    const similar = result.similar[tag]
    lines.push(similar ? `New tag: ${tag}. Similar tags exist: ${similar.join(', ')}` : `New tag: ${tag}`)
  }
  return lines.join('\n')
}

function mediaLine(media: Media): string {
  return `  ${media.path}  ${media.mime}  ${media.size} bytes`
}

function authorName(author: 'human' | 'agent'): string {
  return author === 'human' ? 'the user' : 'an agent'
}

function deliveryNote(delivery: Delivery | null): string {
  return delivery && delivery.state !== 'sent' ? ` (delivery: ${delivery.state})` : ''
}
