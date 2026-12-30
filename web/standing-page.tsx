import { useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks'
import type { StandingDetail, StandingContent } from '../src/shared/types.ts'
import { PageHeader, Project, Sheet, Time } from './common.tsx'
import { Icon } from './icons.tsx'
import { api } from './api.ts'
import { refresh, standing, path } from './state.ts'
import { shortStart, startChange, startInput } from './schedule.ts'
import { InstructionSource, approve, changes, editBody, outcome, values, type StandingDraft } from './standing.ts'
import { StandingForm } from './standing-form.tsx'
import { Activity, TaskState } from './standing-list.tsx'

function Comparison({ task }: { task: StandingDetail }) {
  const diff = useMemo(
    () => task.approved && changes(task.approved.content, task.content),
    [task.version, task.approvedVersion],
  )
  if (!diff || !task.approved) return null
  return (
    <section class="task-changes">
      <h2>Changes since version {task.approved.version}</h2>
      {!diff.length && <p>No changes</p>}
      {diff.map(({ field, lines }) => (
        <div>
          <h3>{field}</h3>
          <div class="task-code" role="region" aria-label={field + ' changes'} tabIndex={0}>
            {lines.length > 500 ? (
              <pre>{lines.map((line) => (line.added ? '+' : '−') + line.number + '  ' + line.text).join('\n')}</pre>
            ) : (
              lines.map((line) => {
                const Tag = line.added ? 'ins' : 'del'
                return (
                  <Tag>
                    <span aria-label={line.added ? 'Added' : 'Removed'}>
                      {line.added ? '+' : '−'}
                      {field === 'Check script' || field === 'Instructions' ? line.number : ''}
                    </span>
                    {line.text}
                  </Tag>
                )
              })
            )}
          </div>
        </div>
      ))}
    </section>
  )
}

function Settings({ content }: { content: StandingContent }) {
  const fields = values(content)
  return (
    <section class="task-settings">
      <h2>Checks and limits</h2>
      <dl>
        {(['Check interval', 'Starts per day', 'Check time limit', 'Worker time limit', 'Model'] as const).map(
          (field) => (
            <div>
              <dt>{field}</dt>
              <dd>{fields[field]}</dd>
            </div>
          ),
        )}
      </dl>
      {(['Check script', 'Worker command', 'Environment'] as const).map((field) => (
        <details>
          <summary>
            {field}
            <Icon name="down" size={17} />
          </summary>
          <pre class="task-code">{fields[field].join('\n')}</pre>
        </details>
      ))}
    </section>
  )
}

function Runs({ task }: { task: StandingDetail }) {
  const rows = task.runs.map((run) => (
    <div key={run.id} class="task-run">
      <div class="line">
        <Time date={run.startedAt} />
        <strong class={run.outcome === 'failed' ? 'error' : ''}>{outcome(run)}</strong>
        <span>
          {run.kind === 'worker' ? 'Worker' : 'Check'} v{run.version}
        </span>
      </div>
      <div class="run-result">
        <div>
          {run.log && <p>{run.log}</p>}
          {run.error && <p class="error">{run.error}</p>}
          {run.denied.map((cmd) => (
            <p class="error">
              Denied <code>{cmd}</code>
            </p>
          ))}
        </div>
        {run.ticketKey && (
          <a class="action" href={'/t/' + run.ticketKey}>
            {run.ticketKey}
            <Icon name="next" size={16} />
          </a>
        )}
        {run.questionKey && (
          <a class="action" href={'/q/' + run.questionKey}>
            {run.questionKey}
            <Icon name="next" size={16} />
          </a>
        )}
      </div>
    </div>
  ))
  return (
    <section class="task-runs">
      <h2>Runs</h2>
      <Activity task={task} />
      {rows.slice(0, 3)}
      {rows.length > 3 && (
        <details>
          <summary>
            Earlier runs ({rows.length - 3})<Icon name="down" size={17} />
          </summary>
          {rows.slice(3)}
        </details>
      )}
    </section>
  )
}

function Hold({ task, pause }: { task: StandingDetail; pause: (until: string) => void }) {
  const [value, setValue] = useState(startInput(task.heldUntil))
  const [error, setError] = useState('')
  return (
    <form
      class="task-form"
      onSubmit={(event) => {
        event.preventDefault()
        const result = startChange(value)
        if (result.startAt) pause(result.startAt)
        else setError(result.error || 'Enter a date and time.')
      }}
    >
      <label>
        Start worker at
        <input
          type="datetime-local"
          value={value}
          onInput={(e) => {
            setError('')
            setValue(e.currentTarget.value)
          }}
          required
        />
      </label>
      {error && (
        <p class="error" role="alert">
          {error}
        </p>
      )}
      <div class="task-buttons">
        <span>Checks continue.</span>
        <button class="primary">Pause worker</button>
      </div>
    </form>
  )
}

export function StandingPage({ live }: { live: StandingDetail }) {
  // Keep the version under review until the user chooses the newer one.
  const [review, setReview] = useState(live)
  const [editing, setEditing] = useState(() => !!history.state?.editStanding)
  const [busy, setBusy] = useState(false)
  const [conflict, setConflict] = useState(false)
  const [message, setMessage] = useState('')
  const [dialog, setDialog] = useState<'end' | 'hold' | null>(null)
  const title = useRef<HTMLHeadingElement>(null)
  const stale = live.version !== review.version && live.state !== 'ended'
  const task = stale ? review : live
  const { key, content } = task
  const ended = live.state === 'ended'
  useLayoutEffect(() => {
    if (stale || ended || (live.state !== 'active' && dialog === 'hold')) setDialog(null)
  }, [stale, ended, live.state, dialog])
  const active = task.state === 'active'
  const locked = busy || stale || conflict || ended
  const showRuns = task.runs.length > 0 || active || !!task.lastCheckAt
  const monitor = showRuns && !task.needsApproval

  const previousEdit = useRef(editing)
  useLayoutEffect(() => {
    if (previousEdit.current === editing) return
    previousEdit.current = editing
    const target = editing ? document.querySelector<HTMLInputElement>('.standing-page .task-form input') : title.current
    target?.focus({ preventScroll: true })
  }, [editing])

  function edit(open: boolean) {
    history.replaceState({ ...history.state, editStanding: open }, '')
    setEditing(open)
    setMessage('')
    window.scrollTo(0, 0)
  }
  function showResult(result: StandingDetail) {
    setReview(result)
    if ((standing.peek()?.version ?? 0) <= result.version) standing.value = result
  }

  async function submit(action: 'run' | 'pause' | 'end' | 'start' | 'save', draft?: StandingDraft, until?: string) {
    if (locked) return
    setDialog(null)
    setBusy(true)
    setMessage('')
    const route = path.peek()
    try {
      let result = task
      if (draft) {
        result = await api.editStanding(key, editBody(draft))
        const storage = 'standing:' + key
        if (localStorage.getItem(storage) === JSON.stringify(draft)) localStorage.removeItem(storage)
        if (path.peek() === route) {
          edit(false)
          showResult(result)
        }
      }
      let notice = ''
      if (action === 'start') {
        const approval = await approve(result)
        if (approval.conflict) {
          if (path.peek() === route) {
            setConflict(true)
            window.scrollTo(0, 0)
          }
          return
        }
        result = approval.task
      } else if (action !== 'save') {
        result = await api.standingAction(key, action, until)
        if (action === 'run') notice = 'Check requested.'
      }
      if (path.peek() !== route) return
      showResult(result)
      setMessage(notice)
      if (notice || draft || action === 'end') window.scrollTo(0, 0)
    } catch (error) {
      setMessage((error as Error).message)
      window.scrollTo(0, 0)
    } finally {
      setBusy(false)
      void refresh()
    }
  }

  return (
    <article class="page standing-page">
      <PageHeader
        title={editing && !ended ? 'Change ' + key : key}
        to="/"
        onBack={editing && !ended ? () => edit(false) : undefined}
      >
        {!ended && !editing && !stale && !conflict && (
          <>
            <button class="error" disabled={busy} onClick={() => setDialog('end')}>
              End
            </button>
            <button disabled={busy} onClick={() => edit(true)}>
              Change
            </button>
            {(!active || task.heldUntil) && (
              <button class="primary" disabled={busy} onClick={() => submit('start')}>
                <Icon name="play" size={16} />
                Start
              </button>
            )}
            {active && !task.heldUntil && (
              <button class="primary" disabled={busy} onClick={() => submit('pause')}>
                <Icon name="pause" size={17} />
                Pause
              </button>
            )}
          </>
        )}
      </PageHeader>
      {(stale || conflict) && !editing && (
        <div class="task-notice" role="alert">
          <span>
            {conflict && 'Nothing started. '}
            {ended ? 'This task ended.' : stale && 'Version ' + live.version + ' is available.'}
          </span>
          {stale && (
            <button
              disabled={busy}
              onClick={() => {
                setReview(live)
                setConflict(false)
                setMessage('')
                window.scrollTo(0, 0)
                title.current?.focus({ preventScroll: true })
              }}
            >
              Review
            </button>
          )}
        </div>
      )}
      {message && (
        <div class="task-notice" role="alert">
          {message}
          <button aria-label="Dismiss" onClick={() => setMessage('')}>
            <Icon name="close" />
          </button>
        </div>
      )}
      {editing && !ended ? (
        <StandingForm
          task={live}
          busy={busy}
          save={(data, start) => submit(start ? 'start' : 'save', data)}
          close={() => edit(false)}
        />
      ) : (
        <div class="content" data-monitor={monitor}>
          <section class="task-rule">
            <div class="task-heading">
              <div class="task-meta">
                <Project id={task.projectId} />
                <span>Version {task.version}</span>
                <TaskState task={task} />
              </div>
              <h1 tabIndex={-1} ref={title}>
                {task.name}
              </h1>
              {task.heldUntil && <p>Worker paused until {shortStart(task.heldUntil, new Date())}</p>}
              {task.error && task.runs[0]?.error !== task.error && <p class="error">{task.error}</p>}
              {active && !stale && !conflict && (
                <div class="task-buttons">
                  {task.heldUntil && (
                    <button disabled={busy} onClick={() => submit('pause')}>
                      <Icon name="pause" size={17} />
                      Pause
                    </button>
                  )}
                  {!task.heldUntil && !task.running && (
                    <button disabled={busy} onClick={() => submit('run')}>
                      <Icon name="play" size={16} />
                      Run now
                    </button>
                  )}
                  <button disabled={busy} onClick={() => setDialog('hold')}>
                    <Icon name="clock" size={16} />
                    Pause until
                  </button>
                </div>
              )}
            </div>
            <Comparison task={task} />
            <section class="task-permissions">
              <h2>Permissions</h2>
              {content.permissions.length ? (
                content.permissions.map((rule) => <code class="task-code">{rule}</code>)
              ) : (
                <p>None</p>
              )}
            </section>
            <section class="task-instructions">
              <h2>Instructions</h2>
              <InstructionSource text={content.instructions} />
            </section>
            {monitor && <Settings content={content} />}
          </section>
          <div class="task-side">
            {!monitor && <Settings content={content} />}
            {showRuns && <Runs task={task} />}
          </div>
        </div>
      )}
      {!locked && dialog && (
        <Sheet title={dialog === 'end' ? 'End ' + key + '?' : 'Pause until'} close={() => setDialog(null)}>
          {dialog === 'end' ? (
            <>
              <p>You cannot start this task again.</p>
              <div class="task-buttons">
                <button onClick={() => setDialog(null)}>Cancel</button>
                <button class="primary" onClick={() => submit('end')}>
                  End task
                </button>
              </div>
            </>
          ) : (
            <Hold task={task} pause={(until) => submit('pause', undefined, until)} />
          )}
        </Sheet>
      )}
    </article>
  )
}
