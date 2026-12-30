import { useState } from 'preact/hooks'
import { PRIORITIES, PRIORITY_LABELS, type Priority } from '../src/shared/types.ts'
import { Sheet } from './common.tsx'
import { Icon } from './icons.tsx'

export function PriorityMark({ value, decorative = false }: { value: Priority; decorative?: boolean }) {
  if (value === 'medium') return null
  const label = decorative ? undefined : PRIORITY_LABELS[value] + ' priority'
  return (
    <span class="priority-mark" data-priority={value} role={label ? 'img' : undefined} aria-label={label} title={label}>
      <Icon name={'priority-' + value} size={16} />
    </span>
  )
}

export function PriorityPicker({
  value,
  onChange,
}: {
  value: Priority
  onChange: (priority: Priority) => void | Promise<void>
}) {
  const [open, setOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  async function choose(next: Priority) {
    setOpen(false)
    if (value === next) return
    setSaving(true)
    try {
      await onChange(next)
    } finally {
      setSaving(false)
    }
  }
  return (
    <>
      <button
        type="button"
        class="priority-picker"
        aria-haspopup="dialog"
        aria-label={'Priority, ' + PRIORITY_LABELS[value]}
        aria-disabled={saving}
        onClick={() => !saving && setOpen(true)}
      >
        <PriorityMark value={value} decorative />
        {PRIORITY_LABELS[value]}
        <Icon name="down" size={16} />
      </button>
      {open && (
        <Sheet title="Priority" close={() => setOpen(false)}>
          {PRIORITIES.map((priority) => (
            <button type="button" class="row" aria-pressed={priority === value} onClick={() => void choose(priority)}>
              <span class="priority-slot">
                <PriorityMark value={priority} decorative />
              </span>
              {PRIORITY_LABELS[priority]}
              <span class="grow" />
              {priority === value && <Icon name="check" />}
            </button>
          ))}
        </Sheet>
      )}
    </>
  )
}
