import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks'
import {
  LIMITS,
  type EditSubProjectBody,
  type Project,
  type ProjectThread,
  type SubProject,
} from '../src/shared/types.ts'
import { api } from './api.ts'
import { Sheet } from './common.tsx'
import { Icon } from './icons.tsx'
import { areaName, withCreatedPart } from './logic.ts'
import { board, boardSearch, chatProject, go, path, refresh, selectProject } from './state.ts'
import './sub-project.css'

// The list for a new part is the main list minus the main orchestrator.
// Another device can take a chat while this sheet is open.
export function useThreads(item: Project, part?: SubProject, creating = false) {
  const [threads, setThreads] = useState<ProjectThread[] | null>(null)
  const [loadingError, setError] = useState('')
  const [attempt, retry] = useState(0)
  const registered = [item, ...item.subProjects].map((p) => p.orchestrator?.id ?? p.inactiveOrchestrator?.id)
  const taken = (id: string) => registered.includes(id) && (creating || (part ?? item).orchestrator?.id !== id)
  const registrations = JSON.stringify(
    [item, ...item.subProjects].map((p) => [p.orchestrator?.id, p.inactiveOrchestrator?.id]),
  )
  useEffect(() => {
    let active = true
    setError('')
    api.threads(item.id, part?.id).then(
      (result) => {
        if (active) setThreads(result)
      },
      (error) => {
        if (active) setError(error.message)
      },
    )
    return () => {
      active = false
    }
  }, [item.id, part?.id, registrations, attempt])
  return { threads: threads?.filter((t) => !taken(t.id)), loadingError, retry: () => retry(attempt + 1) }
}

function ChatField({ item, value, choose }: { item: Project; value: string; choose: (id: string) => void }) {
  const { threads, loadingError, retry } = useThreads(item, undefined, true)
  const missing = value && !threads?.some((t) => t.id === value)
  return (
    <>
      <label>
        Orchestrator
        <select value={value} onChange={(e) => choose(e.currentTarget.value)}>
          <option value="">New chat</option>
          {missing && (
            <option value={value} disabled>
              Chat unavailable
            </option>
          )}
          {threads?.map((t) => (
            <option value={t.id} key={t.id}>
              {t.title || 'Untitled chat'}
            </option>
          ))}
        </select>
      </label>
      {loadingError && (
        <div class="error" role="alert">
          {loadingError}
          <button type="button" onClick={retry}>
            Retry
          </button>
        </div>
      )}
    </>
  )
}

function FolderPicker({ item, add, close }: { item: Project; add: (folder: string) => void; close: () => void }) {
  const [path, setPath] = useState('')
  const [input, setInput] = useState('')
  const [folders, setFolders] = useState<string[]>()
  const form = useRef<HTMLFormElement>(null)
  useLayoutEffect(() => {
    form.current?.closest('dialog')?.scrollTo(0, 0)
  }, [path])
  const parent = path.split('/').slice(0, -1).join('/')
  const [error, setError] = useState('')
  useEffect(() => {
    let active = true
    setFolders(undefined)
    setError('')
    api.folders(item.id, path).then(
      (list) => {
        if (active) setFolders(list.folders)
      },
      (error) => {
        if (active) setError(error.message)
      },
    )
    return () => {
      active = false
    }
  }, [item.id, path])
  function open(next: string) {
    setPath(next)
    setInput(next)
  }
  return (
    <Sheet title={'Folders in ' + item.label} close={close}>
      <form
        ref={form}
        class="folder-picker"
        onSubmit={(e) => {
          e.preventDefault()
          if (input.trim()) add(input)
        }}
      >
        <div class="line">
          <input
            aria-label="Folder path"
            placeholder="Folder path"
            value={input}
            maxLength={LIMITS.folder}
            autoCapitalize="none"
            spellcheck={false}
            onInput={(e) => setInput(e.currentTarget.value)}
          />
          <button type="submit" class="primary" disabled={!input.trim()}>
            Add
          </button>
        </div>
        {path && (
          <button class="row" type="button" onClick={() => open(parent)}>
            <Icon name="prev" size={16} /> {parent || item.label}
          </button>
        )}
        {error && (
          <p class="error" role="alert">
            {error}
          </p>
        )}
        {folders?.map((folder) => (
          <button class="row" key={folder} type="button" onClick={() => open(folder)}>
            <Icon name="folder" size={17} />
            <span class="grow">{folder.split('/').at(-1)}</span>
            <Icon name="next" size={16} />
          </button>
        ))}
      </form>
    </Sheet>
  )
}

export function PartForm({ item, part }: { item: Project; part?: SubProject }) {
  const [changes, setChanges] = useState<EditSubProjectBody>({})
  const [thread, choose] = useState('')
  const [picker, setPicker] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [clientId] = useState(() => crypto.randomUUID())
  const name = changes.name ?? part?.name ?? ''
  const responsibility = changes.responsibility ?? part?.responsibility ?? ''
  const folders = changes.folders ?? part?.folders ?? []
  const dirty =
    name !== (part?.name ?? '') ||
    responsibility !== (part?.responsibility ?? '') ||
    JSON.stringify(folders) !== JSON.stringify(part?.folders ?? []) ||
    !!thread
  useEffect(() => {
    if (!dirty) return
    function warn(e: BeforeUnloadEvent) {
      e.preventDefault()
    }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [dirty])
  function close() {
    if (!dirty || confirm('Discard changes to this sub-project?')) chatProject.value = null
  }
  async function submit(remove = false) {
    if (busy) return
    if (!remove && !responsibility.trim() && !folders.length) {
      setError('Say what the sub-project is responsible for, or add a folder.')
      return
    }
    if (remove && !confirm('Delete ' + areaName(item, part) + '? Its tickets stay in ' + item.label + '.')) return
    if (
      !part &&
      !confirm(
        thread
          ? 'Create ' + name + ' and send its responsibility to the selected chat?'
          : 'Create ' + name + ' and start a new orchestrator chat with full access?',
      )
    )
      return
    const target = chatProject.value
    setBusy(true)
    setError('')
    try {
      let created
      if (part) {
        if (remove) await api.deletePart(part.id)
        else await api.editPart(part.id, changes)
      } else {
        created = await api.createPart(item.id, {
          clientId,
          name,
          responsibility,
          folders,
          chat: thread ? { threadId: thread } : 'new',
        })
      }
      if (created && chatProject.value === target && board.value) {
        board.value = withCreatedPart(board.value, item.id, created)
        chatProject.value = null
        boardSearch.value = ''
        selectProject(item.id, created.id)
        if (path.value !== '/') return go('/')
        window.scrollTo(0, 0)
      }
      await refresh()
      if (chatProject.value === target) chatProject.value = null
    } catch (error) {
      setError((error as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Sheet
      title={part ? 'Edit ' + areaName(item, part) : 'New sub-project in ' + item.label}
      close={busy ? undefined : close}
    >
      <form
        class="sub-project-form"
        onSubmit={(e) => {
          e.preventDefault()
          void submit()
        }}
      >
        <fieldset disabled={busy}>
          <label>
            Name
            <input
              required
              value={name}
              maxLength={LIMITS.subProjectName}
              onInput={(e) => setChanges({ ...changes, name: e.currentTarget.value })}
            />
          </label>
          <label>
            Responsible for
            <textarea
              rows={3}
              value={responsibility}
              maxLength={LIMITS.responsibility}
              onInput={(e) => setChanges({ ...changes, responsibility: e.currentTarget.value })}
            />
          </label>
          <div class="part-folders">
            {folders.map((path) => (
              <div class="line" key={path}>
                <Icon name="folder" size={17} />
                <span class="grow">{path}</span>
                <button
                  type="button"
                  aria-label={'Remove ' + path}
                  onClick={() => setChanges({ ...changes, folders: folders.filter((f) => f !== path) })}
                >
                  <Icon name="close" size={16} />
                </button>
              </div>
            ))}
            {folders.length < LIMITS.folders && (
              <button type="button" class="action" onClick={() => setPicker(true)}>
                <Icon name="folder" size={17} /> Add folder
              </button>
            )}
          </div>
          {!part && !item.hidden && <ChatField item={item} value={thread} choose={choose} />}
          {error && (
            <div class="error" role="alert">
              {error}
            </div>
          )}
          <div class="line">
            {part && (
              <button class="failed" type="button" onClick={() => void submit(true)}>
                Delete sub-project
              </button>
            )}
            <span class="grow" />
            <button class="primary" type="submit" disabled={!name.trim() || (part ? !dirty : item.hidden)}>
              {busy ? 'Saving…' : part ? 'Save changes' : 'Create'}
            </button>
          </div>
        </fieldset>
      </form>
      {picker && (
        <FolderPicker
          item={item}
          close={() => setPicker(false)}
          add={(path) => {
            if (!folders.includes(path)) setChanges({ ...changes, folders: [...folders, path] })
            setPicker(false)
          }}
        />
      )}
    </Sheet>
  )
}
