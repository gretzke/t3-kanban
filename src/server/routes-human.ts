import { LIMITS, type SubscribeBody } from '../shared/types.ts'
import { HUMAN, type App } from './app.ts'
import { requestedArea } from './areas.ts'
import { archiveTicket, listArchive, restoreTicket, setSettings, type ArchiveFilter } from './archive.ts'
import { repairDispatcher, repairOfDelivery } from './dispatcher.ts'
import { deleteDoc, getDoc } from './docs.ts'
import { deleteDraft, getDraft, listDrafts, saveDraft } from './drafts.ts'
import { badRequest, notFound } from './errors.ts'
import type { Events } from './events.ts'
import { created, noContent, ok, route, type Call, type Route } from './http.ts'
import {
  booleanField,
  clientIdField,
  deleteOptions,
  docVersion,
  draftFields,
  draftReference,
  draftVersion,
  lineField,
  listField,
  mediaIdsField,
  newPriorityField,
  newStatusField,
  numberParameter,
  optionalIndex,
  optionalText,
  parentKeyField,
  questionStatus,
  newSubProjectFields,
  requiredText,
  standingChanges,
  statusValue,
  subProjectChanges,
  subProjectIdField,
  textField,
  ticketChanges,
  timeField,
  uuidField,
  versionField,
  type Fields,
} from './input.ts'
import { deleteMedia, sendMedia, sendPreview, uploadMedia } from './media.ts'
import {
  deleteAllNotifications,
  deleteNotification,
  listNotifications,
  readNotifications,
} from './notifications.ts'
import { listFolders } from './folders.ts'
import { projectThreads, setOrchestrator, startOrchestrator } from './orchestrator.ts'
import { resolveDelivery, retryDelivery } from './outbox.ts'
import { openProject, projectById } from './projects.ts'
import { answerQuestion, deleteQuestion, getQuestion, listQuestions } from './questions.ts'
import { MAX_ENDPOINT } from './push-endpoint.ts'
import type { Push } from './push.ts'
import { settingsFields } from './settings.ts'
import { editStanding, endStanding, getStanding, pauseStanding, runStanding, startStanding } from './standing.ts'
import { createSubProject, deleteSubProject, editSubProject, subProjectArea } from './sub-projects.ts'
import { isThreadId } from './t3-cli.ts'
import { settingsView } from './token-saver-state.ts'
import { setTags } from './tags.ts'
import {
  addComment,
  attachMedia,
  boardState,
  createTicket,
  deleteTicket,
  editTicket,
  getTicket,
  moveTicket,
} from './tickets.ts'

const MAX_KEY = 100
const MAX_LABEL = 60

/** The routes of the two web listeners. Access is checked before, in access.ts. */
export function humanRoutes(app: App, events: Events, push: Push): Route[] {
  return [
    route('GET', '/api/state', () => ok(boardState(app, HUMAN))),
    route('GET', '/api/events', ({ req, res }) => {
      if (req.method === 'HEAD') return ok(undefined)
      events.subscribe(res)
      return undefined
    }),

    route('POST', '/api/tickets', async ({ body }) => {
      const fields = await body()
      return created(
        createTicket(app, HUMAN, {
          clientId: clientIdField(fields),
          projectId: requiredText(fields, 'projectId', 200),
          subProjectId: subProjectIdField(fields),
          parentKey: parentKeyField(fields) ?? null,
          title: lineField(fields, 'title', LIMITS.title),
          description: optionalText(fields, 'description', LIMITS.description) ?? '',
          status: newStatusField(fields),
          startAt: timeField(fields, 'startAt') ?? null,
          priority: newPriorityField(fields),
          tags: listField(fields, 'tags', LIMITS.tagsPerRequest),
          mediaIds: mediaIdsField(fields),
          claim: false,
          draft: draftReference(fields),
        }),
      )
    }),
    route('GET', '/api/tickets/:key', ({ params }) => ok(getTicket(app, HUMAN, params[0]!))),
    route('PATCH', '/api/tickets/:key', async ({ params, body }) => {
      const fields = await body()
      const subProjectId = fields.subProjectId === null ? null : subProjectIdField(fields)
      const changes = { ...ticketChanges(fields), ...(subProjectId === undefined ? {} : { subProjectId }) }
      return ok(editTicket(app, HUMAN, params[0]!, changes))
    }),
    route('DELETE', '/api/tickets/:key', ({ params, query }) => {
      deleteTicket(app, HUMAN, params[0]!, deleteOptions(query))
      return noContent()
    }),
    route('POST', '/api/tickets/:key/move', async ({ params, body }) => {
      const fields = await body()
      const before = fields.before === null ? null : optionalText(fields, 'before', 100)
      return ok(moveTicket(app, HUMAN, params[0]!, { status: statusValue(fields.status), before }))
    }),
    route('PUT', '/api/tickets/:key/tags', async ({ params, body }) =>
      ok(setTags(app, HUMAN, params[0]!, listField(await body(), 'tags', LIMITS.tagsPerRequest))),
    ),
    route('POST', '/api/tickets/:key/comments', async ({ params, body }) => {
      const fields = await body()
      return created(
        addComment(app, HUMAN, params[0]!, {
          clientId: clientIdField(fields),
          body: optionalText(fields, 'body', LIMITS.comment) ?? '',
          mediaIds: mediaIdsField(fields),
        }),
      )
    }),
    route('POST', '/api/tickets/:key/media', async ({ params, body }) =>
      ok(attachMedia(app, HUMAN, params[0]!, mediaIdsField(await body()))),
    ),

    route('POST', '/api/tickets/:key/archive', ({ params }) => ok(archiveTicket(app, HUMAN, params[0]!))),
    route('POST', '/api/tickets/:key/restore', ({ params }) => ok(restoreTicket(app, HUMAN, params[0]!))),
    route('GET', '/api/archive', ({ query }) =>
      ok(
        listArchive(app, {
          ...archivePart(query),
          tags: query.getAll('tag').filter((tag) => tag !== ''),
          text: query.get('q') ?? '',
          before: query.get('before') || null,
        }),
      ),
    ),
    route('GET', '/api/settings', () => ok(settingsView(app))),
    route('PUT', '/api/settings', async ({ body }) => ok(setSettings(app, HUMAN, settingsFields(await body())))),

    route('GET', '/api/drafts', () => ok(listDrafts(app, HUMAN))),
    route('GET', '/api/drafts/:id', (call) => ok(getDraft(app, HUMAN, draftId(call)))),
    route('PUT', '/api/drafts/:id', async (call) =>
      ok(saveDraft(app, HUMAN, draftId(call), draftFields(await call.body()))),
    ),
    route('DELETE', '/api/drafts/:id', (call) => {
      const version = draftVersion(Number(call.query.get('version') ?? Number.NaN), 'version')
      const writer = uuidField({ writer: call.query.get('writer') }, 'writer')
      const seq = versionField({ seq: Number(call.query.get('seq') ?? Number.NaN) }, 'seq')
      deleteDraft(app, HUMAN, draftId(call), version, writer, seq)
      return noContent()
    }),

    route('GET', '/api/docs/:key', ({ params, query }) => ok(getDoc(app, params[0]!, docVersion(query)))),
    route('DELETE', '/api/docs/:key', ({ params }) => {
      deleteDoc(app, HUMAN, params[0]!)
      return noContent()
    }),

    route('POST', '/api/projects/:id/opened', ({ params }) => {
      openProject(app, HUMAN, params[0]!)
      return noContent()
    }),
    route('GET', '/api/projects/:id/threads', async ({ params, query }) =>
      ok(await projectThreads(app, params[0]!, subProjectParameter(query) ?? null)),
    ),
    route('PUT', '/api/projects/:id/orchestrator', async ({ params, body }) => {
      const fields = await body()
      return ok(await setOrchestrator(app, HUMAN, params[0]!, threadIdField(fields), subProjectIdField(fields) ?? null))
    }),
    route('POST', '/api/projects/:id/orchestrator/start', async ({ params, body }) =>
      ok(startOrchestrator(app, HUMAN, params[0]!, subProjectIdField(await body()) ?? null)),
    ),
    route('POST', '/api/projects/:id/dispatcher/repair', async ({ params, body }) => {
      const area = requestedArea(app, projectById(app, params[0]!).id, subProjectIdField(await body()) ?? null)
      return ok(repairDispatcher(app, HUMAN, area))
    }),

    route('POST', '/api/projects/:id/sub-projects', async ({ params, body }) => {
      const fields = await body()
      const input = { ...newSubProjectFields(fields), clientId: clientIdField(fields), chat: chatField(fields), userAsked: true }
      return created(await createSubProject(app, HUMAN, params[0]!, input))
    }),
    route('PATCH', '/api/sub-projects/:id', async (call) =>
      ok(editSubProject(app, HUMAN, subProjectArea(app, numberParam(call)), subProjectChanges(await call.body()))),
    ),
    route('DELETE', '/api/sub-projects/:id', (call) => {
      deleteSubProject(app, HUMAN, numberParam(call))
      return noContent()
    }),
    route('GET', '/api/projects/:id/folders', ({ params, query }) =>
      ok(listFolders(app, HUMAN, params[0]!, query.get('path') ?? '')),
    ),

    route('POST', '/api/media', async ({ req }) => created(await uploadMedia(app, HUMAN, req))),
    route('DELETE', '/api/media/:id', ({ params }) => {
      deleteMedia(app, HUMAN, params[0]!)
      return noContent()
    }),
    route('GET', '/media/:id', async ({ req, res, params, query }) => {
      await sendMedia(app, req, res, params[0]!, query.get('download') === '1')
      return undefined
    }),
    route('GET', '/media/:id/preview', async ({ req, res, params }) => {
      await sendPreview(app, req, res, params[0]!)
      return undefined
    }),

    route('GET', '/api/questions', ({ query }) =>
      ok(listQuestions(app, HUMAN, { status: questionStatus(query), projectId: null })),
    ),
    route('GET', '/api/questions/:key', ({ params }) => ok(getQuestion(app, HUMAN, params[0]!))),
    route('POST', '/api/questions/:key/answer', async ({ params, body }) =>
      ok(answerQuestion(app, HUMAN, params[0]!, answerField(await body()))),
    ),
    route('DELETE', '/api/questions/:key', ({ params, query }) => {
      deleteQuestion(app, HUMAN, params[0]!, query.get('force') === '1')
      return noContent()
    }),

    // The user tells a chat to create a standing task, so there is no route for that.
    route('GET', '/api/standing/:key', ({ params, query }) => ok(getStanding(app, params[0]!, docVersion(query)))),
    route('PATCH', '/api/standing/:key', async ({ params, body }) =>
      ok(editStanding(app, HUMAN, params[0]!, standingChanges(await body()))),
    ),
    // The only way to approve a version of a standing task.
    route('POST', '/api/standing/:key/start', async ({ params, body }) => {
      const fields = await body()
      return ok(startStanding(app, HUMAN, params[0]!, versionField(fields, 'version'), booleanField(fields, 'showsEnd')))
    }),
    route('POST', '/api/standing/:key/pause', async ({ params, body }) =>
      ok(pauseStanding(app, HUMAN, params[0]!, timeField(await body(), 'until'))),
    ),
    route('POST', '/api/standing/:key/run', ({ params }) => ok(runStanding(app, params[0]!))),
    route('POST', '/api/standing/:key/end', ({ params }) => ok(endStanding(app, params[0]!))),

    route('GET', '/api/notifications', () => ok(listNotifications(app))),
    route('POST', '/api/notifications/read', async ({ body }) =>
      ok(readNotifications(app, HUMAN, notificationIds(await body()))),
    ),
    route('DELETE', '/api/notifications', () => ok(deleteAllNotifications(app, HUMAN))),
    route('DELETE', '/api/notifications/:id', (call) => ok(deleteNotification(app, HUMAN, numberParam(call)))),

    route('GET', '/api/push', () => ok(push.state())),
    route('POST', '/api/push/check', async () => ok({ reachable: await push.isReachable() })),

    // The access check allows a change only with the one origin of this listener.
    route('POST', '/api/push/subscriptions', async ({ req, body }) =>
      created(push.subscribe(HUMAN, req.headers.origin!, subscriptionField(await body()))),
    ),
    route('DELETE', '/api/push/subscriptions/:hash', (call) => {
      push.unsubscribe(HUMAN, hashParam(call))
      return noContent()
    }),

    route('POST', '/api/deliveries/:id/retry', (call) => ok(retryDelivery(app, HUMAN, numberParam(call)))),
    route('POST', '/api/deliveries/:id/resolve', (call) => ok(resolveDelivery(app, HUMAN, numberParam(call)))),
    route('POST', '/api/deliveries/:id/repair', (call) => ok(repairOfDelivery(app, HUMAN, numberParam(call)))),
  ]
}

function threadIdField(fields: Fields): string | null {
  if (fields.threadId === null) return null
  const threadId = textField(fields, 'threadId', 1000)
  if (!isThreadId(threadId)) throw badRequest('This is not a T3 thread id')
  return threadId
}

/** The chat of a new sub-project. Missing means that the board starts one. */
function chatField({ chat }: Fields): 'new' | { threadId: string } | null {
  if (chat === undefined || chat === 'new') return 'new'
  if (chat === null) return null
  const threadId = typeof chat === 'object' ? threadIdField(chat as Fields) : null
  if (threadId === null) throw badRequest('"chat" must be "new", null, or an object with a "threadId"')
  return { threadId }
}

function subProjectParameter(query: URLSearchParams): number | undefined {
  return numberParameter(query, 'subProjectId', Number.MAX_SAFE_INTEGER)
}

function archivePart(query: URLSearchParams): Pick<ArchiveFilter, 'projectId' | 'subProjectId'> {
  const projectId = query.get('projectId') || null
  if (!query.has('subProjectId')) return { projectId }
  if (projectId === null) throw badRequest('Use subProjectId only together with projectId')
  return { projectId, subProjectId: query.get('subProjectId') === 'none' ? null : subProjectParameter(query) }
}

function answerField(fields: Fields): { option: number } | { text: string } {
  const option = optionalIndex(fields, 'option')
  const hasText = fields.text !== undefined
  if ((option === undefined) === !hasText) throw badRequest('Send exactly one of "option" and "text"')
  return option === undefined ? { text: requiredText(fields, 'text', LIMITS.answer) } : { option }
}

function subscriptionField(fields: Fields): SubscribeBody {
  const keys = fields.keys
  if (typeof keys !== 'object' || keys === null) throw badRequest('"keys" must be an object')
  return {
    endpoint: textField(fields, 'endpoint', MAX_ENDPOINT),
    keys: {
      p256dh: textField(keys as Fields, 'p256dh', MAX_KEY),
      auth: textField(keys as Fields, 'auth', MAX_KEY),
    },
    label: lineField(fields, 'label', MAX_LABEL),
  }
}

function notificationIds(fields: Fields): number[] | 'all' {
  if (fields.all === true && fields.ids === undefined) return 'all'
  const ids = fields.ids
  if (fields.all !== undefined || !Array.isArray(ids) || !ids.every((id) => Number.isSafeInteger(id))) {
    throw badRequest('Send either "ids" as a list of numbers or "all": true')
  }
  return ids as number[]
}

function numberParam({ params }: Call): number {
  if (!/^\d{1,15}$/.test(params[0]!)) throw notFound('Not found')
  return Number(params[0])
}

function draftId({ params }: Call): string {
  return uuidField({ id: params[0] }, 'id')
}

function hashParam({ params }: Call): string {
  if (!/^[0-9a-f]{64}$/.test(params[0]!)) throw notFound('Not found')
  return params[0]!
}
