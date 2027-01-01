import { useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks'
import type { PrCheck, StandingDetail, StandingContent } from '../src/shared/types.ts'
import { PageHeader, Project, Sheet, Time, useMediaQuery } from './common.tsx'
import { Icon } from './icons.tsx'
import { api } from './api.ts'
import { boardOf, refresh, standing, path } from './state.ts'
import { shortStart, startChange, startInput } from './schedule.ts'
import {
  InstructionSource,
  approve,
  clearStandingDraft,
  standingReview,
  changes,
  editBody,
  hasPastEnd,
  outcome,
  values,
  type StandingDraft,
} from './standing.ts'
import { StandingForm } from './standing-form.tsx'
import { Activity, TaskState } from './standing-list.tsx'

// A script can have tens of thousands of lines. Announce each group once
// and keep the numbered lines together in a single text node.
function LongComparison({ lines }: { lines: ReturnType<typeof changes>[number]['lines'] }) {
  const groups: { added: boolean; lines: string[] }[] = []
  for (const line of lines) {
    if (groups.at(-1)?.added !== line.added) groups.push({ added: line.added, lines: [] })
    groups.at(-1)!.lines.push((line.added ? '+' : '−') + line.number + '  ' + line.text)
  }
  return (
    <pre>
      {groups.map(({ added, lines }) => (
        <span>
          <span class="change-source">{added ? 'Added ' : 'Removed '}</span>
          {lines.join('\n') + '\n'}
        </span>
      ))}
    </pre>
  )
}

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
              <LongComparison lines={lines} />
            ) : (
              lines.map(({ added, number, text }) => {
                const Tag = added ? 'ins' : 'del'
                const numbered = field === 'Check script' || field === 'Instructions'
                const position =
                  field === 'Worker command' ? (number === 1 ? 'Program' : 'Argument ' + (number - 1)) : ''
                return (
                  <Tag>
                    <span class="change-source">{added ? 'Added ' : 'Removed '}</span>
                    <span class="change-position">
                      <span aria-hidden="true">{added ? '+' : '−'}</span>
                      {numbered ? number : ''}
                    </span>
                    <span>
                      {position && <b>{position} </b>}
                      {text}
                    </span>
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

function PullRequests({ check }: { check: PrCheck }) {
  return (
    <section class="task-prs">
      <h2>Open pull requests on GitHub</h2>
      <dl>
        <dt>Repositories</dt>
        <dd>{check.repos.length ? check.repos.map((repo) => <code class="task-code">{repo}</code>) : 'All'}</dd>
        <dt>Author</dt>
        <dd>{check.author ? <code class="task-code">{check.author}</code> : 'All authors'}</dd>
        <dt>Events</dt>
        <dd>{check.events.join(', ')}</dd>
        <dt>Bots</dt>
        <dd>{check.withBots ? 'Count' : 'Do not count'}</dd>
      </dl>
    </section>
  )
}

function Settings({ content }: { content: StandingContent }) {
  const fields = values(content)
  return (
    <section class="task-settings">
      <h2>Checks and limits</h2>
      <dl>
        {(['Check interval', 'Starts per day', 'Check time limit', 'Worker time limit', 'End', 'Model'] as const).map(
          (field) => (
            <div>
              <dt>{field}</dt>
              <dd>{fields[field]}</dd>
            </div>
          ),
        )}
      </dl>
      {(['Check script', 'Worker command', 'Environment'] as const)
        .filter((field) => fields[field].length > 0 || field === 'Environment')
        .map((field) => (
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
  const [reviewed, setReview] = useState(live)
  const [editor, setEditor] = useState<{ key: string; version: number } | null>(
    () => history.state?.editStanding ?? null,
  )
  const [busy, setBusy] = useState(false)
  const [conflict, setConflict] = useState(false)
  const [message, setMessage] = useState('')
  const [dialog, setDialog] = useState<'end' | 'hold' | null>(null)
  const title = useRef<HTMLHeadingElement>(null)
  const { task, ended, ending, stale, editing, canEnd, canOpen, canStart, canSave, canTakePause } = standingReview(live, {
    reviewed,
    conflict,
    editor,
  })
  const { key, content } = task
  useLayoutEffect(() => {
    if (stale || ended || ((ending || live.state !== 'active') && dialog === 'hold')) setDialog(null)
  }, [stale, ended, ending, live.state, dialog])
  const active = task.state === 'active'
  const locked = busy || !canEnd
  const showRuns = task.runs.length > 0 || active || !!task.lastCheckAt
  const monitor = showRuns && !task.needsApproval
  const phone = useMediaQuery('(max-width: 849px)')
  const runsFirst = phone && monitor

  const previousEdit = useRef(editing)
  useLayoutEffect(() => {
    if (previousEdit.current === editing) return
    previousEdit.current = editing
    const target = editing ? document.querySelector<HTMLInputElement>('.standing-page .task-form input') : title.current
    target?.focus({ preventScroll: true })
  }, [editing])

  function edit(open: boolean) {
    if (open && !canOpen) return
    const next = open ? { key, version: task.version } : null
    history.replaceState({ ...history.state, editStanding: next }, '')
    setEditor(next)
    setMessage('')
    window.scrollTo(0, 0)
  }
  function showResult(result: StandingDetail) {
    setReview(result)
    if ((standing.peek()?.version ?? 0) <= result.version) standing.value = result
  }

  async function submit(action: 'run' | 'pause' | 'end' | 'start' | 'save', draft?: StandingDraft, until?: string) {
    const isAllowed = { start: canStart, end: canEnd, run: canOpen, pause: canOpen, save: false }[action]
    if (busy || !(draft ? canSave(draft.baseVersion) : isAllowed)) return
    setDialog(null)
    setBusy(true)
    setMessage('')
    const route = path.peek()
    try {
      let result = task
      if (draft) {
        result = await api.editStanding(key, editBody(draft))
        clearStandingDraft(key, draft)
        if (path.peek() === route) {
          edit(false)
          showResult(result)
        }
      }
      let notice = ''
      if (action === 'start') {
        if (hasPastEnd(result.content)) throw new Error('The end is in the past. Change it first.')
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
        to={boardOf(live)}
        onBack={editing && !ended ? () => edit(false) : undefined}
      >
        {canEnd && (
          <button class="error" disabled={busy} onClick={() => setDialog('end')}>
            End
          </button>
        )}
        {canOpen && (
          <>
            <button disabled={busy} onClick={() => edit(true)}>
              Change
            </button>
            {canStart && (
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
          {conflict && !stale && !ended && (
            <button disabled={busy} onClick={() => void refresh()}>
              Reload task
            </button>
          )}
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
      {editing ? (
        <StandingForm
          task={live}
          canSave={canSave}
          busy={busy}
          save={(data, start) => submit(start ? 'start' : 'save', data)}
          close={() => edit(false)}
        />
      ) : (
        <div class="content">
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
              {task.endsAt && (!ended || task.endedByTime) && (
                <p>
                  {task.endedByTime ? 'Ended by time, ' : 'Ends '}
                  {shortStart(task.endsAt, new Date())}
                </p>
              )}
              {task.error && task.runs[0]?.error !== task.error && <p class="error">{task.error}</p>}
              {canTakePause && (
                <div class="task-buttons">
                  <button disabled={busy} onClick={() => submit('pause')}>
                    <Icon name="pause" size={17} />
                    Keep paused until I start it
                  </button>
                </div>
              )}
              {active && canOpen && (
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
            {runsFirst && <Runs task={task} />}
            <Comparison task={task} />
            <section class="task-permissions">
              <h2>Permissions</h2>
              {content.permissions.length ? (
                content.permissions.map((rule) => <code class="task-code">{rule}</code>)
              ) : (
                <p>None</p>
              )}
            </section>
            {content.check.kind === 'prs' && <PullRequests check={content.check} />}
            <section class="task-instructions">
              <h2>Instructions</h2>
              <InstructionSource text={content.instructions} />
            </section>
            {monitor && <Settings content={content} />}
          </section>
          {!runsFirst && (
            <div class="task-side">
              {!monitor && <Settings content={content} />}
              {showRuns && <Runs task={task} />}
            </div>
          )}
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
