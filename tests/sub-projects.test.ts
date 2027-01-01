import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { Draft, FolderList, OrchestratorInfo, Project, ProjectThread, SubProject, TicketSummary } from '../src/shared/types.ts'
import { runCli } from './cli-runner.ts'
import { addDispatcherThread, DISPATCHER } from './dispatcher-app.ts'
import { Board, CHAT, DEMO, errorOf, GARDEN, settle, waitFor, type Response } from './harness.ts'

/** Sub-projects through the routes and the command of a real server. */

const CHATS = [CHAT, DISPATCHER, 'second', 'third', 'gardener', 'worker']

/** A project with an orchestrator chat, and other threads. */
async function openBoard(t: TestContext, hasDispatcher = false, allowStart = false): Promise<Board> {
  const board = await Board.create(t, { allowStart })
  board.t3.behave({ turn: { status: 'completed' } })
  await board.registerChat()
  for (const id of ['second', 'third']) board.t3.addThread({ id, projectId: DEMO, title: id })
  board.t3.addThread({ id: 'gardener', projectId: GARDEN, title: 'gardener' })
  board.t3.agents.add({ id: 'worker', parent: CHAT })
  board.t3.addThread({ id: 'worker', projectId: DEMO, title: 'worker', delegated: true, unknown: true })
  if (hasDispatcher) {
    addDispatcherThread(board.t3)
    await board.agent(DISPATCHER, 'POST', '/agent/dispatcher', {})
  }
  return board
}

const project = async (board: Board): Promise<Project> => (await board.state()).projects.find(({ id }) => id === DEMO)!
const create = (board: Board, fields: object): Promise<Response> =>
  board.webRaw('POST', `/api/projects/${DEMO}/sub-projects`, { clientId: crypto.randomUUID(), chat: null, ...fields })
const createWeb = (board: Board, fields: object = {}): Promise<SubProject> =>
  board.web('POST', `/api/projects/${DEMO}/sub-projects`, {
    clientId: crypto.randomUUID(),
    name: 'Web',
    responsibility: 'All pages',
    chat: null,
    ...fields,
  })
const register = (board: Board, thread: string, body: object, name = 'DEMO') =>
  board.agentRaw(thread, 'POST', '/agent/orchestrator', body, name)
/** The first line of each message of each thread. */
const firstLines = (board: Board) =>
  Object.fromEntries(CHATS.map((id) => [id, board.t3.messages(id).map((text) => text.split('\n')[0]!)] as const).filter(([, texts]) => texts.length > 0))
const refused = (response: Response) => [response.status, errorOf(response).message]

test('an existing chat registers for a new sub-project, and the main part stays as it is', async (t) => {
  const board = await openBoard(t, true)
  board.t3.setPending(DISPATCHER, true)
  const { key } = await board.createTicket('For main')
  const ask = { userAsked: true, subProject: 'Web', responsibility: 'All pages', folders: [] }
  const response = await register(board, 'second', ask)
  assert.equal(response.status, 200, response.body.toString())
  const info = JSON.parse(response.body.toString()) as OrchestratorInfo
  assert.deepEqual([info.subProject!.name, info.orchestrator!.id, info.isThisThread], ['Web', 'second', true])
  const after = await project(board)
  assert.deepEqual([after.orchestrator!.id, after.dispatcher!.id], [CHAT, DISPATCHER])
  assert.deepEqual(after.subProjects.map(({ name, orchestrator, chatStart }) => [name, orchestrator!.id, chatStart]), [['Web', 'second', null]])

  // The same chat again changes nothing, whatever it says.
  for (const body of [{}, ask, { userAsked: true, replace: true, subProject: 'web' }]) {
    const again = await register(board, 'second', { subProject: 'Web', ...body })
    assert.equal(again.status, 200)
  }
  board.t3.setPending(DISPATCHER, false)
  await waitFor('the messages', () => board.t3.messages(DISPATCHER).length === 2)
  await settle()
  assert.deepEqual(firstLines(board), { [DISPATCHER]: ['New on the kanban board of Demo.', 'Demo has a new sub-project: Web'] })
  const [ticket, news] = board.t3.messages(DISPATCHER)
  assert.ok(ticket!.includes(`- ${key} For main`))
  assert.equal(
    news!.replace(/kb-[0-9a-f]{12}$/, 'REF'),
    `Demo has a new sub-project: Web

Responsible for: All pages
Orchestrator chat: https://app.example.com/threads/second

If the responsibility is not exact, change it with \`${board.home}/bin/kanban sub-project edit Web --responsible-for TEXT\`, and add folders with \`--folder PATH\`. Read the open tickets with \`${board.home}/bin/kanban list\`, and give each one that belongs to Web to it with \`${board.home}/bin/kanban edit KEY --sub-project Web\`.

The kanban board sent this message once for this sub-project.
Do the work and update the board. Then end the turn with one short sentence. The user does not read it.
Reference: REF`,
  )
})

test('a registration that is refused leaves nothing', async (t) => {
  const board = await openBoard(t)
  const ask = { userAsked: true, subProject: 'Web', responsibility: 'All pages' }
  assert.deepEqual(refused(await register(board, CHAT, ask)), [409, 'This chat is already the orchestrator chat of Demo.'])
  assert.equal((await register(board, 'gardener', ask)).status, 400)
  assert.equal((await register(board, 'worker', ask)).status, 403)
  assert.equal((await register(board, 'second', { ...ask, userAsked: false })).status, 403)
  assert.deepEqual(refused(await register(board, 'second', { ...ask, responsibility: undefined })), [
    400,
    'Say what the sub-project is responsible for, or add a folder.',
  ])
  assert.equal((await register(board, 'second', { ...ask, subProject: 'none' })).status, 400)
  assert.deepEqual((await project(board)).subProjects, [])

  // One that exists causes no message to main.
  await createWeb(board, { responsibility: 'All pages' })
  await waitFor('the news', () => board.t3.messages(CHAT).length === 1)
  assert.deepEqual(refused(await register(board, 'second', ask)), [
    409,
    'Web exists already. Use "kanban sub-project edit" to change it.',
  ])
  assert.equal((await register(board, 'second', { userAsked: true, subProject: 'WEB' })).status, 200)
  const other = await register(board, 'third', { userAsked: true, subProject: 'Web' })
  assert.match(errorOf(other).message, /^Demo \/ Web already has an orchestrator chat: /)
  assert.deepEqual(refused(await register(board, 'second', { userAsked: true, replace: true })), [
    409,
    'This chat is already the orchestrator chat of Demo / Web.',
  ])
  assert.equal((await register(board, 'third', { userAsked: true, subProject: 'Web', replace: true })).status, 200)
  const { orchestrator, subProjects } = await project(board)
  assert.deepEqual([orchestrator!.id, subProjects[0]!.orchestrator!.id], [CHAT, 'third'])
  await settle()
  assert.deepEqual(firstLines(board), { [CHAT]: ['Demo has a new sub-project: Web'] })
})

test('only an orchestrator that the user asked creates a sub-project', async (t) => {
  const board = await openBoard(t, true)
  const body = { name: 'Web', responsibility: 'All pages', chat: null, userAsked: true }
  const attempt = (thread: string | null, fields: object = {}) => board.agentRaw(thread, 'POST', '/agent/sub-projects', { ...body, ...fields })
  const FORBIDDEN =
    'Only the user or an orchestrator that the user asked can create a sub-project. Nothing changed. ' +
    'Use --user-asked only if the user said it.'
  for (const [thread, fields] of [
    [CHAT, { userAsked: false }],
    [DISPATCHER, { userAsked: false }],
    ['second', {}],
    ['worker', {}],
    ['gardener', {}],
    [null, {}],
  ] as const) {
    assert.deepEqual(refused(await attempt(thread, fields)), [403, FORBIDDEN], String(thread))
  }
  assert.equal((await attempt(CHAT, { chat: { threadId: 'second' } })).status, 400)
  assert.deepEqual((await project(board)).subProjects, [])

  assert.equal((await attempt(CHAT)).status, 201)
  assert.equal((await attempt(DISPATCHER, { name: 'Api' })).status, 201)
  await register(board, 'second', { userAsked: true, subProject: 'Api' })
  // The chat of a sub-project is an orchestrator too, and then main hears of it.
  assert.equal((await attempt('second', { name: 'Docs' })).status, 201)
  await waitFor('the news', () => board.t3.messages(DISPATCHER).length === 1)
  await settle()
  assert.deepEqual(firstLines(board), { [DISPATCHER]: ['Demo has a new sub-project: Docs'] })

  // Any orchestrator of the project can change one, and nobody else.
  const edit = (thread: string, fields: object) => board.agentRaw(thread, 'PATCH', '/agent/sub-projects/api', fields)
  assert.equal((await edit('third', { name: 'Server' })).status, 403)
  assert.equal((await edit(CHAT, { responsibility: 'The API' })).status, 200)
  assert.equal((await edit('second', { name: 'Server' })).status, 200)
  assert.deepEqual((await project(board)).subProjects.map(({ name, responsibility }) => [name, responsibility]), [
    ['Docs', 'All pages'],
    ['Server', 'The API'],
    ['Web', 'All pages'],
  ])
  for (const [method, path] of [
    ['DELETE', '/agent/sub-projects/Web'],
    ['GET', `/agent/projects/${DEMO}/folders`],
    ['POST', '/agent/orchestrator/start'],
  ] as const) {
    assert.ok([404, 405].includes((await board.agentRaw(CHAT, method, path)).status), path)
  }
  assert.equal(board.t3.calls('start').length, 0)
})

test('what a new sub-project needs', async (t) => {
  const board = await openBoard(t)
  assert.deepEqual(refused(await create(board, { name: 'Web' })), [400, 'Say what the sub-project is responsible for, or add a folder.'])
  for (const name of ['', ' ', 'none', 'None', 'a\nb', 'x'.repeat(61)]) {
    assert.equal((await create(board, { name, responsibility: 'Text' })).status, 400, name)
  }
  assert.equal((await create(board, { name: 'Web', responsibility: 'x'.repeat(5001) })).status, 400)
  assert.equal((await create(board, { name: 'Web', responsibility: 'Text', chat: 'old' })).status, 400)
  const taken = await create(board, { name: 'Web', responsibility: 'Text', chat: { threadId: CHAT } })
  assert.deepEqual(refused(taken), [409, 'This chat is already the orchestrator chat of Demo.'])
  assert.equal((await create(board, { name: 'Web', responsibility: 'Text', chat: { threadId: 'gardener' } })).status, 400)
  assert.deepEqual((await project(board)).subProjects, [])

  const body = { clientId: crypto.randomUUID(), name: 'Web', responsibility: ' Text ' }
  const [first, second] = await Promise.all([create(board, body), create(board, body)])
  assert.deepEqual([first.status, second.status, first.body.toString()], [201, 201, second.body.toString()])
  assert.deepEqual(refused(await create(board, { name: 'WEB', responsibility: 'Text' })), [409, 'Demo already has a sub-project with the name Web'])
  // Another project can have the same name.
  const other = { clientId: crypto.randomUUID(), name: 'Web', responsibility: 'Text', chat: null }
  const { id: foreign } = await board.web<SubProject>('POST', `/api/projects/${GARDEN}/sub-projects`, other)
  assert.equal((await board.webRaw('POST', '/api/tickets', { clientId: crypto.randomUUID(), projectId: DEMO, title: 'A', subProjectId: foreign })).status, 400)
  assert.equal((await board.webRaw('PUT', `/api/projects/${DEMO}/orchestrator`, { threadId: null, subProjectId: foreign })).status, 400)
  for (let count = 2; count <= 20; count++) assert.equal((await create(board, { name: `Part ${count}`, responsibility: 'Text' })).status, 201)
  assert.deepEqual(refused(await create(board, { name: 'One more', responsibility: 'Text' })), [409, 'A project can have at most 20 sub-projects'])

  const { subProjects } = await project(board)
  const [part] = subProjects
  const path = `/api/sub-projects/${part!.id}`
  assert.equal((await board.webRaw('PATCH', path, { responsibility: '' })).status, 400)
  assert.equal((await board.webRaw('PATCH', path, { name: 'web' })).status, 409)
  assert.equal((await board.webRaw('PATCH', path, { name: 'none' })).status, 400)
  assert.equal((await board.web<SubProject>('PATCH', path, { name: part!.name.toUpperCase() })).name, part!.name.toUpperCase())
  assert.equal((await board.webRaw('PATCH', '/api/sub-projects/999', { name: 'A' })).status, 404)
  assert.equal((await board.webRaw('DELETE', path)).status, 204)
  assert.equal((await board.webRaw('DELETE', path)).status, 404)
})

test('the user chooses a chat for a sub-project: it hears once of its role', async (t) => {
  const board = await openBoard(t)
  mkdirSync(join(board.home, 'work/demo/apps/web'), { recursive: true })
  const { id } = await createWeb(board, { chat: { threadId: 'second' }, folders: ['apps/web'] })
  const choose = (threadId: string | null) => board.webRaw('PUT', `/api/projects/${DEMO}/orchestrator`, { threadId, subProjectId: id })
  await waitFor('the role', () => board.t3.messages('second').length === 1 && board.t3.messages(CHAT).length === 1)
  assert.equal(
    board.t3.messages('second')[0]!.replace(/kb-[0-9a-f]{12}$/, 'REF'),
    `The user made this chat the orchestrator chat of Demo / Web, a sub-project of Demo.

Responsible for: All pages
Folders: apps/web

\`${board.home}/bin/kanban list\` shows its open tickets.

Do the work and update the board. Then end the turn with one short sentence. The board shows the rest.
Reference: REF`,
  )
  assert.equal((await choose('second')).status, 200)
  assert.deepEqual(refused(await choose(CHAT)), [409, 'This chat is already the orchestrator chat of Demo.'])

  const listed = async (query = '') => (await board.web<ProjectThread[]>('GET', `/api/projects/${DEMO}/threads${query}`)).map((thread) => thread.id).toSorted()
  assert.deepEqual(await listed(), [CHAT, 'third'].toSorted())
  assert.deepEqual(await listed(`?subProjectId=${id}`), ['second', 'third'])

  // A chat that is replaced before its message does not get it.
  board.t3.setPending('third', true)
  assert.equal((await choose('third')).status, 200)
  await settle()
  assert.equal((await choose(null)).status, 200)
  board.t3.setPending('third', false)
  await settle()
  assert.deepEqual(firstLines(board), {
    [CHAT]: ['Demo has a new sub-project: Web'],
    second: ['The user made this chat the orchestrator chat of Demo / Web, a sub-project of Demo.'],
  })
})

test('folders of a sub-project', async (t) => {
  const board = await openBoard(t)
  const root = join(board.home, 'work/demo')
  for (const path of ['apps/web', 'apps/api', 'apps/item 10', 'apps/item 9', 'packages/ui', '.git', 'node_modules/x', 'locked/inside', 'Größe']) {
    mkdirSync(join(root, path), { recursive: true })
  }
  writeFileSync(join(root, 'file.txt'), 'text')
  mkdirSync(join(board.home, 'outside'))
  symlinkSync(join(board.home, 'outside'), join(root, 'way-out'))
  symlinkSync(join(root, 'apps'), join(root, 'way-in'))
  symlinkSync('loop', join(root, 'loop'))
  symlinkSync(root, join(root, 'self'))
  symlinkSync(root, join(board.home, 'link-to-demo'))
  chmodSync(join(root, 'locked'), 0)

  const { id } = await createWeb(board, { responsibility: '', folders: ['apps/web/', './packages//ui', 'apps/web', 'apps/../apps/api'] })
  const saved = async () => (await project(board)).subProjects[0]!.folders
  assert.deepEqual(await saved(), ['apps/web', 'packages/ui', 'apps/api'])
  const edit = (folders: string[]) => board.webRaw('PATCH', `/api/sub-projects/${id}`, { folders })
  for (const [folder, expected] of [
    [join(root, 'apps'), 'apps'],
    ['way-in', 'way-in'],
    ['Größe', 'Größe'],
    // The server cannot look into it, so only the text counts.
    ['locked/inside', 'locked/inside'],
  ] as const) {
    const response = await edit([folder])
    assert.equal(response.status, 200, `${folder} ${response.body}`)
    assert.deepEqual(await saved(), [expected])
  }
  for (const folder of [
    '', ' ', '.', './', 'apps/..', root, '..', '../demo', '../outside', 'apps/../../outside', join(board.home, 'outside'), '/', 'missing',
    'apps/missing', 'file.txt', 'way-out', 'loop', 'self', 'a\nb', 'x'.repeat(1001),
  ]) {
    const response = await edit([folder])
    assert.equal(response.status, 400, `${folder} ${response.body}`)
  }
  assert.equal((await edit(Array.from({ length: 51 }, () => 'apps'))).status, 400)
  assert.deepEqual(await saved(), ['locked/inside'])
  // Without a folder and without a text nothing says what it is responsible for.
  assert.equal((await edit([])).status, 400)
  // A folder that disappears stays, and an edit of something else does not look at it.
  assert.equal((await board.webRaw('PATCH', `/api/sub-projects/${id}`, { name: 'Site' })).status, 200)

  const list = (path: string) => board.webRaw('GET', `/api/projects/${DEMO}/folders?path=${encodeURIComponent(path)}`)
  const names = async (path: string) => JSON.parse((await list(path)).body.toString()) as FolderList
  assert.deepEqual(await names(''), { path: '', folders: ['apps', 'Größe', 'locked', 'packages'] })
  assert.deepEqual(await names('apps/'), { path: 'apps', folders: ['apps/api', 'apps/item 9', 'apps/item 10', 'apps/web'] })
  assert.deepEqual(await names('apps/web'), { path: 'apps/web', folders: [] })
  assert.equal((await list('locked')).status, 503)
  chmodSync(join(root, 'locked'), 0o700)
  for (const path of ['..', 'way-out', 'file.txt', 'missing', '/']) assert.equal((await list(path)).status, 400, path)
})

test('tickets, drafts and the archive of a sub-project', async (t) => {
  const board = await openBoard(t)
  const { id } = await createWeb(board)
  const { id: api } = await createWeb(board, { name: 'Api' })
  const ticket = await board.createTicket('Page', { subProjectId: id, status: 'backlog' })
  assert.deepEqual(ticket.subProject, { id, name: 'Web' })
  const child = await board.createTicket('Part', { parentKey: ticket.key, status: 'backlog' })
  assert.deepEqual(child.subProject, { id, name: 'Web' })
  await board.createTicket('Main', { status: 'backlog' })
  const patch = (key: string, body: object) => board.webRaw('PATCH', `/api/tickets/${key}`, body)
  const wrong = { clientId: crypto.randomUUID(), projectId: DEMO, title: 'A', parentKey: ticket.key, subProjectId: api }
  assert.equal((await board.webRaw('POST', '/api/tickets', wrong)).status, 400)
  assert.deepEqual(refused(await patch(child.key, { subProjectId: api })), [
    400,
    `${child.key} is a sub-ticket of ${ticket.key}, so it always has the same sub-project.`,
  ])
  assert.equal((await patch(ticket.key, { subProjectId: 999 })).status, 404)
  assert.equal((await patch(ticket.key, { subProjectId: 'Web' })).status, 400)
  const { counts, subProjects } = await project(board)
  assert.deepEqual([counts.backlog, subProjects.map((part) => [part.name, part.counts.backlog])], [2, [['Api', 0], ['Web', 1]]])
  assert.equal((await patch(ticket.key, { subProjectId: api })).status, 200)
  assert.equal((await board.ticket(child.key)).subProject!.name, 'Api')
  assert.equal((await patch(ticket.key, { subProjectId: null })).status, 200)
  assert.equal((await board.ticket(child.key)).subProject, null)
  await patch(ticket.key, { subProjectId: id })

  await board.web('POST', `/api/tickets/${ticket.key}/archive`)
  await board.web('POST', '/api/tickets/DEMO-3/archive')
  assert.equal((await patch(ticket.key, { subProjectId: api })).status, 409)
  const archive = async (query: string) => (await board.web<TicketSummary[]>('GET', `/api/archive?${query}`)).map(({ key }) => key)
  assert.deepEqual(await archive(`projectId=${DEMO}`), ['DEMO-3', ticket.key])
  assert.deepEqual(await archive(`projectId=${DEMO}&subProjectId=${id}`), [ticket.key])
  assert.deepEqual(await archive(`projectId=${DEMO}&subProjectId=none`), ['DEMO-3'])
  assert.equal((await board.webRaw('GET', `/api/archive?subProjectId=${id}`)).status, 400)

  const draft = {
    title: 'Later', description: '', projectId: DEMO, subProjectId: id, parentKey: null, status: 'todo', priority: 'medium', startInput: '',
    tags: [], tagInput: '', mediaIds: [], baseVersion: 0, writer: crypto.randomUUID(), seq: 1,
  }
  const draftId = crypto.randomUUID()
  await board.web('PUT', `/api/drafts/${draftId}`, draft)
  const read = async () => (await board.web<Draft[]>('GET', '/api/drafts'))[0]!
  assert.equal((await read()).subProjectId, id)
  assert.equal((await board.webRaw('DELETE', `/api/sub-projects/${id}`)).status, 204)
  assert.equal((await read()).subProjectId, id)
  const { subProjectId: _, ...without } = draft
  await board.web('PUT', `/api/drafts/${draftId}`, { ...without, baseVersion: 1, seq: 2 })
  assert.ok(!('subProjectId' in (await read())))
})

test('the command', async (t) => {
  const board = await openBoard(t, false, true)
  const run = async (thread: string, args: string[], input?: string) => {
    const { code, stdout, stderr } = await runCli(board.home, args, { thread, ...(input === undefined ? {} : { input }) })
    return code === 0 ? stdout.trimEnd() : `${code} ${stderr.trimEnd()}`
  }
  const MAIN = `Orchestrator chat of Demo: Orchestrator  https://app.example.com/threads/${CHAT}  (this chat)`
  assert.equal(await run(CHAT, ['orchestrator']), MAIN)
  assert.equal(await run(CHAT, ['sub-project', 'list']), 'No sub-projects.')
  assert.match(await run(CHAT, ['sub-project', 'create', 'Web shop', '--no-chat', '--responsible-for', 'x']), /^1 Error: Only the user or an orchestrator/)
  assert.equal(
    await run(CHAT, ['sub-project', 'create', 'Web shop', '--user-asked', '--no-chat', '--responsible-for', '-'], 'All pages\n'),
    'Web shop  no orchestrator chat, so the main one gets its tickets  0 open tickets',
  )
  assert.equal(await run(CHAT, ['orchestrator']), `${MAIN}\nSub-project Web shop: no orchestrator chat, so the main one gets its tickets`)
  assert.equal(await run(CHAT, ['create', 'First', '--sub-project', 'web shop', '--tag', 'x']), 'DEMO-1  todo  First  #x  (sub-project Web shop)')
  assert.match(await run(CHAT, ['show', 'DEMO-1']), /\nSub-project: Web shop\n/)
  assert.match(await run(CHAT, ['create', 'A', '--sub-project', 'Other']), /^4 Error: Demo has no sub-project with the name Other/)
  await run(CHAT, ['create', 'Second'])

  const link = 'https://app.example.com/threads/second'
  const WEB = `Orchestrator chat of Demo / Web shop: second  ${link}  (this chat)\nResponsible for: All pages`
  assert.equal(await run('second', ['orchestrator', 'register', '--user-asked', '--sub-project', 'Web shop']), WEB)
  assert.equal(await run('second', ['orchestrator']), WEB)
  assert.equal(await run('second', ['orchestrator', '--sub-project', 'none']), `${MAIN.replace('  (this chat)', '')}\nSub-project Web shop: second  ${link}`)
  assert.equal(await run('worker', ['orchestrator', '--sub-project', 'web shop']), WEB.replace('  (this chat)', ''))
  assert.match(await run('second', ['orchestrator', 'register', '--user-asked', '--folder', 'x']), /^2 Error: --responsible-for and --folder need --sub-project/)
  assert.equal(await run('second', ['sub-project', 'list']), `Web shop  second  ${link}  1 open ticket`)

  // The chat of a sub-project sees and creates its own tickets.
  assert.match(await run('second', ['create', 'Third', '--start-at', '2100-01-01T01:00']), /^DEMO-3  backlog  Third  \(sub-project Web shop\)  starts /)
  const keys = async (thread: string, ...args: string[]) =>
    [...(await run(thread, ['list', ...args])).matchAll(/^DEMO-\d+/gm)].map(([key]) => key)
  assert.deepEqual(await keys('second'), ['DEMO-3', 'DEMO-1'])
  assert.deepEqual(await keys('second', '--whole-project'), ['DEMO-3', 'DEMO-1', 'DEMO-2'])
  assert.deepEqual(await keys('second', '--sub-project', 'none'), ['DEMO-2'])
  assert.deepEqual(await keys('second', '--scheduled'), ['DEMO-3'])
  assert.deepEqual(await keys('second', '--all'), ['DEMO-3', 'DEMO-1', 'DEMO-2'])
  assert.deepEqual(await keys(CHAT), ['DEMO-3', 'DEMO-1', 'DEMO-2'])
  assert.deepEqual(await keys(CHAT, '--sub-project', 'Web shop'), ['DEMO-3', 'DEMO-1'])
  await run(CHAT, ['archive', 'DEMO-1'])
  await run(CHAT, ['archive', 'DEMO-2'])
  assert.deepEqual(await keys('second', '--archived'), ['DEMO-1'])
  assert.match(await run('second', ['list', '--all', '--whole-project']), /^2 Error: Use only one of/)
  assert.match(await run('second', ['list', '--parent', 'DEMO-1', '--sub-project', 'Web shop']), /^2 Error: Use only one of/)
  assert.equal(await run(CHAT, ['create', 'Fourth', '--status', 'backlog']), 'DEMO-4  backlog  Fourth')
  assert.equal(await run(CHAT, ['edit', 'DEMO-4', '--sub-project', 'Web shop']), 'DEMO-4  backlog  Fourth  (sub-project Web shop)')
  assert.equal(await run(CHAT, ['edit', 'DEMO-4', '--sub-project', 'none']), 'DEMO-4  backlog  Fourth')
  assert.equal(await run('second', ['create', 'Fifth', '--status', 'backlog', '--sub-project', 'none']), 'DEMO-5  backlog  Fifth')

  mkdirSync(join(board.home, 'work/demo/apps'))
  const shown = (name: string, role: string) => `Sub-project: ${name}\n${role}\nOrchestrator chat: second  ${link}\nDispatcher: none`
  assert.equal(await run('second', ['sub-project', 'edit', 'Web shop', '--name', 'Web', '--folder', 'apps']), shown('Web', 'Responsible for: All pages\nFolders: apps'))
  assert.equal(await run('second', ['sub-project', 'edit', 'Web', '--folder', 'none']), shown('Web', 'Responsible for: All pages'))
  assert.equal(await run(CHAT, ['sub-project', 'show', 'WEB']), shown('Web', 'Responsible for: All pages'))
  assert.match(await run(CHAT, ['sub-project', 'edit', 'Web']), /^2 Error: Add --name/)
  assert.match(await run(CHAT, ['sub-project', '--help']), /kanban sub-project create NAME --user-asked/)

  assert.equal(await run('second', ['agents']), 'No agents.')
  assert.equal(await run('worker', ['agents', '--sub-project', 'Web']), 'No agents.')
  assert.equal(await run('second', ['dispatcher']), 'Demo / Web has no dispatcher. The messages of the board go to the orchestrator chat.')
  addDispatcherThread(board.t3, 'web-d', 'second')
  assert.match(await run('web-d', ['dispatcher', 'register']), /^Dispatcher of Demo \/ Web: Dispatcher {2}.*\(this thread\)$/)
  assert.match(await run(CHAT, ['dispatcher']), /^Demo has no dispatcher\./)
  assert.match(await run(CHAT, ['dispatcher', '--sub-project', 'Web']), /^Dispatcher of Demo \/ Web: /)
  assert.match(await run('second', ['dispatcher', 'send', 'Hello']), /The board sends it to the dispatcher\.$/)
  board.t3.settle('second')
  assert.equal(
    (await run(CHAT, ['orchestrator'])).split('\n')[1],
    'Sub-project Web: the orchestrator chat is settled in T3 Code, so the main one gets its tickets',
  )
  assert.equal(
    (await run(CHAT, ['dispatcher', '--sub-project', 'Web'])).split('\n')[1],
    'The orchestrator chat is settled in T3 Code. Its tickets go to the main orchestrator, and its messages to the dispatcher wait until the user reopens it.',
  )
  board.t3.settle('second', false)
  board.t3.endThread('second', 'archived_at')
  const archived = 'Sub-project Web: the orchestrator chat is archived or deleted in T3 Code, and'
  assert.equal((await run(CHAT, ['orchestrator'])).split('\n')[1], `${archived} its dispatcher works on`)
  board.t3.endThread('second', 'archived_at', false)
  // The command refuses while a message to the dispatcher is on its way.
  await waitFor('the note', () => board.row<{ state: string }>("SELECT state FROM messages WHERE news = 'notes'").state === 'sent')
  assert.match(await run('web-d', ['dispatcher', 'hand-over']), /REPLACE/)
  board.t3.endThread('second', 'archived_at')
  assert.equal((await run(CHAT, ['orchestrator'])).split('\n')[1], `${archived} the board keeps its messages for the next dispatcher`)

  // Hold the launch while both commands read its state.
  board.t3.endThread('second', 'archived_at', false)
  board.t3.settle('second')
  board.t3.behave({ start: { isHeld: true } })
  const { id } = (await project(board)).subProjects[0]!
  await board.web('POST', `/api/projects/${DEMO}/orchestrator/start`, { subProjectId: id })
  assert.equal(
    (await run(CHAT, ['dispatcher', '--sub-project', 'Web'])).split('\n')[1],
    'The board launches the orchestrator. All messages wait for it.',
  )
  assert.equal((await run(CHAT, ['orchestrator'])).split('\n')[1], 'Sub-project Web: the board launches an orchestrator for it')
})
