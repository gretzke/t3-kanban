import { useId, useLayoutEffect, useRef, useState } from 'preact/hooks'
import { Switch } from './common.tsx'

interface Props {
  checked: boolean
  busy: boolean
  reason?: string
  onChange: () => void
}

export function PushSwitch({ checked, busy, reason, onChange }: Props) {
  const id = useId()
  const box = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const tapped = useRef(false)

  useLayoutEffect(() => {
    if (reason) setOpen(tapped.current || !!box.current?.matches(':focus-within, :hover'))
    else setOpen(false)
  }, [reason])

  useLayoutEffect(() => {
    if (!busy) tapped.current = false
  }, [busy])

  useLayoutEffect(() => {
    if (!open) return
    const outside = (e: PointerEvent) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false)
    }
    const escape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('keydown', escape)
    }
  }, [open])

  return (
    <div
      ref={box}
      class="push-switch"
      onPointerEnter={(e) => {
        if (reason && e.pointerType !== 'touch') setOpen(true)
      }}
      onPointerLeave={(e) => {
        if (e.pointerType !== 'touch') setOpen(false)
      }}
      onFocusIn={() => reason && setOpen(true)}
      onFocusOut={() => setOpen(false)}
    >
      <Switch
        inline
        label="Push"
        checked={checked}
        ariaDisabled={busy || !!reason}
        describedBy={reason ? id : undefined}
        onChange={() => {
          if (reason) setOpen(true)
          else if (!busy) {
            tapped.current = true
            onChange()
          }
        }}
      />
      {reason && (
        <div id={id} role="tooltip" style={{ visibility: open ? 'visible' : 'hidden' }}>
          {reason}
        </div>
      )}
    </div>
  )
}
