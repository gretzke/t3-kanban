import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  LIMITS,
  type BoardState,
  type EditTicketBody,
  type Project,
  type Question,
  type SubProject,
  type TicketDetail,
  type TicketSummary,
} from '../src/shared/types.ts'
import { api, Failure, Unreachable } from '../web/api.ts'
import {
  blankContent,
  createRequest,
  editAssignment,
  editBaseline,
  editChoice,
  needsExactRetry,
  partRequest,
  saveEdit,
} from '../web/forms.ts'
import {
  areaName,
  boardChat,
  boardRows,
  canAddPart,
  chatStatus,
  launchFailed,
  chatWait,
  filter,
  firstWithoutChat,
  headerChat,
  launchState,
  keepOrder,
  movedBoard,
  partChats,
  partOf,
  projectChat,
  tagsOf,
  waitingForChat,
  withCreatedPart,
  withProject,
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

test('the board names the area whose chat opens, or the selected area for a new chat', () => {
  const mainChat = { ...thread, id: 'main', link: 'https://example.com/main' }
  const audio = { ...project, orchestrator: mainChat }
  function target(item: Project, selected?: SubProject) {
    const { chat, part } = projectChat(item, selected)
    return [chat?.id ?? null, areaName(item, part)]
  }
  assert.deepEqual(target(audio), ['main', 'Audio'])
  // The missing web link of the editor must not redirect to the main chat.
  assert.deepEqual(target(audio, editor), ['editor-chat', 'Audio / Editor'])
  assert.deepEqual(target(audio, player), ['main', 'Audio'])
  assert.deepEqual(target(project), [null, 'Audio'])
  assert.deepEqual(target(project, player), [null, 'Audio / Player'])

  const settled = { ...player, inactiveOrchestrator: { ...thread, id: 'player', reason: 'settled' as const } }
  const gone = { ...player, inactiveOrchestrator: { ...thread, reason: 'gone' as const } }
  assert.deepEqual(target(audio, settled), ['player', 'Audio / Player'])
  assert.deepEqual(target(audio, gone), ['main', 'Audio'])
  assert.deepEqual(target(project, gone), [null, 'Audio / Player'])
})

test('the board falls back to the chats of the sub-projects', () => {
  const link = { id: 'audio', title: null, link: 'https://example.com/chat' }
  const withChat = (part: SubProject, id: string): SubProject => ({ ...part, orchestrator: { ...link, id } })
  const edit = withChat(editor, 'editor')
  const play = withChat(player, 'player')
  const mixer = { ...player, id: 3, name: 'Mixer' }
  const inEditor = ticket('A-5', edit, [])
  const inPlayer = ticket('A-6', play, [])
  const inMixer = ticket('A-7', mixer, [])
  function target(subProjects: SubProject[], tickets?: TicketSummary[], selected?: SubProject, own?: typeof link) {
    const item = { ...project, orchestrator: own ?? null, subProjects }
    const { chat, part, several } = boardChat(item, selected, tickets)
    return [chat?.id ?? null, areaName(item, part), several]
  }
  const several = [null, 'Audio', true]

  assert.deepEqual(target([edit, play], [main, inPlayer], undefined, link), ['audio', 'Audio', false])
  assert.deepEqual(target([edit, play], [inPlayer], undefined, link), ['audio', 'Audio', false])

  assert.deepEqual(target([edit, play], [inPlayer, inPlayer]), ['player', 'Audio / Player', false])
  assert.deepEqual(target([edit, play], [inEditor, inPlayer]), several)
  assert.deepEqual(target([edit, play], [main, inPlayer]), several)
  assert.deepEqual(target([edit, play], [inPlayer, main]), several)
  assert.deepEqual(target([edit, play, mixer], [inMixer]), several)
  assert.deepEqual(target([edit, play]), several)

  assert.deepEqual(target([edit, player]), ['editor', 'Audio / Editor', false])
  assert.deepEqual(target([edit, player], [other]), ['editor', 'Audio / Editor', false])

  assert.deepEqual(target([player, mixer], [inMixer]), [null, 'Audio', false])
  assert.deepEqual(target([edit, player], undefined, player), [null, 'Audio / Player', false])

  const settled: SubProject = { ...player, inactiveOrchestrator: { ...link, id: 'player', reason: 'settled' } }
  const gone: SubProject = { ...mixer, inactiveOrchestrator: { ...link, reason: 'gone' } }
  const chats = partChats({ ...project, subProjects: [settled, gone, edit] })
  assert.deepEqual(
    chats.map(({ chat, part }) => [chat.id, part.name]),
    [
      ['player', 'Player'],
      ['editor', 'Editor'],
    ],
  )
  assert.deepEqual(target([settled, gone]), ['player', 'Audio / Player', false])

  // A missing web link must not redirect to another chat.
  const noLink = { ...play, orchestrator: { ...link, id: 'player', link: null } }
  for (const [parts, tickets] of [
    [[noLink, mixer], undefined],
    [[edit, noLink], [inPlayer]],
  ] as const) {
    assert.deepEqual(target([...parts], tickets && [...tickets]), ['player', 'Audio / Player', false])
    assert.equal(boardChat({ ...project, subProjects: [...parts] }, undefined, tickets && [...tickets]).chat?.link, null)
  }
})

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

test('each visible project below the limit can get a sub-project', () => {
  const parts = (length: number) => Array.from({ length }, (_, id) => ({ ...player, id }))
  assert.equal(canAddPart({ hidden: false, subProjects: [] }), true)
  assert.equal(canAddPart({ hidden: false, subProjects: parts(LIMITS.subProjects - 1) }), true)
  assert.equal(canAddPart({ hidden: false, subProjects: parts(LIMITS.subProjects) }), false)
  assert.equal(canAddPart({ hidden: true, subProjects: [] }), false)
  assert.equal(canAddPart({ hidden: true, subProjects: [player] }), false)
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
  assert.equal(chatStatus({ ...settled, chatStart: 'failed' }), 'Launch failed')
  const starting = { ...project, chatStart: 'starting' as const }
  assert.equal(chatWait(pending, starting, player.id), 'Launching…')
  assert.equal(chatWait(pending, starting, editor.id), null)
  assert.deepEqual(boardRows([other], [], '', '', project.id, { part: player, projects: [starting] }).issues, [])
  assert.deepEqual(boardRows([other], [], '', '', project.id, { part: player, projects: [project] }).issues, [other])
})

test('a failed or gone sub-project chat takes precedence over a settled main chat for tickets and answers', () => {
  const settled = { ...thread, reason: 'settled' as const }
  const gone = { ...thread, reason: 'gone' as const }
  const answer = {
    projectId: project.id,
    ticketKey: child.key,
    thread: editor.dispatcher,
    delivery: pending,
  } as Question
  const parent = { ...first, delivery: null }
  const sub = { ...child, delivery: null }
  for (const [part, wait] of [
    [{ ...editor, inactiveOrchestrator: gone }, null],
    [{ ...editor, chatStart: 'failed' }, null],
    [{ ...editor, chatStart: 'starting' }, 'Launching…'],
    [{ ...editor, inactiveOrchestrator: settled }, 'Chat settled'],
    [{ ...editor }, 'Chat settled'],
  ] as const) {
    const owner = {
      ...project,
      inactiveOrchestrator: settled,
      subProjects: [{ ...part, orchestrator: null }],
    }
    assert.equal(chatWait(pending, owner, editor.id), wait)
    const rows = boardRows([parent, sub], [answer], '', '', owner.id, { projects: [owner] })
    assert.deepEqual(rows.issues, wait ? [] : [answer])
    assert.equal(rows.visible[0].delivery, wait ? null : pending)
  }
  const owner = { ...project, inactiveOrchestrator: gone, subProjects: [{ ...player, inactiveOrchestrator: settled }] }
  assert.equal(chatWait(pending, owner, player.id), 'Chat settled')
})

test('answer issues follow the asker even when copied onto a ticket in another area', () => {
  const settled = { ...thread, reason: 'settled' as const }
  const area = { ...editor, orchestrator: null, inactiveOrchestrator: settled }
  const owner = { ...project, subProjects: [area, player] }
  const answer = {
    projectId: project.id,
    ticketKey: child.key,
    thread: { ...thread, id: 'worker' },
    delivery: { ...pending, id: 9 },
  } as Question
  const rows = boardRows([first, child], [answer], '', '', owner.id, { projects: [owner] })
  assert.deepEqual(rows.issues, [answer])
  assert.equal(rows.visible[0].delivery, answer.delivery)
  assert.equal(rows.cardWait(rows.visible[0]), null)

  const quiet = { ...answer, ticketKey: other.key, thread }
  const moved = boardRows([{ ...other, delivery: null }], [quiet], '', '', owner.id, { projects: [owner] })
  assert.deepEqual(moved.issues, [])
  assert.equal(moved.visible[0].delivery, null)
})

test('a refused exact retry frees the next sub-project creation to use a new clientId', () => {
  const data = { name: 'Editor', responsibility: 'Edit recordings' }
  const first = partRequest(data)
  const retry = partRequest(data, needsExactRetry(new TypeError('Lost response')) ? first : undefined)
  assert.equal(retry, first)
  const next = partRequest(data, needsExactRetry(new Failure(404), true) ? retry : undefined)
  assert.notEqual(next.clientId, first.clientId)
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

const detail: TicketDetail = {
  ...first,
  description: '',
  media: [],
  subtickets: [],
  comments: [],
  docs: [],
  commits: [],
  questions: [],
}

test('an edit sends only a changed membership, including explicit null, and checks for conflicts', async () => {
  const original = detail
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
  const edit = (subProjectId?: number | null) =>
    saveEdit(
      first.key,
      editBaseline(original),
      { ...original, title: 'Change', subProjectId, tagInput: '' },
      [],
      () => false,
      client,
    )
  assert.equal(await edit(player.id), true)
  assert.equal(await edit(null), true)
  live = { ...original, subProject: player }
  assert.equal(await edit(), true)
  assert.equal(await edit(null), false)
  live = { ...original, archivedAt: '2027-01-01' }
  assert.equal(await edit(player.id), true)
  live = { ...original, parent: { key: 'A-5', title: 'Group' } }
  assert.equal(await edit(player.id), true)
  assert.deepEqual(patches, [
    { title: 'Change', subProjectId: player.id },
    { title: 'Change', subProjectId: null },
    { title: 'Change' },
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

test('a confirmed move can be undone after a tag failure before the ticket refreshes', async () => {
  const base = editBaseline(detail)
  let live = detail
  const client = {
    ticket: async () => live,
    edit: async (_key: string, patch: EditTicketBody) => {
      live = { ...live, subProject: partOf(project, patch.subProjectId ?? undefined) ?? null }
      return live
    },
    tags: async () => {
      throw new Failure(400)
    },
    attach: async () => assert.fail(),
  }
  const save = (id: number, tagInput: string) =>
    saveEdit(
      detail.key,
      base,
      { ...detail, tagInput, subProjectId: editChoice(base, editor.id, id) },
      [],
      () => assert.fail('own move'),
      client,
    )
  assert.equal(editChoice(base, editor.id, editor.id), undefined)
  await assert.rejects(save(player.id, 'new'), Failure)
  assert.equal(live.subProject?.id, player.id)
  await save(editor.id, '')
  assert.equal(live.subProject?.id, editor.id)
})

test('an untouched edit follows a ticket move during the read and sends only the title', async () => {
  const item = detail
  const base = editBaseline(item)
  const read = Promise.withResolvers<TicketDetail>()
  const patches: EditTicketBody[] = []
  const moved = { ...item, subProject: player }
  const choice = editAssignment(project, item)
  const save = saveEdit(
    item.key,
    base,
    { ...item, title: 'Cut', tagInput: '', subProjectId: choice.subProjectId },
    [],
    () => assert.fail('no conflict'),
    {
      ticket: () => read.promise,
      edit: async (_key, body) => {
        patches.push(body)
        return moved
      },
      tags: async () => assert.fail(),
      attach: async () => assert.fail(),
    },
  )
  assert.deepEqual(editAssignment(project, moved), { part: player, subProjectId: undefined })
  read.resolve(moved)
  assert.ok(await save)
  assert.deepEqual(patches, [{ title: 'Cut' }])
})

test('deleting a choice after an uncertain edit leaves other fields editable', async () => {
  const item = detail
  const base = editBaseline(item)
  const patches: EditTicketBody[] = []
  const save = (owner: Project) => {
    const { subProjectId } = editAssignment(owner, item, player.id)
    return saveEdit(
      item.key,
      base,
      { ...item, title: 'Cut', tagInput: '', subProjectId },
      [],
      () => assert.fail('no conflict'),
      {
        ticket: async () => item,
        edit: async (_key, body) => {
          patches.push(body)
          if (patches.length === 1) throw new TypeError('Lost response')
          return item
        },
        tags: async () => assert.fail(),
        attach: async () => assert.fail(),
      },
    )
  }
  await assert.rejects(save(project), TypeError)
  const after = { ...project, subProjects: [editor] }
  assert.deepEqual(editAssignment(after, item, player.id), { part: editor, subProjectId: undefined })
  assert.ok(await save(after))
  assert.deepEqual(patches, [{ title: 'Cut', subProjectId: player.id }, { title: 'Cut' }])
})

test('the launch strip is empty without an order and offers retry only in a visible project', () => {
  const launching = { ...player, chatStart: 'starting' as const }
  const failed = { ...player, chatStart: 'failed' as const }
  assert.equal(launchState(editor, false), null)
  assert.equal(launchState(player, false), null)
  assert.equal(chatStatus(launching), 'Launching…')
  assert.deepEqual(launchState(launching, false), { icon: 'clock', text: 'Launching…', retry: false })
  assert.deepEqual(launchState(failed, false), { icon: 'failed', text: 'Launch failed', retry: true })
  assert.deepEqual(launchState(failed, true), { icon: 'failed', text: 'Launch failed', retry: false })
})

test('a reopened orchestrator hides an earlier launch failure', () => {
  const reopened = { ...editor, chatStart: 'failed' as const }
  assert.equal(launchFailed(reopened), false)
  assert.deepEqual([chatStatus(reopened), launchState(reopened, false)], ['', null])
})

test('only the header follows the launch when a different chat is available', () => {
  const item = { ...project, orchestrator: thread }
  const part = { ...player, chatStart: 'starting' as const }
  assert.deepEqual(headerChat(item, part), { chat: null, part, several: false })
  assert.equal(boardChat(item, part).chat, thread)
  assert.equal(headerChat(item, player).chat, thread)
  const starting = { ...project, chatStart: 'starting' as const }
  assert.equal(boardChat(starting).chat, thread)
  assert.equal(headerChat(starting).chat, null)
})

test('a launch response keeps unrelated changes and cannot replace a newer launch state or registration', () => {
  const answer = { ...project, subProjects: [editor, { ...player, chatStart: 'starting' as const }] }
  const newer = { ...project, title: 'Updated', subProjects: [{ ...editor, name: 'Mix' }, player] }
  const board = { projects: [newer], tickets: all } as BoardState
  const result = withProject(board, answer, project, player.id)
  assert.deepEqual(result.projects[0], { ...newer, subProjects: [newer.subProjects[0], answer.subProjects[1]] })
  assert.equal(result.tickets, all)
  const failed = { ...board, projects: [{ ...newer, subProjects: [{ ...player, chatStart: 'failed' as const }] }] }
  assert.equal(withProject(failed, answer, project, player.id), failed)
  const registered = { ...board, projects: [{ ...newer, orchestrator: thread }] }
  assert.equal(withProject(registered, { ...project, chatStart: 'starting' }, project), registered)
  const removed = { ...board, projects: [{ ...newer, subProjects: [] }] }
  assert.equal(withProject(removed, answer, project, player.id), removed)
})

test('launch opens the requested board without waiting for refresh and respects navigation and live updates', async (t) => {
  const location = { pathname: '/t/A-1', search: '' }
  const confirmations: string[] = []
  const browser = {
    location,
    history: { pushState: (_state: unknown, _title: string, url: string) => (location.pathname = url) },
    window: { scrollTo: () => {} },
    confirm: (question: string) => confirmations.push(question) > 0,
  }
  for (const [name, value] of Object.entries(browser)) {
    const own = Object.getOwnPropertyDescriptor(globalThis, name)
    Object.defineProperty(globalThis, name, { value, configurable: true })
    t.after(() => {
      if (own) Object.defineProperty(globalThis, name, own)
      else Reflect.deleteProperty(globalThis, name)
    })
  }
  const { board, boardSearch, projectSheet, path, subProject, focusChat, setBoardView } = await import('../web/state.ts')
  const { launch } = await import('../web/launch.ts')
  const held = () => new Promise<never>(() => {})
  const refresh = t.mock.method(api, 'state', held)
  t.mock.method(api, 'settings', held)
  t.mock.method(api, 'questions', held)
  t.mock.method(api, 'opened', async () => {})
  const request = t.mock.method(api, 'startChat', async () => ({
    ...project, subProjects: [editor, { ...player, chatStart: 'starting' as const }],
  }))
  const initial = { projects: [project], tickets: all } as BoardState
  board.value = initial
  boardSearch.value = 'audio'
  const target = { projectId: project.id, subProjectId: player.id }
  projectSheet.value = target
  const good = launch(project, player)
  board.value = { ...initial, tickets: [] }
  await good
  assert.deepEqual(confirmations, ['Launch an orchestrator with full access for Audio / Player?'])
  assert.deepEqual(request.mock.calls[0].arguments, [project.id, player.id])
  assert.equal(path.value, '/')
  assert.equal(boardSearch.value, '')
  assert.equal(projectSheet.value, null)
  assert.equal(subProject.value?.chatStart, 'starting')
  assert.deepEqual(board.value.tickets, [])
  assert.equal(focusChat.value, true)
  assert.equal(refresh.mock.callCount(), 1)

  setBoardView('')
  board.value = initial
  projectSheet.value = target
  const late = launch(project, player)
  const registered = { ...initial, projects: [{ ...project, subProjects: [editor, { ...player, orchestrator: thread }] }] }
  board.value = registered
  projectSheet.value = { projectId: project.id }
  await late
  assert.equal(refresh.mock.callCount(), 2)
  assert.equal(board.value, registered)
  assert.deepEqual(projectSheet.value, { projectId: project.id })
  assert.equal(focusChat.value, false)

  projectSheet.value = target
  request.mock.mockImplementationOnce(async () => {
    throw new Failure(409)
  })
  await assert.rejects(launch(project, player), { status: 409 })
  assert.equal(projectSheet.value, target)
  assert.equal(refresh.mock.callCount(), 3)
  request.mock.mockImplementationOnce(async () => {
    throw new Unreachable('lost response')
  })
  await assert.rejects(launch(project, player), Unreachable)
  assert.equal(projectSheet.value, target)
  assert.equal(refresh.mock.callCount(), 4)

  projectSheet.value = null
  board.value = initial
  boardSearch.value = 'keep this search'
  await launch(project, player)
  assert.equal(board.value.projects[0].subProjects[1].chatStart, 'starting')
  assert.equal(boardSearch.value, 'keep this search')
  assert.equal(focusChat.value, false)

  board.value = initial
  setBoardView(project.id, player.id)
  const retry = launch(project, player)
  setBoardView(project.id, editor.id)
  await retry
  assert.equal(focusChat.value, false)

  board.value = initial
  setBoardView(project.id, player.id)
  await launch(project, player)
  assert.equal(focusChat.value, true)
})

test('the launch request has a time limit', async (t) => {
  const controller = new AbortController()
  const limit = t.mock.method(AbortSignal, 'timeout', () => controller.signal)
  const sent = t.mock.method(globalThis, 'fetch', async () => Response.json(project))
  await api.startChat(project.id)
  assert.equal(limit.mock.callCount(), 1)
  assert.equal(sent.mock.calls[0].arguments[1]?.signal, controller.signal)
})
