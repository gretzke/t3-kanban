import { useState } from 'preact/hooks'
import type { StandingSummary } from '../src/shared/types.ts'
import { Project, Time } from './common.tsx'
import { Icon } from './icons.tsx'
import { needsReview, outcome, standingState } from './standing.ts'

export function TaskState({task}:{task:StandingSummary}) {
  const attention=needsReview(task)
  const tone=task.pauseReason==='failures'?'failed':attention?'review':task.state==='active'&&!task.heldUntil&&!task.waitsFor?'active':'quiet'
  return <span class="task-state" data-tone={tone}>{standingState(task)}</span>
}

export function Activity({task}:{task:StandingSummary}){
  const {input,cached,output}=task.tokens
  return <div class="task-activity">
    <span>Last check <b>{task.lastCheckAt?<Time date={task.lastCheckAt}/>:'Never'}</b></span>
    <span>Next check <b>{task.nextCheckAt?<Time date={task.nextCheckAt}/>:'None'}</b></span>
    <span>Tokens in 7 days <b>{(input+cached+output).toLocaleString('en')}</b></span>
  </div>
}

export function StandingList({tasks,all}:{tasks:StandingSummary[];all:boolean}) {
  const [expanded,setExpanded]=useState<boolean|null>(null)
  if(!tasks.length) return null
  const details=expanded ?? tasks.length===1
  const sorted=tasks.toSorted((a,b)=>Number(needsReview(b))-Number(needsReview(a)))
  return <section class="task-list" aria-label="Standing tasks" data-details={details}>
    <header>
      <Icon name="clock" size={18}/><h2>Standing tasks <span>{tasks.length}</span></h2>
      <button aria-expanded={details} onClick={()=>setExpanded(!details)}>Details <Icon name="down" size={16}/></button>
    </header>
    {sorted.map(task=><a key={task.key} href={'/s/'+task.key}>
      <div class="task-name">
        <strong>{task.name}</strong>
        {all && <Project id={task.projectId}/>}
      </div>
      <TaskState task={task}/>
      <Activity task={task}/>
      <div class="task-actions">
        {task.lastRuns.map(run=><span key={run.id}>{run.log||run.error||outcome(run)}</span>)}
      </div>
      <Icon name="next" size={16}/>
    </a>)}
  </section>
}
