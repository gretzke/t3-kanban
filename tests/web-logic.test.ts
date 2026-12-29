import assert from 'node:assert/strict'
import { test } from 'node:test'
import { draft } from '../web/forms.ts'
import {
  filter,
  groups,
  place,
  deliveryIssue,
  currentRequest,
  routePath,
  visibleOnBoard,
  shouldUploadPaste,
} from '../web/logic.ts'
import type { TicketSummary } from '../src/shared/types.ts'

const tickets = [['A-1', 'red'], ['B-1', 'red', 'green'], ['A-2'], ['B-2', 'green']].map(
  ([key, ...tags]) => ({ key, tags, projectId: key[0] }) as TicketSummary,
)

test('paste uploads files with no text or only the names copied by Finder', () => {
  const files = [{ name: 'Cart preview.jpg' }, { name: 'demo.png' }]
  assert.equal(shouldUploadPaste('', []), false)
  assert.equal(shouldUploadPaste('', files), true)
  assert.equal(shouldUploadPaste('demo.png', files.slice(1)), true)
  assert.equal(shouldUploadPaste('demo.png\r\nCart preview.jpg\n', files), true)
  assert.equal(shouldUploadPaste('demo.png', files), false)
  assert.equal(shouldUploadPaste('Office text', files), false)
  assert.equal(shouldUploadPaste('See demo.png', files.slice(1)), false)
})

test('editable drafts restore edits and uploaded files with an independent id per tab', () => {
  const first = draft('A', null)
  assert.equal(first.status, 'todo')
  const saved = { ...first, tags: ['red'], title: 'Fix', files: [{ id: 'one', createdAt: new Date().toISOString() }] }
  const restored = draft('B', JSON.stringify(saved))
  assert.notEqual(restored.clientId, first.clientId)
  assert.notEqual(restored.clientId, draft('B', JSON.stringify(saved)).clientId)
  assert.deepEqual(restored, { ...saved, clientId: restored.clientId })
  assert.notEqual(draft('A', null).clientId, first.clientId)
  assert.equal(draft('A', '{').title, '')
})

test('filters intersect and groups include tickets in each tag and untagged', () => {
  assert.deepEqual(filter(tickets, 'B', 'red'), [tickets[1]])
  assert.deepEqual(filter(tickets, '', 'red'), tickets.slice(0, 2))
  assert.deepEqual(
    groups(tickets, true).map((g) => g.tickets.map((t) => t.key)),
    [['B-1', 'B-2'], ['A-1', 'B-1'], ['A-2']],
  )
  assert.deepEqual(groups(tickets, false)[0].tickets, tickets)
})

test('drop finds the next visible key after removing the dragged ticket', () => {
  assert.equal(place(tickets, 'A-1', 'B-1', true), 'A-2')
  assert.equal(place(tickets, 'A-2', 'B-1', true), 'B-2')
  assert.equal(place(tickets, 'B-2', 'A-1', false), 'A-1')
  assert.equal(place(tickets, 'A-1', 'B-2', true), null)
  assert.equal(place([], 'A-1', '', false), null)
})

test('normal delivery stays quiet and blocked or unclear messages stay visible', () => {
  const pending = { id: 1, state: 'pending', error: null, reason: null } as const
  assert.equal(deliveryIssue(pending), null)
  assert.equal(deliveryIssue({ ...pending, state: 'sent' }), null)
  assert.equal(deliveryIssue({ ...pending, reason: 'no_orchestrator' }), 'No orchestrator')
  assert.equal(deliveryIssue({ ...pending, reason: 'thread_input' }), 'Waiting for input in T3')
  assert.equal(deliveryIssue({ ...pending, state: 'uncertain' }), 'Delivery unknown')
  assert.equal(deliveryIssue({ ...pending, error: 'Offline' }), 'Not delivered')
})

test('only the newest action can report a failure', () => {
  const begin = currentRequest()
  const older = begin()
  const newer = begin()
  let message = ''
  if (newer()) message = 'offline'
  if (older()) message = ''
  assert.equal(message, 'offline')
  const last = begin()
  if (last()) message = ''
  if (newer()) message = 'late error'
  assert.equal(message, '')
})

test('direct links accept mixed case ticket and question keys', () => {
  assert.equal(routePath('/t/ds-1'), '/t/DS-1')
  assert.equal(routePath('/q/q-2'), '/q/Q-2')
  assert.equal(routePath('/new'), '/new')
  assert.equal(routePath('/d/d-2', '?version=3'), '/d/D-2?version=3')
})

test('hidden projects with only done or archived tickets stay off the board', () => {
  const counts = { backlog: 0, todo: 0, in_progress: 0, review: 0, done: 100 }
  assert.equal(visibleOnBoard({ hidden: true, counts }), false)
  assert.equal(visibleOnBoard({ hidden: false, counts }), true)
  assert.equal(visibleOnBoard({ hidden: true, counts: { ...counts, review: 1 } }), true)
})
