import type { ComponentChildren } from 'preact'
import type { Signal } from '@preact/signals'
import { useState, useLayoutEffect, useRef } from 'preact/hooks'
import { isEmptyDraft } from '../src/shared/drafts.ts'
import {
  LIMITS,
  PRIORITY_LABELS,
  STATUSES,
  STATUS_LABELS,
  type CreateTicketBody,
  type DraftContent,
  type TicketDetail,
  type Status,
} from '../src/shared/types.ts'
import {
  act,
  changeArchive,
  board,
  drafts,
  go,
  moving,
  path,
  problem,
  project,
  subProject,
  boardRoute,
  boardOf,
  projects,
  rememberProject,
  ticketsByKey,
  removeTicket,
} from './state.ts'
import {
  blankContent,
  chooseColumn,
  chooseStart,
  availableProject,
  clearIntent,
  commentDraft,
  editAssignment,
  editBaseline,
  editChoice,
  postIntent,
  saveEdit,
  createRequest,
} from './forms.ts'
import { api, Failure } from './api.ts'
import { discardDraft, session, type DraftSession } from './draft-session.ts'
import { NoticeShown } from './draft-sync.ts'
import { DraftList } from './drafts.tsx'
import { enterAction, ignoreRepeat, isComposing, submitAction } from './answers.ts'
import { moveFocus, touchOnly } from './device.ts'
import { filter, partOf, tagsOf } from './logic.ts'
import { ParentLink, ParentPicker, Subtickets } from './subtickets.tsx'
import { History, References, TicketQuestions } from './references.tsx'
import { Markdown } from './markdown.ts'
import {
  Project,
  projectItems,
  useKeptOrder,
  DeliveryState,
  Loading,
  Time,
  ChatLink,
  PageHeader,
  Dial,
  Sheet,
  StandingLink,
  useMediaQuery,
} from './common.tsx'
import { Gallery, useFiles } from './media.tsx'
import { StartField, StartLabel, TicketStart } from './start.tsx'
import { isStartError } from './schedule.ts'
import { PriorityMark, PriorityPicker } from './priority.tsx'
import { Icon } from './icons.tsx'

function TagEditor({
  id,
  tags,
  setTags,
  text,
  setText,
}: {
  id: string
  tags: string[]
  setTags: (value: string[]) => void
  text: string
  setText: (text: string) => void
}) {
  const existing = tagsOf(filter(board.value!.tickets, id, '')).filter(
    (t) => !tags.includes(t) && t.toLowerCase().includes(text.toLowerCase()),
  )
  function add(name: string) {
    if (name.trim() && !tags.includes(name.trim())) setTags([...tags, name.trim()])
    else setText('')
  }
  return (
    <div class="tag-editor">
      <div class="actions">
        {tags.map((t) => (
          <button type="button" onClick={() => setTags(tags.filter((n) => n !== t))}>
            {t}
            <Icon name="close" size={14} />
          </button>
        ))}
      </div>
      <div class="line">
        <Icon name="tag" size={18} />
        <input
          aria-label="Add tag"
          placeholder="Add tag"
          value={text}
          maxLength={LIMITS.tag}
          onInput={(e) => setText(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (isComposing(e)) return
            if (e.key === 'Enter' || e.key === ',') {
              e.preventDefault()
              add(text)
            }
          }}
        />
        {text && (
          <button type="button" aria-label="Add tag" onClick={() => add(text)}>
            <Icon name="plus" />
          </button>
        )}
      </div>
      <div class="suggestions">
        {existing.map((t) => (
          <button type="button" onClick={() => add(t)}>
            {t}
          </button>
        ))}
      </div>
    </div>
  )
}

/** The form with the list of the drafts, which stays when another draft opens. */
export function NewTicket() {
  const current = session.value
  const layout = useRef<HTMLDivElement>(null)
  const previous = useRef<HTMLFormElement | null>(null)
  // Keep the unmounted form visible but inert during a short fetch. Its
  // document shortcuts are already gone and the controls keep their values.
  useLayoutEffect(() => {
    const page = layout.current!
    if (current) {
      previous.current = page.querySelector('form.editor')
      return
    }
    const preview = page.querySelector('.draft-preview')
    if (!preview || !previous.current) return
    preview.append(previous.current)
    previous.current = null
    const timer = window.setTimeout(() => preview.replaceChildren(), 180)
    return () => clearTimeout(timer)
  }, [current])
  const count = drafts.value?.length ?? 0
  const isWide = useMediaQuery('(min-width: 1080px)')
  const [isListOpen, setListOpen] = useState(false)
  const focusButton = useRef(false)
  const openDraft = new URLSearchParams(path.value.split('?')[1]).get('draft')
  useLayoutEffect(() => {
    if (!current || !focusButton.current) return
    focusButton.current = false
    document.querySelector<HTMLElement>('.drafts-button')?.focus()
  }, [current])
  // Without this the sheet opens again with the next draft.
  useLayoutEffect(() => {
    if (!isListOpen || count) return
    setListOpen(false)
    document.querySelector<HTMLElement>('.editor textarea.title')?.focus()
  }, [count])
  function open(id: string) {
    focusButton.current = isListOpen && id !== openDraft
    setListOpen(false)
    go('/new?draft=' + id)
  }
  const list = count > 0 && <DraftList current={openDraft} onOpen={open} />
  return (
    <div ref={layout} class="new-ticket">
      {current ? (
        <TicketForm key={current.key} session={current}>
          {!isWide && count > 0 && (
            <button type="button" class="drafts-button" aria-label={'Drafts, ' + count} onClick={() => setListOpen(true)}>
              <Icon name="document" size={18} />
              Drafts <span>{count}</span>
            </button>
          )}
        </TicketForm>
      ) : (
        <div>
          <div class="draft-preview" inert />
          <div class="editor page">
            <PageHeader title="New ticket" to={boardRoute.value} />
            <Loading />
          </div>
        </div>
      )}
      {isWide && list && (
        <aside class="drafts" aria-label="Drafts">
          <h2>
            Drafts <span>{count}</span>
          </h2>
          {list}
        </aside>
      )}
      {!isWide && isListOpen && list && (
        <Sheet title="Drafts" close={() => setListOpen(false)}>
          {list}
        </Sheet>
      )}
    </div>
  )
}

function DraftNotice({ text }: { text: Signal<string> }) {
  return (
    <div role="status">
      {text.value && (
        <div class="draft-notice">
          <Icon name="failed" size={18} />
          <span>{text.value}</span>
          <button type="button" aria-label="Dismiss" onClick={() => (text.value = '')}>
            <Icon name="close" size={18} />
          </button>
        </div>
      )}
    </div>
  )
}

/** Edits an existing ticket, or the draft of the session. */
function TicketForm({
  item,
  session,
  cancel,
  children,
}: {
  item?: TicketDetail
  session?: DraftSession
  cancel?: () => void
  children?: ComponentChildren
}) {
  const available = projects.value.filter((p) => !p.hidden)
  const listed = useKeptOrder(available)
  const last = project.value || localStorage.getItem('project')
  const fallback =
    available.find((p) => p.id === last) ??
    [...available].sort((a, b) => (b.lastUsedAt || '').localeCompare(a.lastUsedAt || ''))[0]
  function withProject(content: DraftContent, fileCount: number) {
    if (content.projectId || !isEmptyDraft(content, fileCount)) return content
    const parent = content.parentKey === null ? undefined : ticketsByKey.value.get(content.parentKey)
    const projectId = parent?.projectId ?? fallback?.id ?? ''
    const subProjectId = !content.parentKey && projectId === project.value ? subProject.value?.id : undefined
    return { ...content, projectId, subProjectId }
  }
  const baseline = useRef(item && editBaseline(item))
  const [data, setData] = useState(() =>
    session
      ? withProject(session.sync.content, session.sync.files.length)
      : { ...blankContent(item!.projectId), ...editBaseline(item!) },
  )
  const { parentKey } = data
  const candidate = parentKey ? ticketsByKey.value.get(parentKey) : undefined
  const parent = candidate?.parent ? undefined : candidate
  const unavailable = !!parentKey && !parent
  const [reason, setReason] = useState('')
  useLayoutEffect(() => {
    if (!parentKey || candidate) {
      setReason('')
      return
    }
    let active = true
    void api.ticket(encodeURIComponent(parentKey)).then(
      (result) => {
        if (active && result.archivedAt) setReason('is archived')
      },
      (error) => {
        if (active && error instanceof Failure && error.status === 404) setReason('was deleted')
      },
    )
    return () => {
      active = false
    }
  }, [parentKey, !!candidate])
  const home = parent ? '/t/' + parent.key : boardRoute.value
  const titleField = useRef<HTMLTextAreaElement>(null)
  const form = useRef<HTMLFormElement>(null)
  // A second submit can come before the next render.
  const sending = useRef(false)
  const { files, replace, pending, picker, list } = useFiles(session?.sync.files)
  // The exact request of a creation without an answer.
  const [retry, setRetry] = useState<CreateTicketBody>()
  const clientId = useRef<string>(crypto.randomUUID())
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const projectId = item?.projectId ?? parent?.projectId ?? availableProject(data.projectId, available)
  const selectedProject = projects.value.find((p) => p.id === projectId)
  const parts = selectedProject?.subProjects ?? []
  const [choice, setChoice] = useState<number | null>()
  const assignment = item && editAssignment(selectedProject, item, choice)
  const part = assignment ? assignment.part : partOf(selectedProject, data.subProjectId)
  const [startError, setStartError] = useState('')
  const locked = !!retry
  const canSubmit = (locked || !!(projectId && data.title.trim())) && !pending && !busy

  useLayoutEffect(() => {
    if (!session) return
    session.show = (content, files) => {
      setData(withProject(content, files.length))
      replace(files)
      setStartError('')
    }
    return () => (session.show = undefined)
  }, [])
  useLayoutEffect(() => {
    session?.sync.edit(data, files)
  }, [data, files])

  useLayoutEffect(() => {
    const field = titleField.current!
    function grow() {
      field.style.height = 'auto'
      field.style.height = field.scrollHeight + 'px'
    }
    grow()
    void document.fonts.ready.then(() => {
      if (field.isConnected) grow()
    })
    window.addEventListener('resize', grow)
    return () => window.removeEventListener('resize', grow)
  }, [data.title])

  // On the document and before the fields, because the tag field and a focused link take the key too.
  useLayoutEffect(() => {
    function press(e: KeyboardEvent) {
      if (document.querySelector('dialog[open]')) return
      const action = submitAction(e)
      if (action === 'default') return
      e.preventDefault()
      e.stopPropagation()
      if (action === 'send') form.current?.requestSubmit()
    }
    document.addEventListener('keydown', press, true)
    return () => document.removeEventListener('keydown', press, true)
  }, [])

  function cancelEdit() {
    const base = baseline.current!
    const dirty =
      base.uncertainText ||
      base.uncertainTags ||
      assignment?.subProjectId !== undefined ||
      data.title !== base.title ||
      data.description !== base.description ||
      data.tagInput ||
      data.tags.join('\n') !== base.tags.join('\n') ||
      files.length ||
      pending
    if (!dirty || confirm('Discard edits and uploads?')) cancel?.()
  }

  function showCreateError(error: Error) {
    if (form.current?.isConnected && isStartError(error)) setStartError(error.message)
    else problem.value = error.message
  }

  /** The key can still be down when the form is gone. It must not follow a link that has the focus. */
  function leaveFocus() {
    if (form.current?.isConnected && document.activeElement instanceof HTMLElement) document.activeElement.blur()
  }

  /** Undefined if the form shows a notice instead. */
  async function create(request: CreateTicketBody) {
    const { sync } = session!
    try {
      return await sync.create((draft) => {
        const exact = retry ?? { ...request, draft }
        setRetry(exact)
        return api.create(exact)
      })
    } catch (error) {
      if (!sync.isUncertain) setRetry(undefined)
      if (!(error instanceof NoticeShown)) throw error
      clientId.current = crypto.randomUUID()
      return undefined
    }
  }

  async function submit() {
    if (!canSubmit || sending.current) return
    const badInput = !!form.current?.querySelector<HTMLInputElement>('[type=datetime-local]')?.validity.badInput
    const intent = item
      ? null
      : retry
        ? { request: retry }
        : createRequest({ ...data, subProjectId: part?.id }, projectId, parent?.key, files, badInput, clientId.current)
    if (intent && 'error' in intent) return setStartError(intent.error)
    setStartError('')
    sending.current = true
    setBusy(true)
    const success = await act(async () => {
      if (!intent) {
        const saved = await saveEdit(
          item!.key,
          baseline.current!,
          { ...data, subProjectId: assignment?.subProjectId },
          files,
          (message) => !!form.current && confirm(message),
        )
        if (!saved) return
        leaveFocus()
        cancel?.()
        return
      }
      const result = await create(intent.request)
      if (!result || !form.current?.isConnected) return
      if (projectId) rememberProject(projectId)
      leaveFocus()
      go('/t/' + result.key, true)
    }, undefined, data.startInput ? showCreateError : undefined)
    sending.current = false
    setBusy(false)
    setFailed(!success)
  }
  const partField = !parentKey && !item?.parent && !item?.archivedAt && parts.length > 0 && (
    <label class="ticket-part">
      <Icon name="sub-project" size={17} />
      <select
        aria-label="Sub-project"
        value={part?.id ?? ''}
        onChange={(e) => {
          const id = Number(e.currentTarget.value) || undefined
          if (!item) return setData({ ...data, subProjectId: id })
          const base = baseline.current!
          const uncertain = base.uncertainText?.subProjectId !== undefined
          if (!uncertain && assignment?.subProjectId === undefined) base.subProjectId = item.subProject?.id
          setChoice(editChoice(base, item.subProject?.id, id))
        }}
      >
        <option value="">No sub-project</option>
        {parts.map((p) => (
          <option key={p.id} value={p.id}>
            {p.name}
          </option>
        ))}
      </select>
      <Icon name="down" size={16} />
    </label>
  )
  return (
    <form
      ref={form}
      class="editor page"
      onSubmit={(e) => {
        e.preventDefault()
        void submit()
      }}
    >
      {item ? (
        <header class="page-head">
          <button type="button" disabled={busy} onClick={cancelEdit}>
            Cancel
          </button>
          <h2>{item.key}</h2>
        </header>
      ) : (
        <PageHeader title={parent ? 'New sub-ticket' : 'New ticket'} to={home}>
          {children}
        </PageHeader>
      )}
      <div class="fields">
        {session && <DraftNotice text={session.notice} />}
        <fieldset disabled={busy || locked}>
          {parent && <ParentLink parent={parent} />}
          {unavailable && (
            <p class="parent-error error" role="alert">
              {parentKey} {candidate ? 'is now a sub-ticket' : reason || 'is unavailable'}.
            </p>
          )}
          {!item && (
            <div class="selects">
              <label class={parent ? 'fixed-project' : undefined}>
                {projectId && <Project id={projectId} />}
                {!parent && (
                  <select
                    aria-label="Project"
                    value={projectId}
                    onChange={(e) => {
                      rememberProject(e.currentTarget.value)
                      setData({ ...data, projectId: e.currentTarget.value, subProjectId: undefined, tags: [], tagInput: '' })
                    }}
                  >
                    {!projectId && (
                      <option disabled value="">
                        {available.length ? 'Choose project' : 'No projects'}
                      </option>
                    )}
                    {projectItems(listed, (p) => (
                      <option key={p.id} value={p.id}>{p.label}</option>
                    ))}
                  </select>
                )}
                {!parent && <Icon name="down" size={16} />}
              </label>
              {partField}
              <label>
                <Dial status={data.status} />
                <select
                  aria-label="Column"
                  value={data.status}
                  onChange={(e) => {
                    setStartError('')
                    setData(chooseColumn(data, e.currentTarget.value as Status))
                  }}
                >
                  {STATUSES.map((s) => (
                    <option value={s}>{STATUS_LABELS[s]}</option>
                  ))}
                </select>
                <Icon name="down" size={16} />
              </label>
              <PriorityPicker value={data.priority} onChange={(priority) => setData({ ...data, priority })} />
              <StartField
                value={data.startInput}
                error={startError}
                onError={setStartError}
                onChange={(value) => {
                  setStartError('')
                  setData(chooseStart(data, value))
                }}
              />
            </div>
          )}
          {item && partField}
          <textarea
            ref={titleField}
            rows={1}
            onKeyDown={(e) => {
              if (e.key !== 'Enter' || isComposing(e)) return
              e.preventDefault()
              if (!e.repeat) e.currentTarget.form?.requestSubmit()
            }}
            class="title"
            placeholder="Title"
            aria-label="Title"
            value={data.title}
            required
            maxLength={LIMITS.title}
            onInput={(e) => setData({ ...data, title: e.currentTarget.value.replace(/[\r\n]+/g, ' ') })}
          />
          <textarea
            aria-label="Description"
            placeholder="Description"
            value={data.description}
            maxLength={LIMITS.description}
            rows={5}
            onInput={(e) => setData({ ...data, description: e.currentTarget.value })}
          />
          {picker}
          {list}
          <TagEditor
            id={data.projectId}
            tags={data.tags}
            text={data.tagInput}
            setText={(tagInput) => setData({ ...data, tagInput })}
            setTags={(tags) => setData({ ...data, tags, tagInput: '' })}
          />
        </fieldset>
        <div class="form-actions">
          {!item && (
            <button
              disabled={busy}
              type="button"
              onClick={() => {
                if (confirm('Discard draft?')) void discardDraft(home)
              }}
            >
              Discard
            </button>
          )}
          <button class="primary" type="submit" disabled={!canSubmit}>
            {busy
              ? 'Saving…'
              : unavailable && !locked
                ? 'Create without parent'
                : failed || locked
                  ? 'Retry'
                  : item
                    ? 'Save changes'
                    : parent
                      ? 'Create sub-ticket'
                      : 'Create ticket'}
          </button>
        </div>
      </div>
    </form>
  )
}

function Composer({ id, hidden }: { id: string; hidden: boolean }) {
  const composer = useRef<HTMLDivElement>(null)
  const field = useRef<HTMLTextAreaElement>(null)
  // A second Enter can come before the next render.
  const sending = useRef(false)
  const key = 'comment:' + id
  const [data, setData] = useState(() => commentDraft(localStorage.getItem(key)))
  const { files, clear, picker, list, pending } = useFiles(data.files)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const locked = !!data.retry
  const canSend = !busy && !pending && !!(data.body.trim() || files.length || locked)

  useLayoutEffect(() => {
    if (data.retry) return
    if (data.body || files.length) localStorage.setItem(key, JSON.stringify({ ...data, files }))
    else clearIntent(key, data.clientId)
  }, [key, data, files])

  function reset() {
    clearIntent(key, data.clientId)
    setData(commentDraft(null))
    clear()
    setFailed(false)
  }
  async function send() {
    if (!canSend || sending.current) return
    sending.current = true
    setBusy(true)
    const request = data.retry ?? { body: data.body, clientId: data.clientId, mediaIds: files.map((f) => f.id) }
    const sent = await act(
      () =>
        postIntent(
          key,
          { ...data, files },
          request,
          (body) => api.comment(id, body),
          (retry) => setData({ ...data, retry }),
        ),
      () => {
        // The next comment does not wait for the refresh of the page.
        reset()
        sending.current = false
        setBusy(false)
        // On a phone the keyboard closes.
        if (touchOnly()) field.current?.blur()
        else moveFocus(field.current, composer.current)
      },
    )
    if (!sent) {
      sending.current = false
      setFailed(true)
      setBusy(false)
      return
    }
    requestAnimationFrame(() => {
      const conversation = composer.current?.closest<HTMLElement>('.conversation')
      if (!conversation) return
      if (conversation.clientHeight) conversation.scrollTop = conversation.scrollHeight
      else conversation.querySelector('.comment:last-of-type')?.scrollIntoView({ block: 'end' })
    })
  }
  return (
    <div ref={composer} class="composer">
      <fieldset disabled={busy || hidden || locked}>{list}</fieldset>
      <div class="line">
        <fieldset class="line" disabled={hidden}>
          <fieldset disabled={busy || locked}>{picker}</fieldset>
          <textarea
            ref={field}
            rows={1}
            placeholder="Comment"
            aria-label="Comment"
            maxLength={LIMITS.comment}
            value={data.body}
            onInput={(e) => setData({ ...data, body: e.currentTarget.value })}
            onKeyDown={(e) => {
              const action = enterAction(e, touchOnly() && !e.metaKey && !e.ctrlKey)
              if (action === 'default') return
              e.preventDefault()
              if (action === 'send') void send()
            }}
            readOnly={busy || locked}
          />
        </fieldset>
        {locked && !busy && (
          <button
            disabled={hidden}
            onClick={() => {
              if (confirm('Discard comment?')) reset()
            }}
          >
            Discard
          </button>
        )}
        <button
          class="primary"
          aria-label="Send comment"
          disabled={hidden || (!canSend && !busy)}
          aria-disabled={busy || undefined}
          onKeyDown={ignoreRepeat}
          onClick={() => void send()}
        >
          {!busy && (failed || locked) ? 'Retry' : <Icon name="send" />}
        </button>
      </div>
    </div>
  )
}

export function Ticket({ item: t }: { item: TicketDetail }) {
  const [editing, setEditing] = useState(false)
  const [menu, setMenu] = useState(false)
  const [choosing, setChoosing] = useState(false)
  const fresh =
    !t.description &&
    !t.media.length &&
    !t.comments.length &&
    !t.docs.length &&
    !t.commits.length &&
    !t.questions.length &&
    !t.subtickets.length
  function jumpToComments() {
    const heading = document.getElementById('comments')
    if (!t.comments.length) document.querySelector<HTMLTextAreaElement>('.composer textarea')?.focus()
    else {
      // On iOS a tap can leave focus in the composer, which removes the page's scroll padding.
      const active = document.activeElement
      if (active instanceof HTMLElement && active.closest('.composer')) active.blur()
      heading?.scrollIntoView()
    }
  }
  function jump(id: string, title: string, icon: string) {
    return (
      <button
        onClick={() => {
          setMenu(false)
          requestAnimationFrame(() => {
            const section = document.getElementById(id)
            if (section instanceof HTMLDetailsElement) section.open = true
            section?.scrollIntoView()
          })
        }}
      >
        <Icon name={icon} />
        <span>{title}</span>
      </button>
    )
  }
  const actions = (
    <>
      <button
        aria-label="Edit ticket"
        onClick={() => {
          setMenu(false)
          setEditing(true)
          window.scrollTo(0, 0)
        }}
      >
        <Icon name="edit" />
        <span>Edit ticket</span>
      </button>
      {!t.archivedAt && !t.progress && (
        <button
          aria-label="Choose parent"
          title="Choose parent"
          onClick={() => {
            setMenu(false)
            setChoosing(true)
          }}
        >
          <Icon name="parts" />
          <span>Choose parent</span>
        </button>
      )}
      {!t.archivedAt && t.parent && (
        <button
          aria-label="Remove parent"
          title="Remove parent"
          onClick={() => {
            setMenu(false)
            void act(() => api.edit(t.key, { parentKey: null }))
          }}
        >
          <Icon name="detach" />
          <span>Remove parent</span>
        </button>
      )}
      {!t.archivedAt && !t.parent && (
        <button
          aria-label="Archive ticket"
          onClick={() => {
            setMenu(false)
            void changeArchive(t.key, 'archive')
          }}
        >
          <Icon name="archive" />
          <span>Archive ticket</span>
        </button>
      )}
      <button
        aria-label="Delete ticket"
        onClick={() => {
          setMenu(false)
          removeTicket(t)
        }}
      >
        <Icon name="trash" />
        <span>Delete ticket</span>
      </button>
    </>
  )
  return (
    <>
      {choosing && <ParentPicker item={t} close={() => setChoosing(false)} />}
      {editing && <TicketForm item={t} cancel={() => setEditing(false)} />}
      <article hidden={editing} class={'page ticket' + (fresh ? ' fresh' : '')}>
        <PageHeader title={t.key} to={t.parent ? '/t/' + t.parent.key : t.archivedAt ? '/archive' : boardOf(t)}>
          <ChatLink item={t} />
          <button class="ticket-menu" aria-label="Jump to comments" onClick={jumpToComments}>
            <Icon name="comment" size={19} />
          </button>
          <div class="ticket-actions">{actions}</div>
          <button aria-label="Ticket actions" class="ticket-menu" onClick={() => setMenu(true)}>
            <Icon name="more" />
          </button>
          {menu && (
            <Sheet title={t.key} close={() => setMenu(false)}>
              <div class="action-menu">
                {!!t.docs.length && jump('docs', 'Docs', 'document')}
                {!!t.commits.length && jump('commits', 'Commits', 'list')}
                {t.questions.some((q) => q.answer) && jump('answers', 'Answers', 'reply')}
                {actions}
              </div>
            </Sheet>
          )}
        </PageHeader>
        <div class="content">
          <section>
            <div class="ticket-head">
              <div class="ticket-project">
                <Project id={t.projectId} part={t.subProject?.name} />
                <ChatLink compact item={t} />
              </div>
              {t.archivedAt ? (
                <>
                  <span class="archived">
                    <Icon name="archive" size={16} />
                    Archived
                    <span class="archived-priority">
                      <PriorityMark value={t.priority} decorative />
                      {PRIORITY_LABELS[t.priority]} priority
                    </span>
                  </span>
                  {!t.parent && (
                    <button class="action restore" onClick={() => void changeArchive(t.key, 'restore')}>
                      Restore
                    </button>
                  )}
                </>
              ) : (
                <>
                  <button class="status" onClick={() => (moving.value = { key: t.key })}>
                    <Dial status={t.status} />
                    {STATUS_LABELS[t.status]}
                    <Icon name="down" size={16} />
                  </button>
                  <PriorityPicker
                    value={t.priority}
                    onChange={async (priority) => {
                      await act(() => api.edit(t.key, { priority }))
                    }}
                  />
                </>
              )}
            </div>
            {t.standing && <StandingLink task={t.standing} />}
            {t.parent && <ParentLink parent={t.parent} />}
            <h1>{t.title}</h1>
            <div class="details">
              {t.lateSince && <StartLabel item={t} />}
              <TicketStart item={t} />
              {t.tags.map((tag) => (
                <span class="tag">{tag}</span>
              ))}
            </div>
            <TicketQuestions item={t} />
            <DeliveryState item={t.delivery} projectId={t.projectId} subProjectId={t.subProject?.id} />
            <Markdown text={t.description} />
            <div class={fresh ? 'fresh-actions' : undefined}>
              {fresh && !t.archivedAt && (
                <button
                  class="add-description"
                  onClick={() => {
                    setEditing(true)
                    requestAnimationFrame(() =>
                      document.querySelector<HTMLTextAreaElement>('.editor [aria-label="Description"]')?.focus(),
                    )
                  }}
                >
                  <Icon name="plus" size={17} />
                  Add description
                </button>
              )}
              {!t.parent && <Subtickets item={t} />}
            </div>
            <Gallery files={t.media} />
            <References item={t} />
            {fresh && (
              <div class="origin">
                <span class="author">
                  <Icon name={t.createdBy === 'human' ? 'person' : 'agent'} size={17} />
                </span>
                {t.createdBy === 'human' ? 'You created this ticket' : 'Agent created this ticket'}
                <Time date={t.createdAt} />
              </div>
            )}
          </section>
          <div class="discussion">
            <section class="conversation">
              <h2 id="comments">Comments{!!t.comments.length && <span>{t.comments.length}</span>}</h2>
              {t.comments.map((c) => (
                <section class={'comment ' + c.author} key={c.id}>
                  <div class="line">
                    <span class="author">
                      <Icon name={c.author === 'human' ? 'person' : 'agent'} size={16} />
                    </span>
                    <strong>{c.author === 'human' ? 'You' : 'Agent'}</strong>
                    <Time date={c.createdAt} />
                  </div>
                  <Markdown text={c.body} />
                  <Gallery files={c.media} />
                  <DeliveryState item={c.delivery} projectId={t.projectId} subProjectId={t.subProject?.id} />
                </section>
              ))}
              <Composer id={t.key} hidden={editing} />
            </section>
            <History item={t} />
          </div>
        </div>
      </article>
    </>
  )
}
