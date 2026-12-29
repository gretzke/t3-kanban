import { STATUSES, type TicketSummary, type CreateTicketBody, type Status, type Media } from '../src/shared/types.ts'

export interface Draft extends Omit<Required<CreateTicketBody>,'mediaIds'> {
  files: Media[]
}

export function draft(projectId:string, saved:string|null):Draft {
  if(saved) {
    try {
      const value=JSON.parse(saved)
      if(typeof value.title==='string' && typeof value.description==='string' && typeof value.projectId==='string' && typeof value.clientId==='string' && STATUSES.includes(value.status) && Array.isArray(value.tags) && Array.isArray(value.files)) return value
    } catch { /* Ignore incomplete storage. */ }
  }
  return {projectId,title:'',description:'',tags:[],status:'todo',clientId:crypto.randomUUID(),files:[]}
}

export function filter(tickets:TicketSummary[], project:string, tag:string){
  return tickets.filter(t=>(!project || t.projectId===project) && (!tag || t.tags.includes(tag)))
}

export function tagsOf(tickets: TicketSummary[]){
  return [...new Set(tickets.flatMap(t=>t.tags))].sort((a,b)=>a.localeCompare(b))
}

export function groups(tickets: TicketSummary[], grouped:boolean){
  if(!grouped) return [{label:'',tickets}]
  const result=tagsOf(tickets).map(label=>({label,tickets:filter(tickets,'',label)}))
  const other=tickets.filter(t=>!t.tags.length)
  if(other.length) result.push({label:'Untagged',tickets:other})
  return result
}

export function place(column:TicketSummary[],key:string,target:string,after:boolean){
  const rest=column.filter(t=>t.key!==key)
  const index=rest.findIndex(t=>t.key===target)
  return index===-1?null:rest[index+Number(after)]?.key??null
}

export const threadLabels = {running:'Running',needs_input:'Needs input',waiting_answer:'Awaiting answer',ended:'Ended',failed:'Failed',queued:'Waiting for slot',starting:'Starting'}
export function activity(t:TicketSummary){
  const state=t.pickup?.state
  if(state==='queued'||state==='starting'||state==='failed')return state
  return t.thread?.state
}

export function canStart(t:TicketSummary){
  return (['todo','in_progress'] as Status[]).includes(t.status) && !['queued','starting','running','needs_input'].includes(activity(t)??'')
}
