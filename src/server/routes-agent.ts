import type { IncomingMessage } from 'node:http'
import { LIMITS, type Priority, type Status } from '../shared/types.ts'
import { listAgents } from './agents.ts'
import type { Actor, App } from './app.ts'
import { archiveTicket, restoreTicket } from './archive.ts'
import { addCommits, commitsField } from './commits.ts'
import { dispatcherInfo, handOver, registerDispatcher, removeDispatcher, sendNote } from './dispatcher.ts'
import { addDoc, deleteDoc, docsOfProject, docsOfTicket, getDoc, updateDoc } from './docs.ts'
import { badRequest, messageOf } from './errors.ts'
import { created, noContent, ok, route, type Route } from './http.ts'
import {
  booleanField,
  deleteOptions,
  docChanges,
  docText,
  docVersion,
  lineField,
  listField,
  mediaIdsField,
  newPriorityField,
  newStatusField,
  numberParameter,
  optionalIndex,
  optionalText,
  parentKeyField,
  priorityValue,
  questionStatus,
  requiredText,
  standingChanges,
  standingFields,
  statusValue,
  ticketChanges,
  timeField,
} from './input.ts'
import { lookUp, lookupTarget } from './lookup.ts'
import { uploadMedia } from './media.ts'
import { orchestratorInfo, registerOrchestrator } from './orchestrator.ts'
import { agentContext, findProject, listProjectsForAgent, showThread, threadRef, type ProjectHints } from './projects.ts'
import { askQuestion, getQuestion, listQuestions, withdrawQuestion } from './questions.ts'
import { search } from './search.ts'
import {
  createStanding,
  editStanding,
  endStanding,
  getStanding,
  listStanding,
  pauseStanding,
  resumeStanding,
  runStanding,
} from './standing.ts'
import { isThreadId } from './t3-cli.ts'
import { addTags, removeTag, tagsOfProject } from './tags.ts'
import {
  addComment,
  attachMedia,
  claimTicket,
  createTicket,
  deleteTicket,
  editTicket,
  getTicket,
  listScheduled,
  listTickets,
  moveTicket,
  ticketByKey,
} from './tickets.ts'

const DEFAULT_LIMIT = 200
const MAX_LIMIT = 1000
const DEFAULT_HITS = 20
const MAX_HITS = 100

/**
 * The routes of the Unix socket. An agent can never answer a question, send a message to a
 * thread, retry one, change a notification or see the settings. Such a route must not be added here.
 * There are three exceptions. A start time: the server sends the ticket to the orchestrator chat when it is due.
 * A standing task: its worker can make a ticket that goes to that chat, but only for a version that the user
 * approved on the board. A route that starts a standing task or approves a version must never be added here.
 * A dispatcher: the orchestrator chat, and a dispatcher that handed over, can send a message to the present one. The
 * thread id comes from the caller, so each process of the user on this Mac can set it, as for the registration of the
 * chat.
 */
export function agentRoutes(app: App): Route[] {
  return [
    route('GET', '/agent/projects', () => ok(listProjectsForAgent(app))),
    route('GET', '/agent/context', async ({ req }) => ok(await agentContext(app, projectHints(req)))),
    route('GET', '/agent/tags', async ({ req }) => {
      const project = await findProject(app, projectHints(req))
      return ok(tagsOfProject(app, project.id))
    }),

    route('GET', '/agent/orchestrator', async ({ req }) =>
      ok(orchestratorInfo(app, await findProject(app, projectHints(req)), threadOf(req))),
    ),
    route('POST', '/agent/orchestrator', async ({ req, body }) => {
      const fields = await body()
      const options = { replace: booleanField(fields, 'replace'), userAsked: booleanField(fields, 'userAsked') }
      const project = await findProject(app, projectHints(req))
      return ok(await registerOrchestrator(app, actorOf(req), project, options))
    }),

    route('GET', '/agent/dispatcher', async ({ req }) =>
      ok(dispatcherInfo(app, await findProject(app, projectHints(req)), threadOf(req))),
    ),
    route('POST', '/agent/dispatcher', async ({ req, body }) => {
      const replace = booleanField(await body(), 'replace')
      const info = registerDispatcher(app, actorOf(req), await findProject(app, projectHints(req)), replace)
      fillThreadLink(app, threadOf(req))
      return ok(info)
    }),
    route('DELETE', '/agent/dispatcher', async ({ req }) =>
      ok(removeDispatcher(app, actorOf(req), await findProject(app, projectHints(req)))),
    ),
    route('POST', '/agent/dispatcher/hand-over', async ({ req }) =>
      ok(handOver(app, actorOf(req), await findProject(app, projectHints(req)))),
    ),
    route('POST', '/agent/dispatcher/messages', async ({ req, body }) => {
      const note = requiredText(await body(), 'body', LIMITS.comment)
      return ok(sendNote(app, actorOf(req), await findProject(app, projectHints(req)), note))
    }),

    route('GET', '/agent/agents', async ({ req, query }) =>
      ok(listAgents(app, await findProject(app, projectHints(req)), new Date(), query.get('all') === '1')),
    ),

    route('GET', '/agent/tickets', async ({ req, query }) => {
      const parentKey = parentKeyField({ parentKey: query.get('parent') ?? undefined }) ?? null
      const isScheduled = query.get('scheduled') === '1'
      if (isScheduled && (parentKey !== null || query.get('archived') === '1' || query.has('status'))) {
        throw badRequest('Use scheduled without parent, archived and status')
      }
      const needsProject = parentKey === null && query.get('all') !== '1'
      const project = needsProject ? await findProject(app, projectHints(req)) : null
      const tags = query.getAll('tag')
      const priorities = priorityFilter(query)
      const limit = numberParameter(query, 'limit', MAX_LIMIT) ?? DEFAULT_LIMIT
      if (isScheduled) {
        return ok(listScheduled(app, actorOf(req), { projectId: project?.id ?? null, priorities, tags, limit }))
      }
      return ok(
        listTickets(app, actorOf(req), {
          projectId: project?.id ?? null,
          parentKey,
          statuses: statusFilter(query),
          priorities,
          tags,
          archived: query.get('archived') === '1',
          limit,
        }),
      )
    }),
    route('GET', '/agent/tickets/:key', ({ req, params }) => ok(getTicket(app, actorOf(req), params[0]!))),
    route('POST', '/agent/tickets', async ({ req, body }) => {
      const actor = actorOf(req)
      const fields = await body()
      const parentKey = parentKeyField(fields) ?? null
      const ticket = createTicket(app, actor, {
        clientId: null,
        projectId: await projectOfNewTicket(app, projectHints(req), parentKey),
        parentKey,
        title: lineField(fields, 'title', LIMITS.title),
        description: optionalText(fields, 'description', LIMITS.description) ?? '',
        status: newStatusField(fields),
        startAt: timeField(fields, 'startAt') ?? null,
        priority: newPriorityField(fields),
        tags: listField(fields, 'tags', LIMITS.tagsPerRequest),
        mediaIds: mediaIdsField(fields),
        claim: booleanField(fields, 'claim'),
      })
      return created(ticket)
    }),
    route('PATCH', '/agent/tickets/:key', async ({ req, params, body }) =>
      ok(editTicket(app, actorOf(req), params[0]!, ticketChanges(await body()))),
    ),
    route('DELETE', '/agent/tickets/:key', ({ req, params, query }) => {
      deleteTicket(app, actorOf(req), params[0]!, deleteOptions(query))
      return noContent()
    }),
    route('POST', '/agent/tickets/:key/claim', async ({ req, params, body }) => {
      const takeover = booleanField(await body(), 'takeover')
      const ticket = claimTicket(app, actorOf(req), params[0]!, takeover)
      fillThreadLink(app, threadOf(req))
      return ok(ticket)
    }),
    route('POST', '/agent/tickets/:key/move', async ({ req, params, body }) => {
      const fields = await body()
      const comment = optionalText(fields, 'comment', LIMITS.comment)
      const mediaIds = mediaIdsField(fields)
      const hasComment = comment !== undefined || mediaIds.length > 0
      return ok(
        moveTicket(app, actorOf(req), params[0]!, {
          status: statusValue(fields.status),
          ...(hasComment ? { comment: { body: comment ?? '', mediaIds } } : {}),
        }),
      )
    }),
    route('POST', '/agent/tickets/:key/comments', async ({ req, params, body }) => {
      const fields = await body()
      return created(
        addComment(app, actorOf(req), params[0]!, {
          clientId: null,
          body: optionalText(fields, 'body', LIMITS.comment) ?? '',
          mediaIds: mediaIdsField(fields),
        }),
      )
    }),
    route('POST', '/agent/tickets/:key/media', async ({ req, params, body }) =>
      ok(attachMedia(app, actorOf(req), params[0]!, mediaIdsField(await body()))),
    ),
    route('POST', '/agent/tickets/:key/tags', async ({ req, params, body }) =>
      ok(addTags(app, actorOf(req), params[0]!, listField(await body(), 'tags', LIMITS.tagsPerRequest))),
    ),
    route('DELETE', '/agent/tickets/:key/tags/:tag', ({ req, params }) =>
      ok(removeTag(app, actorOf(req), params[0]!, params[1]!)),
    ),

    route('POST', '/agent/tickets/:key/archive', ({ req, params }) =>
      ok(archiveTicket(app, actorOf(req), params[0]!)),
    ),
    route('POST', '/agent/tickets/:key/restore', ({ req, params }) =>
      ok(restoreTicket(app, actorOf(req), params[0]!)),
    ),

    route(
      'POST',
      '/agent/tickets/:key/docs',
      async ({ req, params, body }) => {
        const fields = await body()
        const content = { title: lineField(fields, 'title', LIMITS.docTitle), body: docText(fields) }
        return created(addDoc(app, actorOf(req), params[0]!, content))
      },
      LIMITS.largeJsonBytes,
    ),
    route('GET', '/agent/docs', async ({ req, query }) => {
      const ticketKey = query.get('ticket')
      if (ticketKey !== null) return ok(docsOfTicket(app, ticketByKey(app, ticketKey).id))
      const project = await findProject(app, projectHints(req))
      return ok(docsOfProject(app, project.id))
    }),
    route('GET', '/agent/docs/:key', ({ params, query }) => ok(getDoc(app, params[0]!, docVersion(query)))),
    route(
      'PUT',
      '/agent/docs/:key',
      async ({ req, params, body }) => ok(updateDoc(app, actorOf(req), params[0]!, docChanges(await body()))),
      LIMITS.largeJsonBytes,
    ),
    route('DELETE', '/agent/docs/:key', ({ req, params }) => {
      deleteDoc(app, actorOf(req), params[0]!)
      return noContent()
    }),

    route(
      'POST',
      '/agent/tickets/:key/commits',
      async ({ req, params, body }) => ok(addCommits(app, actorOf(req), params[0]!, commitsField(await body()))),
      LIMITS.largeJsonBytes,
    ),
    route(
      'POST',
      '/agent/lookup',
      async ({ req, body }) => {
        const target = lookupTarget(await body())
        const project = await findProject(app, projectHints(req))
        return ok(lookUp(app, actorOf(req), project.id, target))
      },
      LIMITS.largeJsonBytes,
    ),
    route('GET', '/agent/search', async ({ req, query }) => {
      const project = query.get('all') === '1' ? null : await findProject(app, projectHints(req))
      const limit = numberParameter(query, 'limit', MAX_HITS) ?? DEFAULT_HITS
      return ok(search(app, query.get('q') ?? '', { projectId: project?.id ?? null, limit }))
    }),

    route('POST', '/agent/media', async ({ req }) => created(await uploadMedia(app, actorOf(req), req))),

    route('GET', '/agent/questions', async ({ req, query }) => {
      const project = query.get('all') === '1' ? null : await findProject(app, projectHints(req))
      return ok(listQuestions(app, actorOf(req), { status: questionStatus(query), projectId: project?.id ?? null }))
    }),
    route('GET', '/agent/questions/:key', ({ req, params }) => ok(getQuestion(app, actorOf(req), params[0]!))),
    route('POST', '/agent/questions', async ({ req, body }) => {
      const fields = await body()
      const input = {
        question: requiredText(fields, 'question', LIMITS.question),
        context: optionalText(fields, 'context', LIMITS.context) ?? '',
        options: listField(fields, 'options', LIMITS.maxOptions).map((option) =>
          lineField({ option }, 'option', LIMITS.option),
        ),
        recommended: optionalIndex(fields, 'recommended') ?? null,
        ticketKey: optionalText(fields, 'ticketKey', 100) ?? null,
        blocking: booleanField(fields, 'blocking'),
        mediaIds: mediaIdsField(fields),
      }
      const question = askQuestion(app, actorOf(req), await findProject(app, projectHints(req)), input)
      fillThreadLink(app, threadOf(req))
      return created(question)
    }),
    route('POST', '/agent/questions/:key/withdraw', async ({ req, params, body }) => {
      const reason = optionalText(await body(), 'reason', LIMITS.comment) ?? null
      return ok(await withdrawQuestion(app, actorOf(req), params[0]!, reason))
    }),

    route('GET', '/agent/standing', async ({ req, query }) => {
      const project = query.get('all') === '1' ? null : await findProject(app, projectHints(req))
      return ok(listStanding(app, { projectId: project?.id ?? null, ended: query.get('ended') === '1' }))
    }),
    route('POST', '/agent/standing', async ({ req, body }) => {
      const input = standingFields(await body())
      const { id } = await findProject(app, projectHints(req))
      const task = createStanding(app, actorOf(req), id, input)
      fillThreadLink(app, threadOf(req))
      return created(task)
    }),
    route('GET', '/agent/standing/:key', ({ params, query }) => ok(getStanding(app, params[0]!, docVersion(query)))),
    route('PATCH', '/agent/standing/:key', async ({ req, params, body }) => {
      const task = editStanding(app, actorOf(req), params[0]!, standingChanges(await body()))
      fillThreadLink(app, threadOf(req))
      return ok(task)
    }),
    route('POST', '/agent/standing/:key/pause', async ({ req, params, body }) =>
      ok(pauseStanding(app, actorOf(req), params[0]!, timeField(await body(), 'until'))),
    ),
    route('POST', '/agent/standing/:key/resume', ({ params }) => ok(resumeStanding(app, params[0]!))),
    route('POST', '/agent/standing/:key/run', ({ params }) => ok(runStanding(app, params[0]!))),
    route('POST', '/agent/standing/:key/end', ({ params }) => ok(endStanding(app, params[0]!))),
  ]
}

function headerOf(req: IncomingMessage, name: string): string | null {
  const value = req.headers[name]
  return typeof value === 'string' && value !== '' ? value : null
}

function threadOf(req: IncomingMessage): string | null {
  const threadId = headerOf(req, 'x-kanban-thread')
  if (threadId !== null && !isThreadId(threadId)) throw badRequest('This is not a T3 thread id')
  return threadId
}

function actorOf(req: IncomingMessage): Actor {
  return { type: 'agent', threadId: threadOf(req) }
}

/** The selector and the paths are percent-encoded, because a header cannot carry all characters. */
function projectHints(req: IncomingMessage): ProjectHints {
  const selector = headerOf(req, 'x-kanban-project')
  const paths = headerOf(req, 'x-kanban-paths')
  const threadId = threadOf(req)
  try {
    return {
      selector: selector === null ? null : decodeURIComponent(selector),
      threadId,
      paths: paths === null ? [] : pathList(JSON.parse(decodeURIComponent(paths))),
    }
  } catch {
    throw badRequest('The headers X-Kanban-Project and X-Kanban-Paths must be percent-encoded')
  }
}

function pathList(value: unknown): string[] {
  if (!Array.isArray(value) || !value.every((path) => typeof path === 'string')) throw new Error('not a list')
  return value
}

function statusFilter(query: URLSearchParams): Status[] | null {
  const statuses = query.getAll('status').map(statusValue)
  return statuses.length > 0 ? statuses : null
}

function priorityFilter(query: URLSearchParams): Priority[] | null {
  const priorities = query.getAll('priority').map(priorityValue)
  return priorities.length > 0 ? priorities : null
}

/** The parent decides, not the folder. A selector stays, so that another project gives an error. */
async function projectOfNewTicket(app: App, hints: ProjectHints, parentKey: string | null): Promise<string> {
  if (parentKey !== null && hints.selector === null) return ticketByKey(app, parentKey).project_id
  return (await findProject(app, hints)).id
}

/** The board links to the thread. The answer to the agent does not wait for that. */
function fillThreadLink(app: App, threadId: string | null): void {
  if (threadId === null || threadRef(app, threadId).link !== null) return
  showThread(app, threadId).catch((error) =>
    app.log('error', 'thread.show', { thread: threadId, error: messageOf(error) }),
  )
}
