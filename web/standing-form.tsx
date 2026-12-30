import { useState, useLayoutEffect } from 'preact/hooks'
import { LIMITS, type StandingDetail } from '../src/shared/types.ts'
import { clearStandingDraft, editFields, readStandingDraft, type StandingDraft } from './standing.ts'

const numbers = [
  ['intervalMinutes', 'Check interval (min)', LIMITS.intervalMinutes],
  ['maxStartsPerDay', 'Starts per day', LIMITS.startsPerDay],
  ['checkLimitMinutes', 'Check limit (min)', LIMITS.checkLimitMinutes],
  ['workerLimitMinutes', 'Worker limit (min)', LIMITS.workerLimitMinutes],
] as const

export function StandingForm({
  task,
  canSave,
  busy,
  save,
  close,
}: {
  task: StandingDetail
  canSave: (version: number) => boolean
  busy: boolean
  save: (draft: StandingDraft, start: boolean) => void
  close: () => void
}) {
  const storage = 'standing:' + task.key
  const [data, setData] = useState(() => readStandingDraft(localStorage.getItem(storage)) ?? editFields(task))
  const [dirty, setDirty] = useState(() => !!localStorage.getItem(storage))
  useLayoutEffect(() => {
    if (dirty) localStorage.setItem(storage, JSON.stringify(data))
  }, [data, dirty])
  function field(key: Exclude<keyof StandingDraft, 'baseVersion'>) {
    return {
      value: data[key] ?? '',
      onInput: (event: Event) => {
        setData({ ...data, [key]: (event.currentTarget as HTMLInputElement).value })
        setDirty(true)
      },
    }
  }
  const stale = !canSave(data.baseVersion)
  return (
    <form
      class="task-form"
      onSubmit={(event) => {
        event.preventDefault()
        if (!busy && !stale) save(data, event.submitter?.getAttribute('value') === 'start')
      }}
    >
      <fieldset disabled={busy}>
        <label>
          Name
          <input {...field('name')} required maxLength={LIMITS.standingName} />
        </label>
        <label>
          Instructions
          <textarea {...field('instructions')} rows={4} required maxLength={LIMITS.instructions} />
        </label>
        <label>
          Permissions
          <textarea {...field('permissions')} class="task-code" rows={2} spellcheck={false} />
        </label>
        {data.script !== null && (
          <label>
            Check script
            <textarea
              {...field('script')}
              class="task-code"
              rows={4}
              required
              maxLength={LIMITS.checkScript}
              spellcheck={false}
            />
          </label>
        )}
        <div class="task-numbers">
          {numbers.map(([key, label, max]) => (
            <label>
              {label}
              <input type="number" inputMode="numeric" min={1} max={max} required {...field(key)} />
            </label>
          ))}
        </div>
        <label>
          Model
          <input {...field('model')} required maxLength={LIMITS.standingName} />
        </label>
        <div class="task-buttons">
          <button
            type="button"
            onClick={() => {
              if (dirty && !confirm('Discard changes?')) return
              if (dirty) clearStandingDraft(task.key, data)
              close()
            }}
          >
            {dirty ? 'Discard' : 'Cancel'}
          </button>
          {stale ? (
            <p role="alert" class="error">
              Cannot save version {data.baseVersion}. Version {task.version} is available.
            </p>
          ) : (
            <>
              <button type="submit">Save</button>
              <button type="submit" class="primary" value="start">
                Save and start
              </button>
            </>
          )}
        </div>
      </fieldset>
    </form>
  )
}
