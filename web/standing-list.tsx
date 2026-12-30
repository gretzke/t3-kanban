import { useState } from 'preact/hooks'
import type { StandingSummary } from '../src/shared/types.ts'
import { Project, Time } from './common.tsx'
import { Icon } from './icons.tsx'
import { needsReview, outcome, standingState } from './standing.ts'

export function TaskState({ task }: { task: StandingSummary }) {
  const attention = needsReview(task)
  const tone =
    task.pauseReason === 'failures'
      ? 'failed'
      : attention
        ? 'review'
        : task.state === 'active' && !task.heldUntil && !task.waitsFor
          ? 'active'
          : 'quiet'
  return (
    <span class="task-state" data-tone={tone}>
      {standingState(task)}
    </span>
  )
}

export function Activity({ task }: { task: StandingSummary }) {
  const { input, cached, output } = task.tokens
  return (
    <div class="task-activity">
      <span>
        <span>Last check</span> <b>{task.lastCheckAt ? <Time date={task.lastCheckAt} /> : 'Never'}</b>
      </span>
      <span>
        <span>Next check</span> <b>{task.nextCheckAt ? <Time date={task.nextCheckAt} /> : 'None'}</b>
      </span>
      <span>
        <span>Tokens in 7 days</span> <b>{(input + cached + output).toLocaleString('en')}</b>
      </span>
    </div>
  )
}

function LastActions({ task }: { task: StandingSummary }) {
  const actions: string[] = []
  for (const run of task.lastRuns) actions.push(run.log || run.error || outcome(run))
  return (
    <div class="task-actions">
      {actions.length > 1 && actions.every((text) => text === actions[0]) ? (
        <span>
          {actions.length} × {actions[0]}
        </span>
      ) : (
        actions.map((text) => <span>{text}</span>)
      )}
    </div>
  )
}

export function StandingList({ tasks, all }: { tasks: StandingSummary[]; all: boolean }) {
  const [expanded, setExpanded] = useState<boolean | null>(null)
  if (!tasks.length) return null
  const details = expanded ?? tasks.length === 1
  const sorted = tasks.toSorted((a, b) => Number(needsReview(b)) - Number(needsReview(a)))
  return (
    <section class="task-list" aria-label="Standing tasks" data-details={details}>
      <header>
        <Icon name="clock" size={18} />
        <h2>
          Standing tasks <span>{tasks.length}</span>
        </h2>
        <button aria-expanded={details} onClick={() => setExpanded(!details)}>
          Details <Icon name="down" size={16} />
        </button>
      </header>
      <div class="task-columns" aria-hidden="true">
        <span></span>
        <span>State</span>
        <div>
          <span>Last check</span>
          <span>Next check</span>
          <span>Tokens in 7 days</span>
        </div>
        <span>Last actions</span>
      </div>
      {sorted.map((task) => (
        <a key={task.key} href={'/s/' + task.key}>
          <div class="task-name">
            <strong>{task.name}</strong>
            {all && <Project id={task.projectId} />}
          </div>
          <TaskState task={task} />
          <Activity task={task} />
          <LastActions task={task} />
          <Icon name="next" size={16} />
        </a>
      ))}
    </section>
  )
}
