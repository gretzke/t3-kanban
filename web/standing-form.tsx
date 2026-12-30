import { useState, useLayoutEffect, useRef } from 'preact/hooks'
import { Switch } from './common.tsx'
import { Icon } from './icons.tsx'
import { LIMITS, PR_EVENTS, type StandingDetail } from '../src/shared/types.ts'
import {
  clearStandingDraft,
  editFields,
  readStandingDraft,
  repositories,
  type PullRequestDraft,
  type StandingDraft,
} from './standing.ts'

const numbers = [
  ['intervalMinutes', 'Check interval (min)', LIMITS.intervalMinutes],
  ['maxStartsPerDay', 'Starts per day', LIMITS.startsPerDay],
  ['checkLimitMinutes', 'Check limit (min)', LIMITS.checkLimitMinutes],
  ['workerLimitMinutes', 'Worker limit (min)', LIMITS.workerLimitMinutes],
] as const

function PullRequestFields({
  data,
  change,
}: {
  data: PullRequestDraft
  change: (fields: Partial<PullRequestDraft>) => void
}) {
  const repos = useRef<HTMLTextAreaElement>(null)
  const first = useRef<HTMLInputElement>(null)
  useLayoutEffect(() => {
    const count = repositories(data.repos).length
    repos.current?.setCustomValidity(
      count > LIMITS.checkRepos
        ? 'Enter up to ' + LIMITS.checkRepos + ' repositories.'
        : !count && !data.author.trim()
          ? 'Enter a repository or an author.'
          : '',
    )
    first.current?.setCustomValidity(data.events.length ? '' : 'Select at least one event.')
  }, [data])
  return (
    <fieldset class="task-pr-fields">
      <legend>Open pull requests on GitHub</legend>
      <label>
        Repositories
        <textarea
          ref={repos}
          class="task-code"
          rows={2}
          placeholder="All repositories"
          spellcheck={false}
          autoCapitalize="none"
          value={data.repos}
          onInput={(e) => change({ repos: e.currentTarget.value })}
        />
      </label>
      <label>
        Author
        <input
          placeholder="All authors"
          spellcheck={false}
          autoCapitalize="none"
          value={data.author}
          onInput={(e) => change({ author: e.currentTarget.value })}
        />
      </label>
      <fieldset>
        <legend>Events</legend>
        <div class="task-events">
          {PR_EVENTS.map((event, i) => (
            <label>
              <input
                ref={i === 0 ? first : undefined}
                type="checkbox"
                checked={data.events.includes(event)}
                onChange={(e) =>
                  change({
                    events: PR_EVENTS.filter((name) =>
                      name === event ? e.currentTarget.checked : data.events.includes(name),
                    ),
                  })
                }
              />
              <span>
                <Icon name="check" size={15} />
              </span>
              {event[0]!.toUpperCase() + event.slice(1)}
            </label>
          ))}
        </div>
      </fieldset>
      <Switch label="Count bots" checked={data.withBots} onChange={() => change({ withBots: !data.withBots })} />
    </fieldset>
  )
}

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
  const [data, setData] = useState(() => readStandingDraft(localStorage.getItem(storage), task) ?? editFields(task))
  const [dirty, setDirty] = useState(() => !!localStorage.getItem(storage))
  useLayoutEffect(() => {
    if (dirty) localStorage.setItem(storage, JSON.stringify(data))
  }, [data, dirty])
  function field(key: Exclude<keyof StandingDraft, 'baseVersion' | 'prs'>) {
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
        {data.prs && (
          <PullRequestFields
            data={data.prs}
            change={(fields) => {
              setData({ ...data, prs: { ...data.prs!, ...fields } })
              setDirty(true)
            }}
          />
        )}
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
