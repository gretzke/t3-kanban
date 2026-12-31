import { useRef } from 'preact/hooks'
import type { Draft } from '../src/shared/types.ts'
import { api } from './api.ts'
import { Project, Time } from './common.tsx'
import { discardDraft } from './draft-session.ts'
import { Icon } from './icons.tsx'
import { act, drafts, refresh } from './state.ts'

export function draftName({ title, description, files }: Pick<Draft, 'title' | 'description' | 'files'>) {
  const line = description.split('\n').find((text) => text.trim())
  return title.trim() || line?.trim() || files[0]?.name || 'Untitled'
}

export function DraftList({ current, onOpen }: { current: string | null; onOpen: (id: string) => void }) {
  const list = useRef<HTMLUListElement>(null)
  const items = drafts.value ?? []

  async function remove(draft: Draft) {
    if (!confirm('Delete draft?')) return
    const index = items.indexOf(draft)
    const next = items[index + 1] ?? items[index - 1]
    if (draft.id === current) await discardDraft('/new')
    else if (!(await act(() => api.deleteDraft(draft.id, draft.version, crypto.randomUUID())))) {
      await refresh({ topics: ['drafts'] })
      return
    }
    drafts.value = drafts.peek()?.filter(({ id }) => id !== draft.id) ?? null
    requestAnimationFrame(() => {
      if (document.activeElement !== document.body) return
      const button = next && list.current?.querySelector<HTMLElement>(`[data-draft="${next.id}"] .remove-draft`)
      const target = button || document.querySelector<HTMLElement>('.editor textarea.title')
      target?.focus()
    })
  }

  return (
    <ul ref={list} class="draft-list">
      {items.map((draft) => {
        const name = draftName(draft)
        return (
          <li key={draft.id} data-draft={draft.id}>
            <button class="row" aria-current={draft.id === current ? 'true' : undefined} onClick={() => onOpen(draft.id)}>
              <Project id={draft.projectId} />
              <strong>{name}</strong>
              {draft.parentKey && <span>{draft.parentKey}</span>}
              {draft.files.length > 0 && <Icon name="attach" size={16} />}
              <Time date={draft.updatedAt} />
            </button>
            <button class="remove-draft" aria-label={'Delete draft ' + name} onClick={() => void remove(draft)}>
              <Icon name="trash" size={18} />
            </button>
          </li>
        )
      })}
    </ul>
  )
}
