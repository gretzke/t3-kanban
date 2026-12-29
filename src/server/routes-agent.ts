import type { IncomingMessage } from 'node:http'
import { LIMITS, STATUSES, type Status } from '../shared/types.ts'
import type { Actor, App } from './app.ts'
import { badRequest, messageOf } from './errors.ts'
import { created, noContent, ok, route, type Route } from './http.ts'
import {
  booleanField,
  lineField,
  listField,
  mediaIdsField,
  optionalIndex,
  optionalText,
  requiredText,
  statusValue,
} from './input.ts'
import { uploadMedia } from './media.ts'
import { orchestratorInfo, registerOrchestrator } from './orchestrator.ts'
import { agentContext, findProject, listProjects, showThread, threadRef, type ProjectHints } from './projects.ts'
import { askQuestion, getQuestion, listQuestions, withdrawQuestion } from './questions.ts'
import { questionStatus, ticketChanges } from './routes-human.ts'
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
  listTickets,
  moveTicket,
} from './tickets.ts'

const DEFAULT_LIMIT = 200
const MAX_LIMIT = 1000

/**
 * The routes of the Unix socket. An agent can never answer a question, send a message to a
 * thread, retry one or change a notification. Such a route must not be added here.
 */
export function agentRoutes(app: App): Route[] {
  return [
    route('GET', '/agent/projects', () => ok(listProjects(app))),
    route('GET', '/agent/context', async ({ req }) => ok(await agentContext(app, projectHints(req)))),
    route('GET', '/agent/tags', async ({ req }) => {
      const project = await findProject(app, projectHints(req))
      return ok(tagsOfProject(app, project.id))
    }),

    route('GET', '/agent/orchestrator', async ({ req }) =>
      ok(orchestratorInfo(app, await findProject(app, projectHints(req)), threadOf(req))),
    ),
    route('POST', '/agent/orchestrator', async ({ req, body }) => {
      const replace = booleanField(await body(), 'replace')
      const project = await findProject(app, projectHints(req))
      return ok(await registerOrchestrator(app, actorOf(req), project, replace))
    }),

    route('GET', '/agent/tickets', async ({ req, query }) => {
      const project = query.get('all') === '1' ? null : await findProject(app, projectHints(req))
      return ok(
        listTickets(app, actorOf(req), {
          projectId: project?.id ?? null,
          statuses: statusFilter(query),
          tags: query.getAll('tag'),
          limit: limitOf(query),
        }),
      )
    }),
    route('GET', '/agent/tickets/:key', ({ req, params }) => ok(getTicket(app, actorOf(req), params[0]!))),
    route('POST', '/agent/tickets', async ({ req, body }) => {
      const actor = actorOf(req)
      const fields = await body()
      const project = await findProject(app, projectHints(req))
      const ticket = createTicket(app, actor, {
        clientId: null,
        projectId: project.id,
        title: lineField(fields, 'title', LIMITS.title),
        description: optionalText(fields, 'description', LIMITS.description) ?? '',
        status: statusValue(fields.status ?? 'todo'),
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
      deleteTicket(app, actorOf(req), params[0]!, query.get('force') === '1')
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
      const findProjectId = async () => (await findProject(app, projectHints(req))).id
      return ok(await withdrawQuestion(app, actorOf(req), params[0]!, reason, findProjectId))
    }),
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
  try {
    return {
      selector: selector === null ? null : decodeURIComponent(selector),
      threadId: threadOf(req),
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

function statusFilter(query: URLSearchParams): Status[] {
  const statuses = query.getAll('status').map(statusValue)
  return statuses.length > 0 ? statuses : STATUSES.filter((status) => status !== 'done')
}

function limitOf(query: URLSearchParams): number {
  const value = query.get('limit')
  if (value === null) return DEFAULT_LIMIT
  const limit = Number(value)
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
    throw badRequest(`The limit must be a whole number from 1 to ${MAX_LIMIT}`)
  }
  return limit
}

/** The board links to the thread. The answer to the agent does not wait for that. */
function fillThreadLink(app: App, threadId: string | null): void {
  if (threadId === null || threadRef(app, threadId).link !== null) return
  showThread(app, threadId).catch((error) =>
    app.log('error', 'thread.show', { thread: threadId, error: messageOf(error) }),
  )
}
