import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { STATUS_LABELS, type TicketSummary } from '../src/shared/types.ts'
import { api } from './api.ts'
import { Sheet } from './common.tsx'
import { Icon } from './icons.tsx'
import { needsExactRetry } from './forms.ts'
import { editStart, incompleteStart, isStartError, shortStart, startInput } from './schedule.ts'
import { act, now, problem } from './state.ts'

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
        <span class="start-prefix">Start time </span>
        <time dateTime={instant} title={new Date(instant).toLocaleString()}>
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
  onError,
  sheet,
}: {
  value: string
  error: string
  onChange: (value: string) => void
  onError: (message: string) => void
  sheet?: boolean
}) {
  const field = useRef<HTMLInputElement>(null)
  const [reset, setReset] = useState(0)
  useLayoutEffect(() => {
    if (reset) field.current?.focus()
  }, [reset])
  useLayoutEffect(() => {
    if (error) field.current?.scrollIntoView({ block: 'nearest' })
  }, [error])
  return (
    <div class="start-field">
      <label>
        {!sheet && 'Start time'}
        <span class="start-input">
          <input
            key={reset}
            ref={field}
            type="datetime-local"
            aria-label="Start time"
            value={value}
            onInput={(e) => onChange(e.currentTarget.value)}
            onInvalid={(e) => {
              if (e.currentTarget.validity.badInput) {
                e.preventDefault()
                onError(incompleteStart)
              }
            }}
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
      {!sheet && (value || error === incompleteStart) && (
        <button
          type="button"
          aria-label="Remove start time"
          onClick={() => {
            // WebKit can keep partial date segments when the value is already empty.
            onChange('')
            if (field.current?.validity.badInput) setReset(reset + 1)
            else field.current?.focus()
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

function canSchedule(item: TicketSummary) {
  return item.status === 'backlog' && !item.archivedAt
}

function startUpdate(item: TicketSummary, original: string | null) {
  if (item.archivedAt) return 'This ticket is archived.'
  if (item.status !== 'backlog') return 'This ticket is now in ' + STATUS_LABELS[item.status] + '.'
  if (item.startAt === original) return null
  if (!item.startAt) return 'The start time was removed.'
  const date = new Date(item.startAt)
  const text = date.toLocaleString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: date.getSeconds() ? '2-digit' : undefined,
    timeZoneName: 'shortOffset',
  })
  return (
    <>
      Current start time
      <time dateTime={item.startAt}>{text}</time>
    </>
  )
}

function StartSheet({ item, close }: { item: TicketSummary; close: () => void }) {
  // Keep the original value and the edit together when a live update replaces the ticket.
  const [original] = useState(item.startAt)
  const [initial] = useState(() => startInput(original))
  const [value, setValue] = useState(initial)
  const [error, setError] = useState('')
  const [alert, setAlert] = useState('')
  const [busy, setBusy] = useState(false)
  const [uncertain, setUncertain] = useState(false)
  const form = useRef<HTMLFormElement>(null)
  const editable = canSchedule(item)
  const live = item.startAt
  async function save(remove = false) {
    if (busy || !editable) return
    const badInput = !!form.current?.querySelector('input')?.validity.badInput
    const change = remove ? { startAt: null } : editStart(value, { original, initial, live, uncertain, badInput })
    if (change.error) return setError(change.error)
    if (change.startAt === undefined) return close()
    const startAt = change.startAt
    setBusy(true)
    setAlert('')
    setError('')
    await act(
      () => api.edit(item.key, { startAt }),
      close,
      (failure) => {
        if (!form.current?.isConnected) {
          problem.value = failure.message
          return
        }
        if (needsExactRetry(failure)) setUncertain(true)
        if (isStartError(failure)) setError(failure.message)
        else setAlert(failure.message)
      },
    )
    setBusy(false)
  }
  return (
    <Sheet title={original ? 'Change start time' : 'Set start time'} close={busy ? undefined : close}>
      <form
        ref={form}
        class="start-form"
        onSubmit={(e) => {
          e.preventDefault()
          void save()
        }}
      >
        <fieldset disabled={busy || !editable}>
          <StartField
            sheet
            value={value}
            error={error}
            onError={setError}
            onChange={(input) => {
              setValue(input)
              setError('')
            }}
          />
          <div class="start-update" role="status">
            {startUpdate(item, original)}
          </div>
          {editable && (
            <div class="form-actions">
              {(live || uncertain) && (
                <button type="button" aria-label="Remove start time" onClick={() => void save(true)}>
                  Remove
                </button>
              )}
              <button type="submit" class="primary">
                {busy ? 'Saving…' : 'Save'}
              </button>
            </div>
          )}
        </fieldset>
        {alert && (
          <div class="alert" role="alert">
            {alert}
            <button type="button" aria-label="Dismiss" onClick={() => setAlert('')}>
              <Icon name="close" />
            </button>
          </div>
        )}
      </form>
    </Sheet>
  )
}

export function TicketStart({ item }: { item: TicketSummary }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      {canSchedule(item) && (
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
      )}
      {open && <StartSheet item={item} close={() => setOpen(false)} />}
    </>
  )
}
