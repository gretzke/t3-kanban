import type {
  CreateTicketBody,
  CreateCommentBody,
  Media,
  Project,
  EditTicketBody,
  TicketDetail,
} from '../src/shared/types.ts'
import { incompleteStart, startChange, startInput } from './schedule.ts'
import { api, Failure } from './api.ts'
import { PRIORITIES, STATUSES } from '../src/shared/types.ts'
import { normalizedTag } from '../src/shared/tags.ts'

export interface Draft extends Omit<Required<CreateTicketBody>, 'mediaIds' | 'parentKey' | 'startAt'> {
  startInput: string
  files: Media[]
  tagInput: string
  retry?: CreateTicketBody
}

export function draft(projectId: string, saved: string | null): Draft {
  if (saved) {
    try {
      const value = JSON.parse(saved)
      if (
        typeof value.title === 'string' &&
        typeof value.description === 'string' &&
        typeof value.projectId === 'string' &&
        typeof value.clientId === 'string' &&
        STATUSES.includes(value.status) &&
        Array.isArray(value.tags) &&
        Array.isArray(value.files)
      )
        return {
          ...value,
          startInput: value.retry
            ? startInput(value.retry.startAt)
            : value.status === 'backlog' && typeof value.startInput === 'string'
              ? value.startInput
              : '',
          clientId: value.retry?.clientId ?? crypto.randomUUID(),
          files: recentFiles(value.files),
          tagInput: value.tagInput ?? '',
          priority: PRIORITIES.includes(value.priority) ? value.priority : 'medium',
        }
    } catch {
      /* Ignore incomplete storage. */
    }
  }
  return {
    projectId,
    title: '',
    description: '',
    tags: [],
    tagInput: '',
    status: 'todo',
    priority: 'medium',
    startInput: '',
    clientId: crypto.randomUUID(),
    files: [],
  }
}

export function chooseColumn(data: Draft, status: Draft['status']): Draft {
  return { ...data, status, startInput: status === 'backlog' ? data.startInput : '' }
}

export function chooseStart(data: Draft, startInput: string): Draft {
  return { ...data, startInput, status: startInput ? 'backlog' : data.status }
}

export function createRequest(
  data: Draft,
  projectId: string,
  parentKey: string | undefined,
  files: Media[],
  badInput: boolean,
  now = Date.now(),
): { request: CreateTicketBody } | { error: string } {
  if (data.retry) return { request: data.retry }
  if (badInput) return { error: incompleteStart }
  const change = startChange(data.startInput, '', now)
  if (change.error) return { error: change.error }
  const { title, description, status, priority, clientId } = data
  return {
    request: {
      clientId,
      title,
      description,
      projectId,
      parentKey,
      status,
      priority,
      startAt: change.startAt ?? undefined,
      tags: tagsFor(data),
      mediaIds: files.map((f) => f.id),
    },
  }
}

export function availableProject(id: string, projects: Pick<Project, 'hidden' | 'id'>[]) {
  return projects.some((p) => p.id === id && !p.hidden) ? id : ''
}

export function recentFiles(files: Media[], now = Date.now()) {
  return files.filter((file) => Date.parse(file.createdAt) > now - 24 * 60 * 60 * 1000)
}

export function sameIntent(saved: string | null, clientId: string) {
  try {
    return saved !== null && JSON.parse(saved)?.clientId === clientId
  } catch {
    return false
  }
}

export function clearIntent(key: string, clientId: string) {
  if (sameIntent(localStorage.getItem(key), clientId)) localStorage.removeItem(key)
}

export function needsExactRetry(error: unknown, locked = false) {
  if (!(error instanceof Failure)) return true
  // An upstream rejection of a retry says nothing about the original write.
  if (locked) return ![400, 404, 409, 413].includes(error.status)
  return error.status < 400 || error.status >= 500
}

// Store the exact request before sending. A reload can interrupt the response just like a lost connection.
export async function postIntent<T extends CreateTicketBody | CreateCommentBody, R>(
  key: string,
  draft: { clientId: string; files: Media[]; retry?: T },
  request: T,
  send: (request: T) => Promise<R>,
  setRetry: (request: T | undefined) => void,
) {
  localStorage.setItem(key, JSON.stringify({ ...draft, retry: request }))
  setRetry(request)
  try {
    const result = await send(request)
    clearIntent(key, request.clientId)
    return result
  } catch (error) {
    if (!needsExactRetry(error, !!draft.retry)) {
      if (sameIntent(localStorage.getItem(key), request.clientId)) {
        localStorage.setItem(key, JSON.stringify({ ...draft, retry: undefined }))
      }
      setRetry(undefined)
    }
    throw error
  }
}

export function commentDraft(saved: string | null) {
  if (saved) {
    try {
      const data = JSON.parse(saved)
      const retry: CreateCommentBody | undefined = data.retry
      if (typeof data.clientId === 'string' && Array.isArray(data.files))
        return {
          clientId: retry?.clientId ?? crypto.randomUUID(),
          body: String(retry?.body ?? data.body ?? ''),
          files: recentFiles(data.files),
          retry,
        }
    } catch {
      /* Ignore incomplete storage. */
    }
  }
  return { clientId: crypto.randomUUID() as string, body: '', files: [] as Media[], retry: undefined }
}

export function tagsFor(data: Pick<Draft, 'tags' | 'tagInput'>) {
  return [...new Set([...data.tags, data.tagInput.trim()].filter(Boolean))]
}

type Fields = Pick<TicketDetail, 'title' | 'description' | 'tags'>
interface EditBaseline extends Fields {
  uncertainText?: EditTicketBody
  uncertainTags?: Set<string>
}

export function textChanges(base: EditBaseline, local: Fields, live: Fields) {
  const patch: EditTicketBody = {}
  const conflicts: string[] = []
  for (const field of ['title', 'description'] as const) {
    const attempted = base.uncertainText?.[field]
    if (local[field] === live[field] || (attempted === undefined && local[field] === base[field])) continue
    patch[field] = local[field]
    if (live[field] !== base[field] && live[field] !== attempted) conflicts.push(field)
  }
  return { patch, conflicts }
}

export function mergeTags(base: string[], local: string[], live: string[], uncertain?: Set<string>) {
  const before = new Set(base.map(normalizedTag))
  const after = new Set(local.map(normalizedTag))
  const changed = (name: string) => uncertain?.has(name) || before.has(name) !== after.has(name)
  const retained = live.filter((t) => !changed(t) || after.has(t))
  const added = local.filter((t) => changed(normalizedTag(t)) && !live.includes(normalizedTag(t)))
  return [...retained, ...added]
}

export function missingFiles(files: Media[], attached: Media[]) {
  const existing = new Set(attached.map((f) => f.id))
  return files.map((f) => f.id).filter((id) => !existing.has(id))
}

export function editBaseline(item: Fields): EditBaseline {
  return { title: item.title, description: item.description, tags: item.tags }
}

// Advance only the local fields that each completed request covered. A retry can then
// distinguish a reverted edit from a field the user never touched.
export async function saveEdit(
  key: string,
  base: EditBaseline,
  data: Draft,
  files: Media[],
  confirmChange: (message: string) => boolean,
  client: Pick<typeof api, 'ticket' | 'edit' | 'tags' | 'attach'> = api,
) {
  let live = await client.ticket(key)
  const { patch, conflicts } = textChanges(base, data, live)
  if (conflicts.length && !confirmChange('Overwrite the newer ' + conflicts.join(' and ') + ' on ' + key + '?'))
    return false
  if (Object.keys(patch).length) {
    try {
      live = await client.edit(key, patch)
    } catch (error) {
      if (needsExactRetry(error)) {
        // The next read can show either side of this write, even if the user reverts it.
        if (patch.title !== undefined) base.title = live.title
        if (patch.description !== undefined) base.description = live.description
        base.uncertainText = patch
      }
      throw error
    }
  }
  delete base.uncertainText
  base.title = data.title
  base.description = data.description

  const local = tagsFor(data)
  const tags = mergeTags(base.tags, local, live.tags, base.uncertainTags)
  if (tags.join('\n') !== live.tags.join('\n')) {
    const previous = new Set(live.tags)
    try {
      live = await client.tags(key, tags)
    } catch (error) {
      if (needsExactRetry(error)) {
        // Reconcile just the memberships this PUT could have changed.
        const attempted = new Set(tags.map(normalizedTag))
        base.uncertainTags = new Set([...previous, ...attempted].filter((t) => previous.has(t) !== attempted.has(t)))
      }
      throw error
    }
  }
  delete base.uncertainTags
  base.tags = local

  const mediaIds = missingFiles(files, live.media)
  if (mediaIds.length) await client.attach(key, mediaIds)
  return true
}
