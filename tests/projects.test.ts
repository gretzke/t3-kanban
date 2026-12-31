import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { prefixOf } from '../src/server/projects.ts'
import type { AgentContext, Project } from '../src/shared/types.ts'
import { runCli } from './cli-runner.ts'
import { Board, errorOf, send, temporaryFolder, waitFor, type Response } from './harness.ts'

test('prefixes from titles', () => {
  const expected: [string, string][] = [
    ['Demo', 'DEMO'],
    ['Demonstration', 'DEMO'],
    ['Garden planner', 'GP'],
    ['my-little_side.project number 6 x', 'MLSPN'],
    ['Éclair Übung', 'EU'],
    ['Ab', 'AB'],
    ['日本', 'P'],
    ['', 'P'],
    ['3d printer', '3P'],
  ]
  for (const [title, prefix] of expected) assert.equal(prefixOf(title), prefix, title)
})

test('prefixes do not collide, Q, D and S are reserved, and a rename keeps the prefix', async (t) => {
  const project = (id: string, title: string) => ({ id, title, root: `/tmp/${id}/${title}` })
  const projects = [project('a', 'Demo'), project('b', 'Demolition'), project('c', 'Demo'), project('d', 'Q'), project('e', 'D'), project('f', 'S')]
  const board = await Board.create(t, { projects })
  const prefixes = async () => Object.fromEntries((await board.state()).projects.map(({ id, prefix }) => [id, prefix]))
  assert.deepEqual(await prefixes(), { a: 'DEMO', b: 'DEMO2', c: 'DEMO3', d: 'Q2', e: 'D2', f: 'S2' })
  assert.deepEqual(
    (await board.state()).projects.filter(({ title }) => title === 'Demo').map(({ label }) => label),
    ['Demo (a)', 'Demo (c)'],
  )
  await board.kill()
  board.t3.setProjects([project('a', 'Renamed'), project('b', 'Demolition')])
  await board.start()
  assert.deepEqual(await prefixes(), { a: 'DEMO', b: 'DEMO2' })
})

interface Hints {
  project?: string
  thread?: string
  paths?: string[]
}

function context(board: Board, hints: Hints): Promise<Response> {
  const headers: Record<string, string> = {}
  if (hints.project) headers['X-Kanban-Project'] = encodeURIComponent(hints.project)
  if (hints.thread) headers['X-Kanban-Thread'] = hints.thread
  if (hints.paths) headers['X-Kanban-Paths'] = encodeURIComponent(JSON.stringify(hints.paths))
  return send({ socketPath: join(board.home, 'run/agent.sock'), path: '/agent/context', headers })
}

async function boardWithProjects(t: TestContext) {
  const roots = temporaryFolder(t)
  const root = (name: string) => {
    mkdirSync(join(roots, name), { recursive: true })
    return join(roots, name)
  }
  const projects = [
    { id: 'outer', title: 'Outer', root: root('outer') },
    { id: 'inner', title: 'Inner', root: root('outer/packages/inner') },
    { id: 'twin-1', title: 'Twin', root: root('one/twin') },
    { id: 'twin-2', title: 'Twin', root: root('two/twin') },
  ]
  const board = await Board.create(t, { projects })
  const find = async (hints: Hints) => {
    const response = await context(board, hints)
    if (response.status !== 200) return errorOf(response).message
    return (JSON.parse(response.body.toString()) as AgentContext).project.id
  }
  return { board, roots, find }
}

test('the project of a request: selector, thread, path', async (t) => {
  const { board, roots, find } = await boardWithProjects(t)
  board.t3.addThread({ id: 'mcp:some%3Athread', projectId: 'inner', title: 'T' })
  assert.equal(await find({ project: 'inner' }), 'inner')
  assert.equal(await find({ project: 'OUTE' }), 'outer')
  assert.equal(await find({ project: join(roots, 'outer/src') }), 'outer')
  assert.equal(await find({ project: 'outer', thread: 'mcp:some%3Athread' }), 'outer')
  assert.equal(await find({ thread: 'mcp:some%3Athread', paths: [join(roots, 'outer')] }), 'inner')
  assert.equal(await find({ thread: 'unknown', paths: [join(roots, 'outer/a/b')] }), 'outer')
  assert.equal(await find({ paths: [join(roots, 'outer/packages/inner/src')] }), 'inner')
  assert.equal(await find({ paths: [join(roots, 'outer/packages/inner-2')] }), 'outer')
})

test('the thread is asked once and then known', async (t) => {
  const { board, find } = await boardWithProjects(t)
  board.t3.addThread({ id: 'cached', projectId: 'inner', title: 'T' })
  await find({ thread: 'cached' })
  await find({ thread: 'cached' })
  assert.equal(board.t3.calls('show').length, 1)
})

test('an ambiguous title and no match give an error that helps', async (t) => {
  const { roots, find } = await boardWithProjects(t)
  const ambiguous = await find({ project: 'twin' })
  assert.ok(ambiguous.includes(`TWIN (${join(roots, 'one/twin')}), TWIN2 (${join(roots, 'two/twin')})`), ambiguous)
  assert.match(await find({ project: 'nothing' }), /No project matches "nothing"/)
  assert.match(await find({ paths: ['/tmp'] }), /^Cannot find the T3 project for this folder\. .*--project/)
})

test('the command finds the project from a worktree outside of the project', async (t) => {
  const { board, roots } = await boardWithProjects(t)
  const main = join(roots, 'outer')
  const git = (...args: string[]) => execFileSync('git', ['-C', main, ...args], { stdio: 'pipe' })
  git('init', '-q')
  git('-c', 'user.name=Demo', '-c', 'user.email=you@example.com', 'commit', '-q', '--allow-empty', '-m', 'x')
  git('worktree', 'add', '-q', join(roots, 'elsewhere'))
  mkdirSync(join(roots, 'elsewhere/packages/inner'), { recursive: true })
  const created = await runCli(board.home, ['create', 'From worktree', '--json'], {
    cwd: join(roots, 'elsewhere/packages/inner'),
  })
  assert.equal(created.code, 0, created.stderr)
  assert.equal(JSON.parse(created.stdout).projectId, 'inner')
})

test('a project that is gone in T3 Code: listed with open work, and found while it has tickets', async (t) => {
  const { board, find } = await boardWithProjects(t)
  const kanban = async (...args: string[]) => {
    const { code, stdout, stderr } = await runCli(board.home, args)
    return { code, text: stdout || stderr }
  }
  await board.createTicket('Open', { projectId: 'inner', status: 'review' })
  await board.createTicket('Finished', { projectId: 'twin-1', status: 'done' })
  await board.kill()
  board.t3.setProjects([{ id: 'outer', title: 'Outer', root: board.home }])
  await board.start()

  const listed = (await kanban('projects')).text
  assert.match(listed, /^INNE {2}Inner {2}.*\/inner {2}\(gone in T3 Code\)\nOUTE {2}Outer {2}\S+\n$/)
  assert.equal(await find({ project: 'Inner' }), 'inner')
  assert.equal(await find({ project: 'TWIN' }), 'twin-1')
  assert.match(await find({ project: 'TWIN2' }), /No project matches "TWIN2"/)
  assert.equal((await kanban('list', '--project', 'INNE')).text, 'INNE-1  review  Open\n')
  const created = await kanban('create', 'New', '--project', 'INNE')
  assert.deepEqual(created, { code: 2, text: 'Error: The project is archived or deleted in T3 Code\n' })
  await board.web('POST', '/api/tickets/INNE-1/archive')
  assert.doesNotMatch((await kanban('projects')).text, /INNE/)
})

test('--project: an exact prefix of a gone project comes before the title of an active one', async (t) => {
  const { board, roots, find } = await boardWithProjects(t)
  const root = join(roots, 'outer')
  await board.kill()
  board.t3.setProjects([{ id: 'gone', title: 'Demo', root }])
  await board.start()
  await board.createTicket('Open', { projectId: 'gone' })
  await board.kill()
  board.t3.setProjects([{ id: 'active', title: 'Demo', root }])
  await board.start()
  assert.equal(await find({ project: 'DEMO' }), 'gone')
  assert.equal(await find({ project: 'DEMO2' }), 'active')
  assert.equal(await find({ project: root }), 'active')
  assert.equal(await find({ project: 'demo' }), 'active')
})

test('counts per project', async (t) => {
  const { board } = await boardWithProjects(t)
  await board.createTicket('A', { projectId: 'outer', status: 'backlog' })
  await board.createTicket('B', { projectId: 'outer', status: 'done' })
  const project = (await board.state()).projects.find(({ id }) => id === 'outer') as Project
  assert.deepEqual(project.counts, { backlog: 1, todo: 0, in_progress: 0, review: 0, done: 1 })
  assert.notEqual(project.lastUsedAt, null)
})

test('the projects with an orchestrator chat come first, on the board and in the command', async (t) => {
  const project = (id: string, title: string) => ({ id, title, root: `/sample/${id}` })
  const projects = [
    project('orchard', 'orchard'),
    project('ferry', 'Ferry'),
    project('twin-1', 'Library'),
    project('twin-2', 'Library'),
    project('bakery', 'bakery'),
  ]
  // The first library gets its prefix from another title, so the order of the prefixes is not the one of the ids.
  const board = await Board.create(t, {
    projects: projects.map((item) => (item.id === 'twin-1' ? { ...item, title: 'Reading room' } : item)),
  })
  const restartWith = async (list: typeof projects) => {
    await board.kill()
    board.t3.setProjects(list)
    await board.start()
  }
  await restartWith(projects)
  const expectOrder = async (...expected: string[]) => {
    const ids = (list: Project[]) => list.map(({ id }) => id)
    assert.deepEqual(ids((await board.state()).projects), expected)
    const { code, stdout, stderr } = await runCli(board.home, ['projects', '--json'])
    assert.equal(code, 0, stderr)
    assert.deepEqual(ids(JSON.parse(stdout)), expected)
  }
  await expectOrder('bakery', 'ferry', 'twin-2', 'twin-1', 'orchard')

  await board.registerChat('chat-orchard', 'orchard')
  await board.registerChat('chat-twin-2', 'twin-2')
  await expectOrder('twin-2', 'orchard', 'bakery', 'ferry', 'twin-1')

  board.t3.endThread('chat-orchard', 'archived_at')
  board.t3.endThread('chat-twin-2', 'deleted_at')
  board.t3.removeThread('chat-twin-2')
  const withoutChat = async () => (await board.state()).projects.filter(({ orchestrator }) => orchestrator === null).length
  await waitFor('no chat', async () => (await withoutChat()) === 5)
  await expectOrder('bakery', 'ferry', 'twin-2', 'twin-1', 'orchard')

  for (const id of ['twin-1', 'ferry', 'bakery']) await board.registerChat(`chat-${id}`, id)
  await expectOrder('bakery', 'ferry', 'twin-1', 'twin-2', 'orchard')
  board.t3.endThread('chat-orchard', 'archived_at', false)
  await waitFor('the chat of the orchard', async () => (await withoutChat()) === 1)
  await expectOrder('bakery', 'ferry', 'twin-1', 'orchard', 'twin-2')

  await board.web('PUT', '/api/projects/ferry/orchestrator', { threadId: null })
  await expectOrder('bakery', 'twin-1', 'orchard', 'ferry', 'twin-2')

  await board.createTicket('Prune the trees', { projectId: 'orchard', status: 'review' })
  await restartWith(projects.filter(({ id }) => id !== 'orchard'))
  assert.equal((await board.state()).projects.find(({ id }) => id === 'orchard')!.hidden, true)
  await expectOrder('bakery', 'twin-1', 'orchard', 'ferry', 'twin-2')
})

test('in each group the project that the user opened last comes first', async (t) => {
  const project = (id: string, title: string) => ({ id, title, root: `/sample/${id}` })
  const projects = [project('ant', 'Ant'), project('bee', 'Bee'), project('cat', 'Cat'), project('twin-1', 'Twin'), project('twin-2', 'Twin')]
  const board = await Board.create(t, { projects })
  const open = (id: string) => board.webRaw('POST', `/api/projects/${id}/opened`)
  const expectOrder = async (...expected: string[]) => {
    assert.deepEqual((await board.state()).projects.map(({ id }) => id), expected)
    assert.deepEqual((await board.agent<Project[]>(null, 'GET', '/agent/projects')).map(({ id }) => id), expected)
  }
  await expectOrder('ant', 'bee', 'cat', 'twin-1', 'twin-2')
  for (const id of ['bee', 'cat']) await board.registerChat(`chat-${id}`, id)
  await expectOrder('bee', 'cat', 'ant', 'twin-1', 'twin-2')

  const opened = await open('twin-2')
  assert.deepEqual([opened.status, opened.body.length], [204, 0])
  await expectOrder('bee', 'cat', 'twin-2', 'ant', 'twin-1')
  await open('cat')
  await expectOrder('cat', 'bee', 'twin-2', 'ant', 'twin-1')
  await open('ant')
  await expectOrder('cat', 'bee', 'ant', 'twin-2', 'twin-1')
  await open('bee')
  await open('twin-2')
  await expectOrder('bee', 'cat', 'twin-2', 'ant', 'twin-1')

  // A ticket is no opening. A new start keeps the order.
  await board.createTicket('Feed the ants', { projectId: 'ant', status: 'backlog' })
  await board.kill()
  await board.start()
  await expectOrder('bee', 'cat', 'twin-2', 'ant', 'twin-1')

  assert.equal((await open('unknown')).status, 404)
  assert.equal((await board.agentRaw(null, 'POST', '/agent/projects/ant/opened')).status, 404)
  assert.equal((await board.agentRaw(null, 'POST', '/api/projects/ant/opened')).status, 404)
})
