import { useRef, useState, useEffect } from 'preact/hooks'
import type { Media } from '../src/shared/types.ts'
import { api } from './api.ts'
import { shouldUploadPaste } from './logic.ts'
import { board } from './state.ts'
import { Icon } from './icons.tsx'
import { previewRatio, rememberRatio } from './media-size.ts'
import { Sheet } from './common.tsx'

export function Gallery({ files }: { files: Media[] }) {
  const [full, setFull] = useState<Media | null>(null)
  if (!files.length) return null
  return (
    <div
      class="gallery"
      role="group"
      aria-label="Attachments"
      tabIndex={files.length > 1 ? 0 : undefined}
      onKeyDown={(e) => {
        const list = e.currentTarget
        if (full || list.scrollWidth <= list.clientWidth || e.target instanceof HTMLMediaElement) return
        if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
        e.preventDefault()
        list.scrollBy({ left: (e.key === 'ArrowRight' ? 1 : -1) * list.clientWidth * 0.9 })
      }}
    >
      {files.map((file) => (
        <div key={file.id}>
          {file.kind === 'audio' && <audio controls preload="metadata" src={file.url} />}
          {(file.kind === 'image' || file.kind === 'video') && <Preview file={file} open={() => setFull(file)} />}
          <a class="download" href={file.url + '?download=1'} download={file.name}>
            <Icon name="attach" size={15} />
            {file.name}
          </a>
        </div>
      ))}
      {full && (
        <Sheet title={full.name} close={() => setFull(null)}>
          <img
            class="full"
            src={full.url}
            alt={full.name}
            onError={(e) => {
              if (full.previewUrl && e.currentTarget.getAttribute('src') !== full.previewUrl)
                e.currentTarget.src = full.previewUrl
            }}
          />
        </Sheet>
      )}
    </div>
  )
}

function Preview({ file, open }: { file: Media; open: () => void }) {
  const [ratio] = useState(() => previewRatio(file))
  return (
    <div class="frame" style={{ '--ratio': ratio }}>
      {file.kind === 'image' ? (
        <button class="photo" onClick={open}>
          <img
            loading="lazy"
            alt={file.name}
            src={file.previewUrl || file.url}
            onLoad={({ currentTarget: img }) => rememberRatio(file, img.naturalWidth, img.naturalHeight)}
          />
        </button>
      ) : (
        <video
          controls
          playsInline
          preload="metadata"
          poster={file.previewUrl ?? undefined}
          src={file.url}
          onLoadedMetadata={({ currentTarget: video }) => rememberRatio(file, video.videoWidth, video.videoHeight)}
        />
      )}
    </div>
  )
}

interface Task {
  file: File
  progress: number
  error?: string
  controller: AbortController
}
export function useFiles(initial: Media[] = []) {
  const [files, setFiles] = useState(initial)
  const [tasks, setTasks] = useState<Task[]>([])
  const active = useRef(new Set<AbortController>())
  function update(task: Task, changes: Partial<Task>) {
    Object.assign(task, changes)
    setTasks((current) => [...current])
  }
  function cancel(task: Task) {
    active.current.delete(task.controller)
    task.controller.abort()
    setTasks((current) => current.filter((t) => t !== task))
  }
  async function send(task: Task) {
    update(task, { error: '', progress: 0 })
    try {
      if (task.file.size > board.value!.maxUploadBytes)
        throw new Error('File exceeds ' + Math.round(board.value!.maxUploadBytes / 1048576) + ' MB')
      const file = await api.upload(task.file, (p) => update(task, { progress: p }), task.controller.signal)
      if (!task.controller.signal.aborted) setFiles((current) => [...current, file])
      cancel(task)
    } catch (error) {
      update(task, { error: (error as Error).message })
    }
  }
  function add(files: FileList) {
    for (const file of files) {
      const task = { file, progress: 0, controller: new AbortController() }
      active.current.add(task.controller)
      setTasks((current) => [...current, task])
      void send(task)
    }
  }
  useEffect(() => {
    function paste(e: ClipboardEvent) {
      const clipboard = e.clipboardData
      if (!input.current || input.current.matches(':disabled') || !clipboard) return
      if (shouldUploadPaste(clipboard.getData('text/plain'), clipboard.files)) {
        e.preventDefault()
        add(clipboard.files)
      }
    }
    function drag(e: DragEvent) {
      if (e.dataTransfer?.types.includes('Files')) e.preventDefault()
    }
    function drop(e: DragEvent) {
      if (e.dataTransfer?.files.length) {
        e.preventDefault()
        if (input.current && !input.current.matches(':disabled')) add(e.dataTransfer.files)
      }
    }
    document.addEventListener('paste', paste)
    document.addEventListener('dragover', drag)
    document.addEventListener('drop', drop)
    return () => {
      for (const controller of active.current) controller.abort()
      document.removeEventListener('paste', paste)
      document.removeEventListener('dragover', drag)
      document.removeEventListener('drop', drop)
    }
  }, [])
  const input = useRef<HTMLInputElement>(null)
  const picker = (
    <>
      <input
        hidden
        ref={input}
        type="file"
        multiple
        onChange={(e) => {
          add(e.currentTarget.files!)
          e.currentTarget.value = ''
        }}
      />
      <button type="button" class="attach" aria-label="Add media" onClick={() => input.current?.click()}>
        <Icon name="attach" />
        <span>Add media</span>
      </button>
    </>
  )
  const list = (
    <div class="uploads">
      {tasks.map((task) => (
        <div>
          <span>{task.file.name}</span>
          {task.error ? (
            <>
              <span class="error">{task.error}</span>
              <button type="button" onClick={() => void send(task)}>
                Retry
              </button>
            </>
          ) : (
            <progress max={100} value={task.progress} />
          )}
          <button type="button" aria-label="Cancel upload" onClick={() => cancel(task)}>
            <Icon name="close" />
          </button>
        </div>
      ))}
      {files.map((file) => (
        <div key={file.id}>
          <UploadPreview file={file} />
          <span>{file.name}</span>
          <button
            type="button"
            aria-label={'Remove ' + file.name}
            onClick={() => setFiles(files.filter((f) => file !== f))}
          >
            <Icon name="close" />
          </button>
        </div>
      ))}
    </div>
  )
  return { files, picker, list, pending: !!tasks.length, replace: setFiles, clear: () => setFiles([]) }
}

function UploadPreview({ file }: { file: Media }) {
  const [preview, setPreview] = useState(file.previewUrl)
  const [originalFailed, setOriginalFailed] = useState(false)
  const needsPreview = /^image\/hei[cf]$/.test(file.mime)
  useEffect(() => {
    if (!needsPreview || file.previewUrl) return
    const deadline = Date.now() + 10 * 60_000
    let delay = 350
    let stopped = false
    let timer: number
    function next() {
      if (stopped || Date.now() + delay > deadline) return
      timer = window.setTimeout(async () => {
        if (stopped || Date.now() >= deadline) return
        delay = Math.min(delay * 2, 10_000)
        const url = await api.preview(file.id)
        if (!stopped && url) setPreview(url)
        else next()
      }, delay)
    }
    next()
    return () => {
      stopped = true
      window.clearTimeout(timer)
    }
  }, [file.id, file.previewUrl, needsPreview])
  if (file.kind !== 'image') return <Icon name={file.kind === 'video' ? 'play' : 'attach'} />
  // Safari can display the original while the server generates its JPEG.
  if (needsPreview && !preview)
    return originalFailed ? (
      <Icon name="image" />
    ) : (
      <img src={file.url} alt="" onError={() => setOriginalFailed(true)} />
    )
  return <img src={preview || file.url} alt="" />
}
