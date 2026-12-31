import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  archivePages,
  openQuestions,
  openQuestionsByTicket,
  ticketQueue,
  shouldLoadDoc,
  filter,
  firstWithoutChat,
  keepOrder,
  groups,
  place,
  movedBoard,
  deliveryIssue,
  currentRequest,
  routePath,
  visibleOnBoard,
  shouldUploadPaste,
} from '../web/logic.ts'
import type {
  ArchiveQuery,
  BoardState,
  Priority,
  Project,
  Question,
  Status,
  TicketSummary,
} from '../src/shared/types.ts'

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
  assert.equal(deliveryIssue({ ...pending, reason: 'no_dispatcher' }), 'Dispatcher lost')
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
  const done = { projectId: 'gone', status: 'done' } as const
  const elsewhere = { projectId: 'other', status: 'todo' } as const
  const gone = { id: 'gone', hidden: true }
  assert.equal(visibleOnBoard(gone, []), false)
  assert.equal(visibleOnBoard(gone, [done, elsewhere]), false)
  assert.equal(visibleOnBoard({ ...gone, hidden: false }, [done]), true)
  assert.equal(visibleOnBoard(gone, [done, { ...done, status: 'review' }]), true)
})

test('doc reloads follow its parent ticket, unscoped ticket events and reconnects', () => {
  assert.equal(shouldLoadDoc('A-1'), true)
  assert.equal(shouldLoadDoc(undefined, { topics: ['tickets'], ticketKeys: ['B-1'] }), true)
  assert.equal(shouldLoadDoc(undefined, { topics: ['questions'] }), false)
  assert.equal(shouldLoadDoc('A-1', { topics: ['tickets'] }), true)
  assert.equal(shouldLoadDoc('A-1', { topics: ['tickets'], ticketKeys: [] }), true)
  assert.equal(shouldLoadDoc('A-1', { topics: ['tickets'], ticketKeys: ['B-1', 'A-1'] }), true)
  assert.equal(shouldLoadDoc('A-1', { topics: ['tickets'], ticketKeys: ['B-1'] }), false)
  assert.equal(shouldLoadDoc('A-1', { topics: ['questions'] }), false)
})

function archiveFixture() {
  const items = Array.from({ length: 64 }, (_, i) => ({ ...tickets[0], key: 'A-' + (i + 1) }))
  const cursors: (string | undefined)[] = []
  const fetchPage = async ({ before, tag }: ArchiveQuery) => {
    assert.equal(tag, 'red')
    cursors.push(before)
    const start = before ? items.findIndex((t) => t.key === before) + 1 : 0
    return items.slice(start, start + 50)
  }
  return { items, cursors, fetchPage }
}

test('archive appends a page with the last visible key and keeps its filters', async () => {
  const { items, cursors, fetchPage } = archiveFixture()
  const first = await archivePages(fetchPage, { tag: 'red' }, [], false)
  assert.equal(first.more, true)
  const result = await archivePages(fetchPage, { tag: 'red' }, first.items, true)
  assert.deepEqual(cursors, [undefined, 'A-50'])
  assert.deepEqual(result, { items, more: false })
  assert.equal(first.items.length, 50)
})

test('archive refresh reloads both visible pages', async () => {
  const { items, cursors, fetchPage } = archiveFixture()
  const previous = [...items]
  items[60] = { ...items[60], title: 'New' }
  const result = await archivePages(fetchPage, { tag: 'red' }, previous, false)
  assert.deepEqual(result, { items, more: false })
  assert.deepEqual(cursors, [undefined, 'A-50'])
})

test('archive refresh uses the shifted boundary after restoring the old cursor', async () => {
  const { items, cursors, fetchPage } = archiveFixture()
  const previous = [...items]
  items.splice(49, 1)
  const result = await archivePages(fetchPage, { tag: 'red' }, previous, false)
  assert.deepEqual(result, { items, more: false })
  assert.deepEqual(cursors, [undefined, 'A-51'])
})

test('a confirmed move uses the server position and updates project counts without changing the prior snapshot', () => {
  const initial = {
    projects: [{ id: 'A', counts: { review: 1, todo: 2 } }],
    tickets: tickets
      .slice(0, 3)
      .map((t, i) => ({ ...t, projectId: 'A', position: i, status: i === 0 ? 'review' : 'todo' })),
  } as BoardState
  const moved = { ...initial.tickets[0], position: 1.5, status: 'todo' as const }
  const board = movedBoard(initial, moved)
  assert.deepEqual(
    board.tickets.map((t) => t.key),
    ['B-1', 'A-1', 'A-2'],
  )
  assert.deepEqual(board.projects[0].counts, { review: 0, todo: 3 })
  assert.deepEqual(initial.projects[0].counts, { review: 1, todo: 2 })
  assert.equal(initial.tickets[0].status, 'review')
  assert.equal(board.tickets[0], initial.tickets[1])
  assert.deepEqual(
    movedBoard(board, moved, 'B-1').tickets.map((t) => t.key),
    ['A-1', 'B-1', 'A-2'],
  )
  assert.deepEqual(
    movedBoard(board, moved, null).tickets.map((t) => t.key),
    ['B-1', 'A-2', 'A-1'],
  )
  assert.equal(movedBoard(board, { ...moved, key: 'gone' }), board)
})

test('the group without a chat starts after the last project with one, and one group alone has no start', () => {
  const chat = { id: 'chat', link: null, title: 'Chat' }
  const start = (...chats: Project['orchestrator'][]) => firstWithoutChat(chats.map((orchestrator) => ({ orchestrator })))
  assert.equal(start(chat, null), 1)
  assert.equal(start(chat, chat, null, null), 2)
  assert.equal(start(chat, chat), -1)
  assert.equal(start(null, null), -1)
  assert.equal(start(), -1)
})

test('an open list keeps its order, and only a change of the chat moves a project', () => {
  const chat = { id: 'chat', link: null, title: 'Chat' }
  const list = (withChat: string, others: string) => [
    ...[...withChat].map((id) => ({ id, orchestrator: chat })),
    ...[...others].map((id) => ({ id, orchestrator: null })),
  ]
  const kept = (projects: ReturnType<typeof list>, order: string) =>
    keepOrder(projects, [...order]).map(({ id, orchestrator }) => (orchestrator ? id.toUpperCase() : id)).join('')
  assert.equal(kept(list('ab', 'cd'), ''), 'ABcd')
  // Somebody opened b and d.
  assert.equal(kept(list('ba', 'dc'), 'abcd'), 'ABcd')
  // a lost its chat, then c got one.
  assert.equal(kept(list('b', 'dac'), 'abcd'), 'Bacd')
  assert.equal(kept(list('cba', 'd'), 'abcd'), 'ABCd')
  // New ones come last in their group, in the order of the server.
  assert.equal(kept(list('yba', 'xdzc'), 'abcd'), 'ABYcdxz')
  assert.equal(kept(list('b', 'd'), 'abcd'), 'Bd')
  const projects = list('ba', '')
  keepOrder(projects, ['a', 'b'])
  assert.deepEqual(projects.map(({ id }) => id), ['b', 'a'])
})

test('a confirmed move keeps the order of the projects', () => {
  const initial = {
    projects: ['C', 'A', 'B'].map((id) => ({ id, counts: { review: 0, todo: 1 } })),
    tickets: [{ ...tickets[0], position: 0, status: 'todo' }],
  } as BoardState
  const board = movedBoard(initial, { ...initial.tickets[0], status: 'review' })
  assert.deepEqual(
    board.projects.map(({ id, counts }) => [id, counts.review]),
    [
      ['C', 0],
      ['A', 1],
      ['B', 0],
    ],
  )
})

test('a confirmed move stays with the tickets of its priority', () => {
  const item = (key: string, priority: Priority, position: number, status: Status = 'todo') =>
    ({ ...tickets[0], key, priority, position, status, parent: null }) as unknown as TicketSummary
  const initial = {
    projects: [],
    tickets: [
      item('A', 'urgent', 3),
      item('C', 'medium', 1),
      item('D', 'medium', 2),
      item('E', 'low', 0),
      item('M', 'medium', 0, 'review'),
      item('H', 'high', 1, 'review'),
      item('X', 'urgent', 5, 'done'),
      item('Y', 'low', 6, 'done'),
    ],
  } as unknown as BoardState
  const order = (key: string, priority: Priority, position: number, before?: string | null, status: Status = 'todo') =>
    movedBoard(initial, item(key, priority, position, status), before)
      .tickets.filter((t) => t.status === status)
      .map((t) => t.key)
      .join('')
  // The same group, also if the neighbors have new positions.
  assert.equal(order('D', 'medium', 99, 'C'), 'ADCE')
  // A higher group, a lower one and the end.
  assert.equal(order('D', 'medium', 0.5, 'A'), 'ADCE')
  assert.equal(order('C', 'medium', 4, 'E'), 'ADCE')
  assert.equal(order('C', 'medium', 4, null), 'ADCE')
  assert.equal(order('M', 'medium', 0, 'A'), 'AMCDE')
  assert.equal(order('M', 'medium', 4), 'ACDME')
  // An empty group.
  assert.equal(order('H', 'high', 1.5, 'D'), 'AHCDE')
  // In Done all tickets are one group.
  assert.equal(order('M', 'medium', 99, 'Y', 'done'), 'XMY')
  assert.equal(order('E', 'low', 4, 'X', 'done'), 'EXY')
})

test('moving a sub-ticket changes its status without changing project counts', () => {
  const child = { ...tickets[0], parent: { key: 'A-2', title: 'Release' }, status: 'todo' as const }
  const initial = {
    projects: [{ id: 'A', counts: { review: 0, todo: 1 } }],
    tickets: [child],
  } as BoardState
  const moved = movedBoard(initial, { ...child, status: 'review' })
  assert.equal(moved.tickets[0].status, 'review')
  assert.deepEqual(moved.projects[0].counts, { review: 0, todo: 1 })
})

test('only open linked questions count and a blocking question takes priority in either order', () => {
  const open = { ticketKey: 'A-1', blocking: false, status: 'open' } as const
  const blocked = { ...open, blocking: true }
  for (const mixed of [
    [open, blocked],
    [blocked, open],
  ]) {
    const byTicket = openQuestionsByTicket([
      ...mixed,
      { ...open, ticketKey: 'B-1' },
      { ...blocked, ticketKey: 'B-1', status: 'answered' },
      { ...blocked, ticketKey: 'C-1', status: 'withdrawn' },
      { ...blocked, ticketKey: null },
    ])
    assert.deepEqual(
      [...byTicket],
      [
        ['A-1', { count: 2, blocking: true }],
        ['B-1', { count: 1, blocking: false }],
      ],
    )
  }
})

test('open questions show blocking ones first, and a ticket shows only its own from new to old', () => {
  const items = (
    [
      ['Q-9', 'A-1', 'open', false],
      ['Q-10', 'A-1', 'open', false],
      ['Q-4', 'A-1', 'open', true],
      ['Q-11', 'A-1', 'answered', true],
      ['Q-12', 'A-1', 'withdrawn', false],
      ['Q-8', 'B-1', 'open', true],
      ['Q-7', null, 'open', false],
    ] as const
  ).map(([key, ticketKey, status, blocking]) => ({ key, ticketKey, status, blocking }) as Question)
  const keys = (list: Question[]) => list.map((q) => q.key)
  assert.deepEqual(keys(openQuestions(items)), ['Q-4', 'Q-8', 'Q-9', 'Q-10', 'Q-7'])
  assert.deepEqual(keys(ticketQueue(items, 'A-1')), ['Q-10', 'Q-9', 'Q-4'])
  assert.equal(items[0].key, 'Q-9')
})
