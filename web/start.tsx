import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import type { TicketSummary } from '../src/shared/types.ts'
import { api } from './api.ts'
import { Sheet } from './common.tsx'
import { Icon } from './icons.tsx'
import { shortStart, startChange, startInput } from './schedule.ts'
import { act, now } from './state.ts'

export function StartLabel({ item, part }: { item: TicketSummary; part?: boolean }) {
  const instant = item.lateSince ?? item.startAt
  if (!instant) return null
  const late = !!item.lateSince
  const text = shortStart(instant, new Date(now.value))
  return (
    <span class={'start-label' + (late ? ' failed' : '') + (part ? ' part-start' : '')}>
      {part && (
        <span class="part-ref">
          <Icon name="parts" size={15} />
          {item.key}
        </span>
      )}
      <Icon name={late ? 'failed' : 'clock'} size={15} />
      <span>
        {late && 'Not started '}
        <time dateTime={instant} title={new Date(instant).toLocaleString()} aria-label={'Start time, ' + text}>
          {text}
        </time>
      </span>
    </span>
  )
}

export function StartField({
  value,
  error,
  onChange,
  sheet,
}: {
  value: string
  error: string
  onChange: (value: string) => void
  sheet?: boolean
}) {
  const field = useRef<HTMLInputElement>(null)
  useLayoutEffect(() => {
    if (error) field.current?.scrollIntoView({ block: 'nearest' })
  }, [error])
  return (
    <div class="start-field">
      <label>
        {!sheet && 'Start time'}
        <span class="start-input">
          <input
            ref={field}
            type="datetime-local"
            aria-label="Start time"
            value={value}
            onInput={(e) => onChange(e.currentTarget.value)}
            aria-invalid={!!error}
            aria-describedby={error ? 'start-error' : undefined}
          />
          {!value && (
            <span aria-hidden="true">
              Choose date and time
              <Icon name="clock" size={17} />
            </span>
          )}
        </span>
      </label>
      {!sheet && value && (
        <button
          type="button"
          aria-label="Remove start time"
          onClick={(event) => {
            onChange('')
            if (!event.detail) field.current?.focus()
          }}
        >
          <Icon name="close" size={18} />
        </button>
      )}
      {error && (
        <p id="start-error" class="error" role="alert">
          {error}
        </p>
      )}
    </div>
  )
}

function StartSheet({ item, close }: { item: TicketSummary; close: () => void }) {
  // Keep the original value and the edit together when a live update replaces the ticket.
  const [initial] = useState(() => startInput(item.startAt))
  const [value, setValue] = useState(initial)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  async function save(input: string) {
    if (busy) return
    const change = startChange(input, initial)
    if (change.error) return setError(change.error)
    if (change.startAt === undefined) return close()
    const startAt = change.startAt
    setBusy(true)
    await act(() => api.edit(item.key, { startAt }), close, setError)
    setBusy(false)
  }
  return (
    <Sheet title={initial ? 'Change start time' : 'Set start time'} close={close}>
      <form
        class="start-form"
        onSubmit={(e) => {
          e.preventDefault()
          void save(value)
        }}
      >
        <fieldset disabled={busy}>
          <StartField
            sheet
            value={value}
            error={error}
            onChange={(input) => {
              setValue(input)
              setError('')
            }}
          />
          <div class="form-actions">
            {initial && (
              <button type="button" aria-label="Remove start time" onClick={() => void save('')}>
                Remove
              </button>
            )}
            <button type="submit" class="primary" disabled={!value}>
              Save
            </button>
          </div>
        </fieldset>
      </form>
    </Sheet>
  )
}

export function TicketStart({ item }: { item: TicketSummary }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button
        class="ticket-start"
        aria-haspopup="dialog"
        aria-label={item.startAt ? 'Change start time, ' + shortStart(item.startAt, new Date(now.value)) : undefined}
        onClick={() => setOpen(true)}
      >
        {item.startAt ? (
          <StartLabel item={item} />
        ) : (
          <>
            <Icon name="clock" size={17} />
            Set start time
          </>
        )}
        <Icon name="down" size={16} />
      </button>
      {open && <StartSheet item={item} close={() => setOpen(false)} />}
    </>
  )
}
