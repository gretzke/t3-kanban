import type {
  CreateTicketBody,
  CreateSubProjectBody,
  CreateCommentBody,
  DraftContent,
  Media,
  Project,
  EditTicketBody,
  Status,
  TicketDetail,
} from '../src/shared/types.ts'
import { incompleteStart, startChange } from './schedule.ts'
import { partOf } from './logic.ts'
import { api, Failure } from './api.ts'
import { normalizedTag } from '../src/shared/tags.ts'

export function blankContent(projectId = '', parentKey: string | null = null): DraftContent {
  return {
    title: '',
    description: '',
    projectId,
    parentKey,
    status: 'todo',
    priority: 'medium',
    startInput: '',
    tags: [],
    tagInput: '',
  }
}

export function chooseColumn(data: DraftContent, status: Status): DraftContent {
  return { ...data, status, startInput: status === 'backlog' ? data.startInput : '' }
}

export function chooseStart(data: DraftContent, startInput: string): DraftContent {
  return { ...data, startInput, status: startInput ? 'backlog' : data.status }
}

export function createRequest(
  data: DraftContent,
  projectId: string,
  parentKey: string | undefined,
  files: Media[],
  badInput: boolean,
  clientId: string,
  now = Date.now(),
): { request: CreateTicketBody } | { error: string } {
  if (badInput) return { error: incompleteStart }
  const change = startChange(data.startInput, '', now)
  if (change.error) return { error: change.error }
  const { title, description, status, priority } = data
  return {
    request: {
      clientId,
      title,
      description,
      projectId,
      parentKey,
      ...(!parentKey && data.projectId === projectId && data.subProjectId ? { subProjectId: data.subProjectId } : {}),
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

// A refused retry can refer to a sub-project that was created and then deleted.
// Only an exact retry can reuse the previous request's clientId.
export function partRequest(fields: Omit<CreateSubProjectBody, 'clientId'>, retry?: CreateSubProjectBody) {
  return retry ?? { ...fields, clientId: crypto.randomUUID() }
}

// Store the exact request before sending. A reload can interrupt the response just like a lost connection.
export async function postIntent<T extends CreateCommentBody, R>(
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

export function tagsFor(data: Pick<DraftContent, 'tags' | 'tagInput'>) {
  return [...new Set([...data.tags, data.tagInput.trim()].filter(Boolean))]
}

type Fields = Pick<TicketDetail, 'title' | 'description' | 'tags'>
interface EditBaseline extends Fields {
  subProjectId?: number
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

export function editBaseline(item: Fields & Partial<Pick<TicketDetail, 'subProject'>>): EditBaseline {
  return {
    title: item.title,
    description: item.description,
    tags: item.tags,
    ...(item.subProject && { subProjectId: item.subProject.id }),
  }
}

// The ticket can still show the old assignment if saving tags or files failed after a move.
export function editChoice(base: EditBaseline, shown: number | undefined, id: number | undefined) {
  if (base.uncertainText?.subProjectId === undefined && id === shown && id === base.subProjectId) return undefined
  return id ?? null
}

// Undefined follows the live ticket. Null is an explicit choice of the main project.
// A missing choice may only be outside the current board snapshot.
export function editAssignment(project: Project | undefined, item: TicketDetail, choice?: number | null) {
  const part = partOf(project, choice ?? undefined)
  if (item.parent || item.archivedAt || (choice !== null && !part)) {
    return { part: partOf(project, item.subProject?.id), subProjectId: undefined }
  }
  return { part, subProjectId: choice }
}

// Advance only the local fields that each completed request covered. A retry can then
// distinguish a reverted edit from a field the user never touched.
export async function saveEdit(
  key: string,
  base: EditBaseline,
  data: Fields & Pick<DraftContent, 'tagInput'> & Pick<EditTicketBody, 'subProjectId'>,
  files: Media[],
  confirmChange: (message: string) => boolean,
  client: Pick<typeof api, 'ticket' | 'edit' | 'tags' | 'attach'> = api,
) {
  let live = await client.ticket(key)
  const { patch, conflicts } = textChanges(base, data, live)
  const part = data.subProjectId
  const current = live.subProject?.id ?? null
  const attempted = base.uncertainText?.subProjectId
  if (!live.parent && !live.archivedAt && part !== undefined && part !== current) {
    patch.subProjectId = part
    if (live.subProject?.id !== base.subProjectId && current !== attempted) conflicts.push('sub-project')
  }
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
        if (patch.subProjectId !== undefined) base.subProjectId = live.subProject?.id
        base.uncertainText = patch
      }
      throw error
    }
  }
  delete base.uncertainText
  if (part !== undefined) base.subProjectId = part ?? undefined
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
