import assert from 'node:assert/strict'
import { test } from 'node:test'
import type {
  BoardState,
  EditTicketBody,
  Project,
  Question,
  SubProject,
  TicketDetail,
  TicketSummary,
} from '../src/shared/types.ts'
import { blankContent, createRequest, editBaseline, saveEdit } from '../web/forms.ts'
import {
  boardRows,
  chatStatus,
  chatWait,
  filter,
  firstWithoutChat,
  keepOrder,
  movedBoard,
  partOf,
  tagsOf,
  waitingForChat,
  withCreatedPart,
} from '../web/logic.ts'

const thread = { id: 'editor-chat', link: null, title: null }
const editor: SubProject = {
  id: 1,
  name: 'Editor',
  responsibility: 'Edit recordings',
  folders: [],
  orchestrator: thread,
  chatStart: null,
  inactiveOrchestrator: null,
  dispatcher: { ...thread, id: 'dispatcher', lost: null, hasHandedOver: true },
  counts: { todo: 1, in_progress: 0, review: 0, done: 0, backlog: 0 },
}
const player = { ...editor, id: 2, name: 'Player', orchestrator: null, dispatcher: null }
const project: Project = {
  ...player,
  prefix: 'A',
  title: 'Audio',
  root: '/demo/audio',
  icon: null,
  hidden: false,
  lastUsedAt: null,
  id: 'audio',
  label: 'Audio',
  subProjects: [editor, player],
  counts: { ...editor.counts, todo: 3 },
}
const pending = { id: 8, state: 'pending', reason: 'no_orchestrator', error: null } as const
function ticket(key: string, part: SubProject | null, tags: string[], parent?: string) {
  return {
    key,
    projectId: project.id,
    subProject: part,
    tags,
    title: key,
    delivery: pending,
    status: 'todo',
    priority: 'medium',
    position: 0,
    parent: parent ? { key: parent } : null,
  } as TicketSummary
}
const main = ticket('A-1', null, ['main'])
const first = ticket('A-2', editor, ['loop'])
const child = ticket('A-3', editor, ['snap'], first.key)
const other = ticket('A-4', player, ['play'])
const all = [main, first, child, other]

test('a sub-project scopes tags, family search, delivery issues and waiting counts', () => {
  const part = filter(all, project.id, '', editor)
  assert.deepEqual(tagsOf(part), ['loop', 'snap'])
  const rows = boardRows(all, [], 'snap', 'a-3', project.id, { part: editor })
  assert.deepEqual(rows.visible, [first])
  assert.deepEqual(rows.issues, [first, child])
  assert.deepEqual(boardRows(all, [], '', 'play', project.id, { part: editor }).visible, [])
  assert.equal(waitingForChat(all, project.id, editor), 2)
  assert.equal(waitingForChat(all, project.id), 1)
  assert.equal(waitingForChat(all, 'other', editor), 0)
})

test('the ticket decides first, then a registered chat or dispatcher, otherwise the main part', () => {
  function ask(ticketKey: string | null, id?: string) {
    return { projectId: project.id, ticketKey, thread: id ? { ...thread, id } : null } as Question
  }
  const own = [ask(first.key), ask(child.key, 'other'), ask(null, thread.id), ask(null, 'dispatcher')]
  const questions = [
    ...own,
    ask(other.key, thread.id),
    ask(null),
    ask(null, 'worker'),
    { ...ask(null, thread.id), projectId: 'other' },
  ]
  const tickets = filter(all, project.id, '', editor)
  assert.deepEqual(boardRows(tickets, questions, '', '', project.id, { part: editor }).related, own)
  assert.deepEqual(boardRows(tickets, questions, 'snap', '', project.id, { part: editor }).related, own.slice(0, 2))
  assert.equal(boardRows(all, questions, '', '', project.id).related.length, questions.length - 1)
})

test('moves update only the affected counts and keep sub-tickets with the parent', () => {
  const board = { projects: [project], tickets: all } as BoardState
  const moved = movedBoard(board, { ...first, status: 'in_progress' })
  assert.equal(moved.projects[0].counts.in_progress, 1)
  assert.equal(moved.projects[0].subProjects[0].counts.in_progress, 1)
  assert.equal(moved.projects[0].subProjects[1], player)
  assert.equal(editor.counts.in_progress, 0)
  const changed = movedBoard(board, { ...first, subProject: player })
  assert.deepEqual(
    changed.projects[0].subProjects.map((p) => p.counts.todo),
    [0, 2],
  )
  assert.equal(changed.projects[0].counts.todo, 3)
  assert.equal(changed.tickets.find((t) => t.key === child.key)?.subProject?.id, player.id)
  assert.equal(movedBoard(board, { ...child, status: 'done' }).projects, board.projects)
})

test('a live chat anywhere puts the project above the divider', () => {
  const quiet = { ...project, id: 'quiet', subProjects: [player] }
  const list = keepOrder([quiet, project], [quiet.id, project.id])
  assert.deepEqual(list, [project, quiet])
  assert.equal(firstWithoutChat(list), 1)
  assert.equal(firstWithoutChat([{ ...project, subProjects: [player] }, quiet]), -1)
})

test('pending starts and settled chats are neutral, a handover is not a lost dispatcher', () => {
  assert.equal(chatStatus(editor), '')
  const settled = { ...player, inactiveOrchestrator: { ...thread, reason: 'settled' as const } }
  assert.equal(chatStatus(settled), 'Chat settled')
  assert.equal(chatStatus({ ...settled, chatStart: 'failed' }), 'Chat start failed')
  const starting = { ...project, chatStart: 'starting' as const }
  assert.equal(chatWait(pending, starting, player.id), 'Starting chat…')
  assert.deepEqual(boardRows([other], [], '', '', project.id, { part: player, projects: [starting] }).issues, [])
  assert.deepEqual(boardRows([other], [], '', '', project.id, { part: player, projects: [project] }).issues, [other])
})

test('a renamed part resolves by id, a deleted one falls back to the whole project', () => {
  const renamed = { ...project, subProjects: [{ ...editor, name: 'Cut' }] }
  assert.equal(partOf(renamed, editor.id)?.name, 'Cut')
  assert.equal(partOf(renamed, player.id), undefined)
  assert.deepEqual(filter(all, project.id, '', partOf(renamed, player.id)), all)
})

test('create sends only the selected part of a top-level ticket in the same project', () => {
  const draft = { ...blankContent(project.id), title: 'Snap', subProjectId: editor.id }
  function body(id: string, parent?: string) {
    const intent = createRequest(draft, id, parent, [], false, 'client')
    assert.ok('request' in intent)
    return intent.request
  }
  assert.equal(body(project.id).subProjectId, editor.id)
  assert.ok(!('subProjectId' in body(project.id, 'A-1')))
  assert.ok(!('subProjectId' in body('other')))
})

test('an edit sends only a changed membership, including explicit null, and checks for conflicts', async () => {
  const original: TicketDetail = {
    ...first,
    description: '',
    media: [],
    subtickets: [],
    comments: [],
    docs: [],
    commits: [],
    questions: [],
  }
  const patches: EditTicketBody[] = []
  let live = original
  const client = {
    ticket: async () => live,
    edit: async (_key: string, body: EditTicketBody) => {
      patches.push(body)
      return live
    },
    tags: async () => assert.fail(),
    attach: async () => assert.fail(),
  }
  const edit = (subProjectId?: number) =>
    saveEdit(
      first.key,
      editBaseline(original),
      { ...original, title: 'Change', subProjectId, tagInput: '' },
      [],
      () => false,
      client,
    )
  assert.equal(await edit(player.id), true)
  assert.equal(await edit(), true)
  live = { ...original, subProject: player }
  assert.equal(await edit(editor.id), true)
  assert.equal(await edit(), false)
  live = { ...original, parent: { key: 'A-5', title: 'Group' } }
  assert.equal(await edit(player.id), true)
  assert.deepEqual(patches, [
    { title: 'Change', subProjectId: player.id },
    { title: 'Change', subProjectId: null },
    { title: 'Change' },
    { title: 'Change' },
  ])
})

test('creation can precede the board refresh and never replaces a newer chat', () => {
  const initial = { projects: [{ ...project, subProjects: [player] }], tickets: [] } as unknown as BoardState
  const created = withCreatedPart(initial, project.id, editor)
  assert.deepEqual(created.projects[0].subProjects, [editor, player])
  const late = { ...editor, orchestrator: null, chatStart: 'starting' as const }
  assert.equal(withCreatedPart(created, project.id, late), created)
  assert.deepEqual(initial.projects[0].subProjects, [player])
})
