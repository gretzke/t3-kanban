import { useRef } from 'preact/hooks'
import type { Draft } from '../src/shared/types.ts'
import { Project, Time } from './common.tsx'
import { deleteDraft } from './draft-session.ts'
import { Icon } from './icons.tsx'
import { partOf } from './logic.ts'
import { drafts, projects, refresh } from './state.ts'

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
    if (!(await deleteDraft(draft))) {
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
        const part = partOf(projects.value.find((p) => p.id === draft.projectId), draft.subProjectId)
        return (
          <li key={draft.id} data-draft={draft.id}>
            <button class="row" aria-current={draft.id === current ? 'true' : undefined} onClick={() => onOpen(draft.id)}>
              <span class={draft.projectId ? 'draft-project' : 'draft-project absent'}>
                <Project id={draft.projectId} part={part?.name} />
              </span>
              <strong>{name}</strong>{' '}
              <span class="draft-meta">
                {draft.parentKey && <span class="draft-parent">{draft.parentKey}</span>}
                {draft.files.length > 0 && <Icon name="attach" size={15} />}
                <Time date={draft.updatedAt} />
              </span>
            </button>
            <button class="remove-draft" aria-label={'Delete draft ' + name} onClick={() => void remove(draft)}>
              <Icon name="trash" size={16} />
            </button>
          </li>
        )
      })}
    </ul>
  )
}
