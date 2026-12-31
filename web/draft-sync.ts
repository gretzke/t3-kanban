import { isEmptyDraft } from '../src/shared/drafts.ts'
import {
  PRIORITIES,
  STATUSES,
  type CreateTicketBody,
  type Draft,
  type DraftContent,
  type Media,
  type SaveDraftBody,
} from '../src/shared/types.ts'
import { Failure } from './api.ts'
import { needsExactRetry } from './forms.ts'
import { startInput } from './schedule.ts'

const ENTRY = 'unsaved-draft:'
const TYPING_MS = 800
const LONGEST_MS = 5000
const RETRY_MS = [2000, 5000, 15_000, 30_000]
/** The page before a reload can hold its locks for a moment. */
const LOCK_WAIT_MS = 300

export interface DraftEffects {
  api: {
    draft(id: string): Promise<Draft>
    saveDraft(id: string, body: SaveDraftBody): Promise<Draft>
    deleteDraft(id: string, version: number, writer: string): Promise<void>
  }
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem' | 'key' | 'length'>
  /** Gives the function that frees the lock, or null if another form holds it. Not every browser has locks. */
  lock?: ((name: string, waitMs: number) => Promise<(() => void) | null>) | undefined
  /** Gives the function that cancels the call. */
  later(run: () => void, ms: number): () => void
  now(): number
  id(): string
}

/** The open form. A closed form gets no calls. */
export interface DraftView {
  /** Replaces the content and the files of the form. */
  show(content: DraftContent, files: Media[]): void
  /** The draft of the address, or null for an empty form. */
  moved(id: string | null): void
  notice(text: string): void
  problem(text: string): void
}

/** What waits in the storage for the server. */
interface UnsavedDraft {
  id: string
  version: number
  /** A first save went out, so the server can have the draft. */
  sent: boolean
  content: DraftContent
  files: Media[]
  at: number
  /** From an earlier version of the app that did not know whether its ticket was made. Its id is the client id. */
  isRetry?: true
}

/** The form shows why, so nobody has to show this error again. */
export class NoticeShown extends Error {}

const isDraftConflict = (error: unknown): error is Failure => error instanceof Failure && error.code === 'draft_conflict'
const isLost = (error: unknown) => !(error instanceof Failure) || error.status >= 500
const ignore = () => {}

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

function keyOf(content: DraftContent, files: Media[]) {
  const { title, description, projectId, parentKey, status, priority, tags, tagInput } = content
  const ids = files.map((file) => file.id)
  return JSON.stringify([title, description, projectId, parentKey, status, priority, content.startInput, tags, tagInput, ids])
}

/** The drafts of one page. */
export function createDraftSync(effects: DraftEffects) {
  /** Also forms that are closed and still save. */
  const live = new Set<DraftSync>()
  const problems = new Set<string>()
  let recovering: Promise<void> | undefined

  function entries() {
    const { storage } = effects
    const names = Array.from({ length: storage.length }, (_, index) => storage.key(index) ?? '')
    return names
      .filter((name) => name.startsWith(ENTRY))
      .map((name) => ({ formId: name.slice(ENTRY.length), entry: readEntry(storage.getItem(name)) }))
      .filter((left): left is { formId: string; entry: UnsavedDraft } => left.entry !== null)
      .sort((a, b) => b.entry.at - a.entry.at)
  }

  /** Null if a form uses the entry, or if it is gone. */
  async function take(formId: string, waitMs: number): Promise<DraftSync | null> {
    const isUsed = () => [...live].some((sync) => sync.formId === formId)
    if (isUsed()) return null
    const free = effects.lock ? await effects.lock(ENTRY + formId, waitMs) : ignore
    if (!free) return null
    const entry = isUsed() ? null : readEntry(effects.storage.getItem(ENTRY + formId))
    if (entry) return new DraftSync(effects, live, formId, entry, free)
    free()
    return null
  }

  return {
    /** An empty form. */
    start(content: DraftContent, view: DraftView): DraftSync {
      return new DraftSync(effects, live, effects.id(), { id: effects.id(), version: 0, content, files: [] }).open(view)
    },

    /** Fails if the server cannot give the draft. */
    async open(id: string, view: DraftView): Promise<DraftSync> {
      for (const sync of live) {
        if (sync.id !== id || !sync.isClosed) continue
        if (!sync.isEnding) return sync.open(view)
        await sync.ended
      }
      for (const { formId, entry } of entries()) {
        const left = entry.id === id ? await take(formId, LOCK_WAIT_MS) : null
        if (left) return left.open(view)
      }
      return new DraftSync(effects, live, effects.id(), await effects.api.draft(id)).open(view)
    },

    /** Saves what closed forms and closed pages left. */
    recover(problem: (text: string) => void): Promise<void> {
      recovering ??= (async () => {
        for (const { formId } of entries().reverse()) {
          const left = await take(formId, 0)
          try {
            await left?.flush()
          } catch (error) {
            if (error instanceof NoticeShown) continue
            if (isLost(error)) return
            const { message } = error as Error
            if (!problems.has(formId + message)) problem(message)
            problems.add(formId + message)
          }
        }
      })().finally(() => (recovering = undefined))
      return recovering
    },

    /** Earlier versions kept one draft for each parent in the storage. */
    async importOld(): Promise<void> {
      const free = effects.lock ? await effects.lock('import-old-drafts', LOCK_WAIT_MS) : ignore
      if (!free) return
      const { storage } = effects
      const names = Array.from({ length: storage.length }, (_, index) => storage.key(index) ?? '')
      try {
        for (const name of names.filter((name) => name === 'draft' || name.startsWith('draft:'))) {
          const entry = oldDraft(storage.getItem(name), name.slice('draft:'.length) || null, effects)
          if (entry) storage.setItem(ENTRY + effects.id(), JSON.stringify(entry))
          storage.removeItem(name)
        }
      } catch {
        /* A full storage keeps the old entry for the next start. */
      } finally {
        free()
      }
    },
  }
}

function readEntry(text: string | null): UnsavedDraft | null {
  try {
    const entry = JSON.parse(text ?? 'null')
    return entry?.content && Array.isArray(entry.files) && typeof entry.id === 'string' ? entry : null
  } catch {
    return null
  }
}

function oldDraft(text: string | null, parentKey: string | null, { id, now }: DraftEffects): UnsavedDraft | null {
  try {
    const saved = JSON.parse(text ?? 'null')
    const retry: CreateTicketBody | undefined = saved?.retry
    const source = retry ?? saved
    if (typeof source?.title !== 'string') return null
    const string = (value: unknown) => (typeof value === 'string' ? value : '')
    const content: DraftContent = {
      title: source.title,
      description: string(source.description),
      projectId: string(source.projectId),
      parentKey: retry ? (retry.parentKey ?? null) : parentKey,
      status: STATUSES.includes(source.status) ? source.status : 'todo',
      priority: PRIORITIES.includes(source.priority) ? source.priority : 'medium',
      startInput: retry ? startInput(retry.startAt ?? null) : saved.status === 'backlog' ? string(saved.startInput) : '',
      tags: Array.isArray(source.tags) ? source.tags : [],
      tagInput: retry ? '' : string(saved.tagInput),
    }
    const all: Media[] = Array.isArray(saved.files) ? saved.files : []
    const files = retry ? all.filter((file) => retry.mediaIds?.includes(file.id)) : all
    if (isEmptyDraft(content, files.length)) return null
    const entry = { version: 0, sent: false, content, files, at: now() }
    return retry ? { ...entry, id: retry.clientId, isRetry: true } : { ...entry, id: id() }
  } catch {
    return null
  }
}

type Origin = Pick<Draft, 'id' | 'version' | 'files'> & (UnsavedDraft | DraftContent | { content: DraftContent })

/** Keeps the draft of one form on the server. */
export class DraftSync {
  /** Stays the same if another page saves the unsaved change later. */
  readonly formId: string
  id: string
  version: number
  content: DraftContent
  files: Media[]
  /** Resolves when nothing of the closed form runs any more. */
  readonly ended: Promise<void>
  readonly #effects: DraftEffects
  readonly #live: Set<DraftSync>
  #view: DraftView | undefined
  #sent: boolean
  #isRetry: boolean
  /** The content that the server confirmed. Null during and after a request without an answer. */
  #saved: string | null
  /** An answer of a delete can get lost, and its id must not get another text. */
  #isDeleting = false
  #isDiscarded = false
  /** From the click until the answer. */
  #isSubmitted = false
  #isCreating = false
  #isUncertain = false
  #entry: string | null = null
  #lock: Promise<(() => void) | null> | undefined
  #cancelTimer = ignore
  #isWaiting = false
  #failures = 0
  #unsavedSince: number | null = null
  #problem = ''
  #notices: string[] = []
  #running: Promise<void> | undefined
  #news: Draft[] | undefined
  #address: string | null
  #end = ignore

  constructor(effects: DraftEffects, live: Set<DraftSync>, formId: string, origin: Origin, free?: () => void) {
    this.#effects = effects
    this.#live = live
    this.formId = formId
    this.id = origin.id
    this.version = origin.version
    this.files = origin.files
    this.content = 'content' in origin ? origin.content : contentOf(origin)
    const isLeft = 'sent' in origin
    this.#sent = isLeft && origin.sent
    this.#isRetry = isLeft && !!origin.isRetry
    this.#saved = isLeft ? null : keyOf(this.content, this.files)
    this.#address = this.version > 0 || isLeft ? this.id : null
    if (free) this.#lock = Promise.resolve(free)
    if (isLeft) this.#entry = effects.storage.getItem(ENTRY + formId)
    this.ended = new Promise((resolve) => (this.#end = resolve))
    live.add(this)
  }

  get isClosed() {
    return !this.#view
  }

  /** The draft goes away or becomes a ticket. */
  get isEnding() {
    return this.#isDiscarded || this.#isCreating
  }

  open(view: DraftView): this {
    this.#view = view
    if (this.#need() !== 'nothing') this.#sendSoon(0)
    return this
  }

  edit(content: DraftContent, files: Media[]): void {
    if (this.isClosed) return
    const isSame = keyOf(content, files) === keyOf(this.content, this.files)
    this.content = content
    this.files = files
    if (isSame) return
    const isUnsaved = this.#need() !== 'nothing'
    if (isUnsaved) this.#lock ??= this.#effects.lock?.(ENTRY + this.formId, 0)
    this.#store()
    if (!isUnsaved) {
      this.#stopTimer()
      this.#unsavedSince = null
    } else if (!this.#isWaiting) {
      const now = this.#effects.now()
      this.#unsavedSince ??= now
      this.#sendSoon(Math.min(TYPING_MS, this.#unsavedSince + LONGEST_MS - now))
    }
    this.#move()
  }

  /** Resolves when the server has everything. Rejects also after a notice, so that the user sees it first. */
  flush(): Promise<void> {
    if (this.#isCreating) return Promise.resolve()
    this.#stopTimer()
    this.#running ??= this.#run()
    return this.#running
  }

  /** The live channel is back. */
  online(): void {
    if (!this.isClosed && this.#need() !== 'nothing') this.flush().catch(ignore)
  }

  /** All drafts of the server, after a change on any device. */
  remote(list: Draft[]): void {
    this.#news = list
    this.#hearLater()
  }

  /** Saves once more. What fails waits in the storage. */
  close(): void {
    if (this.isClosed) return
    this.#view = undefined
    this.flush().catch(ignore)
    if (this.#isUncertain) this.#finish()
  }

  /** Deletes the draft. Rejects if another device changed it. */
  discard(): Promise<void> {
    this.#view = undefined
    this.#isDiscarded = true
    this.#isCreating = false
    this.content = blankContent(this.content.projectId, this.content.parentKey)
    this.files = []
    this.#store()
    return this.flush()
  }

  /** Makes the ticket from the saved draft. After an uncertain answer only the same request can follow. */
  async create<T>(send: (draft: { id: string; version: number }) => Promise<T>): Promise<T> {
    const isAgain = this.#isUncertain
    this.#isSubmitted = true
    try {
      if (!isAgain) await this.flush()
    } catch (error) {
      this.#isSubmitted = false
      throw error
    }
    this.#isCreating = true
    this.#isUncertain = false
    try {
      const result = await send({ id: this.id, version: this.version })
      this.#view = undefined
      return result
    } catch (error) {
      // Discard ended the wait for the answer.
      if (this.#isDiscarded) throw error
      this.#isUncertain = needsExactRetry(error, isAgain)
      if (this.#isUncertain) throw error
      this.#isCreating = false
      this.#isSubmitted = false
      if (!isDraftConflict(error)) throw error
      this.#notices = []
      this.#separate(error.reason)
      const message = this.#notices.join(' ')
      this.flush().catch(ignore)
      throw new NoticeShown(message)
    } finally {
      if (this.isClosed && !this.#running) this.#finish()
      else this.#hearLater()
    }
  }

  #need(): 'nothing' | 'save' | 'delete' {
    if (this.#isDeleting) return 'delete'
    if (this.#isEmpty()) return this.version > 0 || this.#sent ? 'delete' : 'nothing'
    return keyOf(this.content, this.files) === this.#saved ? 'nothing' : 'save'
  }

  #isEmpty() {
    return isEmptyDraft(this.content, this.files.length)
  }

  #isIdle() {
    return !this.isClosed && !this.#isSubmitted && !this.#running && this.#need() === 'nothing'
  }

  /** The entry goes only when the server has the content. */
  #store(): void {
    const { storage, now } = this.#effects
    const name = ENTRY + this.formId
    try {
      if (this.#need() === 'nothing') {
        // Another page can have written since then.
        if (this.#entry !== null && storage.getItem(name) === this.#entry) storage.removeItem(name)
        this.#entry = null
        return
      }
      const entry: UnsavedDraft = {
        id: this.id,
        version: this.version,
        sent: this.#sent,
        content: this.content,
        files: this.files,
        at: now(),
        ...(this.#isRetry ? { isRetry: true } : {}),
      }
      const text = JSON.stringify(entry)
      storage.setItem(name, text)
      this.#entry = text
    } catch {
      /* A full or blocked storage must not stop the form. */
    }
  }

  #sendSoon(ms: number): void {
    this.#stopTimer()
    this.#cancelTimer = this.#effects.later(() => void this.flush().catch(ignore), Math.max(0, ms))
  }

  #stopTimer(): void {
    this.#cancelTimer()
    this.#cancelTimer = ignore
    this.#isWaiting = false
  }

  async #run(): Promise<void> {
    this.#notices = []
    try {
      await this.#sendAll()
      this.#failures = 0
      this.#problem = ''
      if (this.#notices.length) throw new NoticeShown(this.#notices.join(' '))
    } catch (error) {
      if (!(error instanceof NoticeShown)) this.#fail(error as Error)
      throw error
    } finally {
      this.#running = undefined
      if (this.isClosed) this.#finish()
      else this.#hearLater()
    }
  }

  async #sendAll(): Promise<void> {
    for (let need = this.#need(); need !== 'nothing'; need = this.#need()) {
      this.#stopTimer()
      this.#unsavedSince = null
      try {
        await (need === 'delete' ? this.#delete() : this.#save())
      } catch (error) {
        if (!isDraftConflict(error)) throw error
        await this.#conflict(error)
      }
    }
  }

  #fail(error: Error): void {
    if (isLost(error)) {
      const wait = RETRY_MS[Math.min(this.#failures++, RETRY_MS.length - 1)]!
      this.#sendSoon(wait)
      this.#isWaiting = true
    } else if (error.message !== this.#problem) {
      this.#problem = error.message
      this.#view?.problem(error.message)
    }
  }

  async #save(): Promise<void> {
    const { content, files } = this
    this.#sent = true
    this.#saved = null
    this.#store()
    const draft = await this.#effects.api.saveDraft(this.id, {
      ...content,
      baseVersion: this.version,
      writer: this.formId,
      mediaIds: files.map((file) => file.id),
    })
    const held = new Set(draft.files.map((file) => file.id))
    const missing = files.filter((file) => !held.has(file.id))
    this.version = draft.version
    this.#isRetry = false
    this.#saved = keyOf(
      content,
      files.filter((file) => held.has(file.id)),
    )
    // Discard and a removal by the user can come before the answer.
    const removed = missing.filter((file) => this.files.some(({ id }) => id === file.id))
    if (removed.length) {
      this.files = this.files.filter((file) => !removed.some(({ id }) => id === file.id))
      this.#view?.show(this.content, this.files)
      for (const { name } of removed) this.#tell(name + ' is no longer available.')
    }
    this.#store()
  }

  async #delete(): Promise<void> {
    this.#isDeleting = true
    await this.#effects.api.deleteDraft(this.id, this.version, this.formId)
    this.#renew()
    this.#store()
    this.#move()
  }

  /** The server has another text, or the draft is gone. */
  async #conflict(error: Failure): Promise<void> {
    this.#isDeleting = false
    if (this.#isRetry) {
      // The ticket exists, so its text is not lost.
      return this.#reset(error.reason)
    }
    if (!this.#isEmpty()) return this.#separate(error.reason)
    if (this.isClosed) {
      this.#renew()
      this.#store()
      this.#tell(error.reason)
      return
    }
    const { id } = this
    let other: Draft | string
    try {
      other = await this.#effects.api.draft(id)
    } catch (gone) {
      if (!isDraftConflict(gone)) throw gone
      other = gone.reason
    }
    if (!this.#isEmpty()) return this.#separate(typeof other === 'string' ? other : error.reason)
    if (typeof other === 'string') this.#reset(other)
    else {
      this.#take(other)
      this.#tell(error.reason)
    }
  }

  #separate(reason: string): void {
    this.#renew()
    this.#store()
    this.#move()
    this.#tell(reason + '. Your text is now a separate draft.')
  }

  /** The next save makes another draft. */
  #renew(): void {
    this.id = this.#effects.id()
    this.version = 0
    this.#sent = false
    this.#saved = null
    this.#isDeleting = false
    this.#isRetry = false
  }

  #reset(notice: string): void {
    this.content = blankContent()
    this.files = []
    this.#renew()
    this.#store()
    this.#view?.show(this.content, this.files)
    this.#move()
    this.#tell(notice)
  }

  #take(draft: Draft): void {
    this.version = draft.version
    this.content = contentOf(draft)
    this.files = draft.files
    this.#saved = keyOf(this.content, this.files)
    this.#store()
    this.#view?.show(this.content, this.files)
  }

  /** News waits while the form has changes. */
  #hearLater(): void {
    const list = this.#news
    if (!list || !this.#isIdle()) return
    this.#news = undefined
    void this.#hear(list)
  }

  async #hear(list: Draft[]): Promise<void> {
    const { id, version } = this
    if (version === 0) return
    const isNews = (draft: Draft) =>
      draft.version > this.version ||
      (draft.version === this.version && keyOf(this.content, draft.files) !== keyOf(this.content, this.files))
    const listed = list.find((draft) => draft.id === id)
    if (listed) {
      if (isNews(listed)) this.#take(listed)
      return
    }
    // The list can be older than the last save.
    let message = ''
    const draft = await this.#effects.api.draft(id).catch((error) => {
      if (isDraftConflict(error)) message = error.reason
      return null
    })
    if (this.id !== id || !this.#isIdle()) return
    this.#notices = []
    if (message) this.#reset(message)
    else if (draft && isNews(draft)) this.#take(draft)
  }

  #tell(text: string): void {
    this.#notices.push(text)
    this.#view?.notice(this.#notices.join(' '))
  }

  #move(): void {
    const address = this.#isEmpty() && this.version === 0 && !this.#sent ? null : this.id
    if (address === this.#address) return
    this.#address = address
    this.#view?.moved(address)
  }

  #finish(): void {
    this.#stopTimer()
    this.#live.delete(this)
    void this.#lock?.then((free) => free?.())
    this.#lock = undefined
    this.#end()
  }
}

function contentOf(draft: DraftContent): DraftContent {
  const { title, description, projectId, parentKey, status, priority, tags, tagInput } = draft
  return { title, description, projectId, parentKey, status, priority, startInput: draft.startInput, tags, tagInput }
}
