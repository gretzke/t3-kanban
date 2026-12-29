import { useState,useEffect } from 'preact/hooks'
import { LIMITS,STATUSES,STATUS_LABELS,type TicketDetail,type Status } from '../src/shared/types.ts'
import { act,board,go,lane,moving,project,projects,remove } from './state.ts'
import { api } from './api.ts'
import { draft,filter,tagsOf,canStart,activity } from './logic.ts'
import { markdown } from './markdown.ts'
import { Project,DeliveryState,Time,Thread,Activity,PageHeader,Dial } from './common.tsx'
import { Gallery,useFiles } from './media.tsx'
import { Icon } from './icons.tsx'

function TagEditor({id,tags,set}:{id:string,tags:string[],set:(value:string[])=>void}){
  const [text,write]=useState('')
  const existing=tagsOf(filter(board.value!.tickets,id,'')).filter(t=>!tags.includes(t)&&t.toLowerCase().includes(text.toLowerCase()))
  function add(name:string){
    if(name.trim()&&!tags.includes(name.trim()))set([...tags,name.trim()])
    write('')
  }
  return <div class="tag-editor">
    <div class="actions">{tags.map(t=><button type="button" onClick={()=>set(tags.filter(n=>n!==t))}>{t}<Icon name="close" size={14}/></button>)}</div>
    <div class="line"><Icon name="tag" size={18}/><input aria-label="Add tag" placeholder="Add tag" value={text} maxLength={LIMITS.tag} onInput={e=>write(e.currentTarget.value)}
      onKeyDown={e=>{if(e.key==='Enter'||e.key===','){e.preventDefault();add(text)}}}/>{text&&<button type="button" aria-label="Add tag" onClick={()=>add(text)}><Icon name="plus"/></button>}</div>
    <div class="suggestions">{existing.map(t=><button type="button" onClick={()=>add(t)}>{t}</button>)}</div>
  </div>
}

export function TicketForm({item,cancel}:{item?:TicketDetail,cancel?:()=>void}){
  const available=projects.value.filter(p=>!p.hidden)
  const last=project.value||localStorage.getItem('project')
  const fallback=available.find(p=>p.id===last)??[...available].sort((a,b)=>(b.lastUsedAt||'').localeCompare(a.lastUsedAt||''))[0]
  const [data,set]=useState(()=>{
    const d=draft(fallback?.id??'',item?null:localStorage.getItem('draft'))
    if(item)return {...d,projectId:item.projectId,title:item.title,description:item.description,tags:item.tags}
    if(!available.some(p=>p.id===d.projectId))d.projectId=fallback?.id??''
    return d
  })
  const {files,pending,picker,list}=useFiles(data.files)
  const [busy,saving]=useState(false)
  const [failed,fail]=useState(false)
  useEffect(()=>{
    if(!item){
      if(data.title||data.description||data.tags.length||files.length||data.status!=='todo')localStorage.setItem('draft',JSON.stringify({...data,files}))
      else localStorage.removeItem('draft')
    }
  },[data,files])
  async function submit(){
    if(busy||pending||!data.title.trim())return
    const {title,description,tags,projectId,status,clientId}=data
    const mediaIds=files.map(f=>f.id)
    saving(true)
    await act(async()=>{
      if(item){
        await api.edit(item.key,{title,description})
        await api.tags(item.key,tags)
        if(mediaIds.length)await api.attach(item.key,mediaIds)
        cancel?.()
      }else{
        const result=await api.create({clientId,title,description,projectId,status,tags,mediaIds})
        localStorage.setItem('project',projectId)
        localStorage.removeItem('draft')
        lane.value=status
        go('/t/'+result.key,true)
      }
    })
    saving(false)
    fail(true)
  }
  return <form class="editor page" onSubmit={e=>{e.preventDefault();void submit()}}>
    {item?<header class="page-head"><button type="button" onClick={cancel}>Cancel</button><h2>{item.key}</h2></header>:<PageHeader title="New ticket" to="/"/>}
    <fieldset disabled={busy}>
      {!item&&<div class="selects"><select aria-label="Project" value={data.projectId} onChange={e=>{localStorage.setItem('project',e.currentTarget.value);set({...data,projectId:e.currentTarget.value,tags:[]})}}>{available.map(p=><option value={p.id}>{p.label}</option>)}</select>
        <select aria-label="Column" value={data.status} onChange={e=>set({...data,status:e.currentTarget.value as Status})}>{STATUSES.map(s=><option value={s}>{STATUS_LABELS[s]}</option>)}</select></div>}
      <input class="title" placeholder="Title" aria-label="Title" value={data.title} required maxLength={LIMITS.title} onInput={e=>set({...data,title:e.currentTarget.value})}/>
      <textarea aria-label="Description" placeholder="Description" value={data.description} maxLength={LIMITS.description} rows={5} onInput={e=>set({...data,description:e.currentTarget.value})}/>
      {picker}{list}
      <TagEditor id={data.projectId} tags={data.tags} set={tags=>set({...data,tags})}/>
      <div class="form-actions">
        {!item&&<button type="button" onClick={()=>{if(confirm('Discard draft?')){localStorage.removeItem('draft');go('/',true)}}}>Discard</button>}
        <button class="primary" type="submit" disabled={!data.title.trim()||pending||!data.projectId}>{busy?'Saving…':failed?'Retry':item?'Save changes':'Create ticket'}</button>
      </div>
    </fieldset>
  </form>
}

function Composer({id}:{id:string}){
  const [body,write]=useState('')
  const [clientId,reset]=useState(()=>crypto.randomUUID())
  const {files,clear,picker,list,pending}=useFiles()
  const [busy,sending]=useState(false)
  const [failed,fail]=useState(false)
  async function send(){
    if(busy||pending||(!body.trim()&&!files.length))return
    sending(true)
    let sent=false
    await act(()=>api.comment(id,{body,clientId,mediaIds:files.map(f=>f.id)}),()=>{
      sent=true
      write('')
      clear()
      reset(crypto.randomUUID())
    })
    fail(!sent)
    sending(false)
    if(sent)requestAnimationFrame(()=>window.scrollTo(0,document.body.scrollHeight))
  }
  return <fieldset class="composer" disabled={busy}>{list}<div class="line">
    {picker}<textarea rows={1} placeholder="Comment" aria-label="Comment" maxLength={LIMITS.comment} value={body} onInput={e=>write(e.currentTarget.value)} onKeyDown={e=>{if(e.key==='Enter'&&(e.metaKey||e.ctrlKey))void send()}}/>
    <button class="primary" aria-label="Send comment" disabled={pending||!body.trim()&&!files.length} onClick={()=>void send()}>{failed?'Retry':<Icon name="send"/>}</button>
  </div></fieldset>
}

export function Ticket({item:t}:{item:TicketDetail}){
  const [editing,edit]=useState(false)
  if(editing)return <TicketForm item={t} cancel={()=>edit(false)}/>
  return <article class="page ticket">
    <PageHeader title={t.key} to="/"><Thread url={t.thread?.link}/><button aria-label="Edit ticket" onClick={()=>edit(true)}><Icon name="edit"/></button><button aria-label="Delete ticket" onClick={()=>remove('tickets',t.key)}><Icon name="trash"/></button></PageHeader>
    <div class="content"><section>
      <div class="line"><Project id={t.projectId}/><span class="grow"/><button class="status" onClick={()=>moving.value=t.key}><Dial status={t.status}/>{STATUS_LABELS[t.status]}<Icon name="down" size={16}/></button></div>
      <h1>{t.title}</h1>
      <div class="details"><Activity ticket={t}/>{t.tags.map(tag=><span class="tag">{tag}</span>)}</div>
      {(t.pickup?.error||t.thread?.error)&&<p class="error">{t.pickup?.error||t.thread?.error}</p>}
      <DeliveryState item={t.pickup?.delivery}/>
      {canStart(t)&&<div class="actions"><button onClick={()=>void act(()=>api.start(t.key,false))}>{activity(t)==='failed'?'Retry':t.thread?'Resume':'Start'}</button>
        {t.thread&&<button onClick={()=>{if(confirm('Start a new thread and cancel unsent comments?'))void act(()=>api.start(t.key,true))}}>Start new thread</button>}</div>}
      <div class="markdown">{markdown(t.description)}</div>
      <Gallery files={t.media}/>
      {t.questions.map(q=><a class="question-link" href={'/q/'+q.key}><Icon name="questions"/>{q.question}<span>{q.status}</span></a>)}
      </section><section class="conversation"><h2>Comments ({t.comments.length})</h2>
      {t.comments.map(c=><section class="comment" key={c.id}><div class="line"><strong>{c.author==='human'?'You':'Agent'}</strong><Time date={c.createdAt}/></div>
        <div class="markdown">{markdown(c.body)}</div><Gallery files={c.media}/><DeliveryState item={c.delivery}/></section>)}
    </section></div>
    <Composer id={t.key}/>
  </article>
}
