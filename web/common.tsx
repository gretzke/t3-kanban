import type { ComponentChildren } from 'preact'
import { useEffect,useRef } from 'preact/hooks'
import { STATUSES, STATUS_LABELS, type TicketSummary, type Delivery, type Status } from '../src/shared/types.ts'
import { act,board,ticket,back, moving,move,projects } from './state.ts'
import { activity,threadLabels } from './logic.ts'
import { Icon } from './icons.tsx'
import { api } from './api.ts'

export function Sheet({title,close,children}:{title:string,close:()=>void,children:ComponentChildren}){
  const dialog=useRef<HTMLDialogElement>(null)
  useEffect(()=>{
    const el=dialog.current!
    el.showModal()
    return ()=>el.close()
  },[])
  return <dialog ref={dialog} aria-label={title} onCancel={close} onClick={e=>{if(e.target===e.currentTarget)close()}}>
    <div><header><h2>{title}</h2><button aria-label="Close" onClick={close}><Icon name="close"/></button></header>{children}</div>
  </dialog>
}

export function Project({id}:{id:string}){
  const p=projects.value.find(p=>p.id===id)
  return <span class="project"><span class="glyph" data-color={p?.icon?.color}><Icon name={p?.icon?.name||'folder'} size={16}/></span><span>{p?.label||id}</span></span>
}

export function PageHeader({title,to,children}:{title:string,to:string,children?:ComponentChildren}){
  return <header class="page-head"><button type="button" aria-label="Back" onClick={()=>back(to)}><Icon name="back"/></button><h2>{title}</h2>{children}</header>
}

export function Thread({url}:{url?:string|null}){
  if(!url||!/^https?:\/\//i.test(url))return null
  return <a class="action" target="_blank" rel="noopener noreferrer" href={url}>Thread<Icon name="link" size={16}/></a>
}

export function Activity({ticket}:{ticket:TicketSummary}){
  const state=activity(ticket)
  if(!state)return null
  const symbol={running:'running',failed:'failed',ended:'ended',needs_input:'pause',waiting_answer:'questions',starting:'play',queued:'clock'}[state]
  return <span class={'activity '+state}><Icon name={symbol} size={16}/>{threadLabels[state]}</span>
}

export function Dial({status}:{status:Status}){
  return <i class={'dial '+status}>{status==='done'&&<Icon name="check" size={14}/>}</i>
}

export function MoveSheet(){
  const key=moving.value
  if(!key)return null
  const status=board.value?.tickets.find(t=>t.key===key)?.status??ticket.value?.status
  return <Sheet title={'Move '+key} close={()=>moving.value=null}>
    {STATUSES.map(s=><button class="row" aria-pressed={status===s} onClick={()=>{moving.value=null;if(status!==s)move(key,s)}}><Dial status={s}/>{STATUS_LABELS[s]}<span class="grow"/>{status===s&&<Icon name="check"/>}</button>)}
  </Sheet>
}

export function DeliveryState({item}:{item?:Delivery|null}){
  if(!item)return null
  const issue=item.state==='failed'||item.state==='uncertain'||item.state==='pending'&&item.error
  return <div class={issue?'delivery error':'delivery'}>
    {{pending:'Pending',sending:'Sending',sent:'Sent',uncertain:'Delivery unknown',failed:'Delivery failed',cancelled:'Cancelled'}[item.state]}
    {issue&&<><p>{item.error}</p><div class="actions">
      <button onClick={()=>{if(item.state!=='uncertain'||confirm('The message may have arrived. Send it again?'))void act(()=>api.delivery(item.id,'retry'))}}>Retry</button>
      {item.state==='uncertain'&&<button onClick={()=>void act(()=>api.delivery(item.id,'resolve'))}>Mark as sent</button>}
    </div></>}
  </div>
}

export function Time({date}:{date:string}){
  const time=new Date(date)
  const today=time.toDateString()===new Date().toDateString()
  return <time dateTime={date} title={time.toLocaleString()}>{time.toLocaleString('en',{...(today?{}:{day:'numeric',month:'short'}),hour:'2-digit',minute:'2-digit',hourCycle:'h23'})}</time>
}
