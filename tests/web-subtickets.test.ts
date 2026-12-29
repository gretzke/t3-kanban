import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { BoardState, Question, TicketSummary } from '../src/shared/types.ts'
import { boardRows, movedBoard, openQuestionsByTicket, parentChoices, routePath, sameSubtickets } from '../web/logic.ts'

function ticket(key: string, fields: Partial<TicketSummary> = {}): TicketSummary {
  return { key, title: key, projectId: 'A', tags: [], status: 'todo', parent: null, ...fields } as TicketSummary
}
const top = ticket('A-1', { title: 'Export', progress: { done: 1, total: 2 } })
const child = ticket('A-2', { parent: top, title: 'Encode audio', tags: ['codec'], status: 'review' })
const other = ticket('A-3', { parent: top, title: 'Choose audio format', tags: ['codec'], status: 'done' })
const tickets = [child, top, other, ticket('A-4')]
const questions = [
  { key: 'Q-1', ticketKey: child.key, blocking: true, status: 'open' },
  { key: 'Q-2', ticketKey: top.key, blocking: false, status: 'open' },
] as Question[]

test('columns keep only top-level tickets in board order with combined question signs', () => {
  const { visible } = boardRows(tickets, questions, '', '')
  assert.deepEqual(visible, [top, tickets[3]])
  assert.deepEqual(
    visible.map((t) => t.status),
    ['todo', 'todo'],
  )
  const signs = openQuestionsByTicket(questions, new Map(tickets.map((t) => [t.key, t])))
  assert.deepEqual([...signs], [[top.key, { count: 2, blocking: true }]])
})

test('child tags, keys and titles find their parent once and preserve linked questions', () => {
  for (const [tag, search] of [
    ['codec', 'audio'],
    ['', 'a-3'],
    ['', 'CODEC'],
    ['', 'export'],
    ['codec', ''],
  ]) {
    const { visible, related } = boardRows(tickets, questions, tag, search)
    assert.deepEqual(visible, [top])
    assert.deepEqual(related, questions)
  }
  assert.deepEqual(boardRows(tickets, questions, 'other', 'audio').visible, [])
})

test('one problem sign on a parent, with both original tickets in Delivery', () => {
  const first = ticket(child.key, { ...child, delivery: { state: 'failed' } as TicketSummary['delivery'] })
  const second = ticket(other.key, { ...other, delivery: { state: 'uncertain' } as TicketSummary['delivery'] })
  const result = boardRows([top, first, second], [], '', '')
  assert.equal(result.visible.length, 1)
  assert.ok(result.visible[0].delivery)
  assert.deepEqual(result.issues, [first, second])
  assert.equal(top.delivery, undefined)
})

test('crossing Done updates only the parent progress, once, in both directions', () => {
  const board = { projects: [], tickets } as unknown as BoardState
  const done = movedBoard(board, { ...child, status: 'done' })
  const progress = (b: BoardState) => b.tickets.find((t) => t.key === top.key)!.progress
  assert.deepEqual(progress(board), { done: 1, total: 2 })
  assert.deepEqual(progress(done), { done: 2, total: 2 })
  assert.deepEqual(progress(movedBoard(done, { ...child, status: 'done' })), { done: 2, total: 2 })
  assert.deepEqual(progress(movedBoard(done, child)), { done: 1, total: 2 })
  assert.equal(done.projects, board.projects)
})

test('parent search excludes the ticket itself, sub-tickets, archives and other projects', () => {
  const candidates = [...tickets, ticket('B-1', { projectId: 'B' }), ticket('A-6', { archivedAt: '2026-01-01' })]
  assert.deepEqual(parentChoices(candidates, tickets[3], ''), [top])
  assert.deepEqual(parentChoices(candidates, child, 'export'), [])
  assert.deepEqual(parentChoices(candidates, top, ''), [])
  assert.deepEqual(parentChoices(candidates, child, 'a-4'), [tickets[3]])
  assert.equal(routePath('/new', '?parent=a-1'), '/new?parent=A-1')
})

test('delete confirmation covers only the same sub-ticket keys, including same-count replacements', () => {
  assert.ok(sameSubtickets([], []))
  assert.ok(sameSubtickets([other, child], [child, other]))
  assert.ok(!sameSubtickets([], [child]))
  assert.ok(!sameSubtickets([child, other], [child]))
  assert.ok(!sameSubtickets([child], [other]))
})

test('pinned notices follow the project, family tag and search even after the question disappears', () => {
  const prior = { ...questions[0], projectId: 'A' }
  const matches = (project: string, tag: string, search: string) =>
    boardRows(tickets, [], tag, search, project).matchesQuestion(prior)
  assert.ok(matches('A', 'codec', 'audio'))
  assert.ok(matches('', '', 'export'))
  assert.ok(!matches('B', '', ''))
  assert.ok(!matches('A', 'other', ''))
  assert.ok(!matches('', '', 'A-4'))
})
