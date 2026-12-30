import assert from 'node:assert/strict'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { COMMANDS } from '../src/cli/commands.ts'
import type { AgentList, DocSummary, Project, Question, SearchHit, TicketDetail } from '../src/shared/types.ts'
import { runCli, type CliResult } from './cli-runner.ts'
import { minutesAgo } from './fake-agents.ts'
import { GitRepo } from './git-repo.ts'
import { Board, DEMO, temporaryFolder } from './harness.ts'

const THREAD = 'cli-thread'

async function cliBoard(t: TestContext) {
  const board = await Board.create(t)
  board.t3.addThread({ id: THREAD, projectId: DEMO, title: 'Uses the command' })
  const run = (args: string[], input?: string) =>
    runCli(board.home, args, { thread: THREAD, ...(input === undefined ? {} : { input }) })
  const text = async (args: string[], input?: string) => success(await run(args, input)).stdout.trimEnd()
  const json = async <T>(args: string[], input?: string) =>
    JSON.parse(success(await run([...args, '--json'], input)).stdout) as T
  return { board, run, text, json }
}

function success(result: CliResult): CliResult {
  assert.equal(result.code, 0, result.stderr)
  return result
}

test('the life of a ticket in text', async (t) => {
  const { board, text } = await cliBoard(t)
  const photo = join(board.home, 'photo.jpg')
  writeFileSync(photo, 'photo')

  assert.equal(await text(['list']), 'No tickets.')
  assert.equal(await text(['create', 'Fix the login', '--tag', '#Auth', '--attach', photo]), 'DEMO-1  todo  Fix the login  #auth')
  assert.equal(await text(['claim', 'demo-1']), 'DEMO-1  in_progress  Fix the login  #auth')
  assert.equal(await text(['tag', 'add', 'DEMO-1', 'auht', 'Mobile App']), [
    'DEMO-1  in_progress  Fix the login  #auht #auth #mobile-app',
    'New tag: auht. Similar tags exist: auth',
    'New tag: mobile-app',
  ].join('\n'))
  assert.equal(await text(['tag', 'remove', 'DEMO-1', 'auht']), 'DEMO-1  in_progress  Fix the login  #auth #mobile-app')
  assert.equal(await text(['tags']), 'auth  1\nmobile-app  1')
  assert.match(await text(['comment', 'DEMO-1', '-', '--attach', photo], '- a\n- b\n'), /^Comment by an agent at .*:\n- a\n- b\n {2}\//)
  await text(['attach', 'DEMO-1', photo, photo])
  await text(['edit', 'DEMO-1', '--title', 'Fix login', '--description', '-'], 'Long\ntext')
  assert.equal(await text(['move', 'DEMO-1', 'review', '--comment', 'Done']), 'DEMO-1  review  Fix login  #auth #mobile-app')
  assert.equal(await text(['list', '--status', 'in-progress']), 'No tickets.')
  assert.equal(await text(['list', '--tag', 'auth', '--status', 'review', '--limit', '1']), 'DEMO-1  review  Fix login  #auth #mobile-app')

  const shown = await text(['show', 'DEMO-1'])
  for (const part of ['Long\ntext', 'Comment by an agent', '- a\n- b', 'image/jpeg  5 bytes', 'Claimed by thread: ']) {
    assert.ok(shown.includes(part), part)
  }
  assert.match(await text(['projects']), /^DEMO {2}Demo {2}\/.*\nGP {2}Garden planner {2}\//)
  assert.equal(await text(['delete', 'DEMO-1', '--yes']), 'Deleted DEMO-1')
  assert.equal(board.t3.calls('send').length, 0)
})

test('each command prints its object with --json', async (t) => {
  const { board, json } = await cliBoard(t)
  const file = join(board.home, 'log.txt')
  writeFileSync(file, 'content')
  new GitRepo(board.home).commit('Fix', 'fix.ts')
  const created = await json<TicketDetail>(['create', 'A', '--status', 'in-progress', '--attach', file])
  const { key } = created
  assert.equal(created.status, 'in_progress')
  assert.equal(readFileSync(created.media[0]!.path!, 'utf8'), 'content')

  const checks: [string[], (output: any) => unknown, unknown][] = [
    [['claim', key], (ticket) => ticket.thread.id, THREAD],
    [['show', key], (ticket) => ticket.media, created.media],
    [['list'], (tickets) => tickets.map((ticket: TicketDetail) => ticket.key), [key]],
    [['edit', key, '--title', 'B'], (ticket) => ticket.title, 'B'],
    [['comment', key, 'Note'], (comment) => [comment.author, comment.body, comment.delivery], ['agent', 'Note', null]],
    [['attach', key, ...Array(20).fill(file)], (ticket) => ticket.media.length, 21],
    [['tag', 'add', key, 'x'], (result) => [result.created, result.ticket.tags], [['x'], ['x']]],
    [['tags'], (tags) => tags, [{ name: 'x', tickets: 1 }]],
    [['tag', 'remove', key, 'x'], (ticket) => ticket.tags, []],
    [['projects'], (projects) => projects.map((project: Project) => project.prefix), ['DEMO', 'GP']],
    [['orchestrator'], (info) => [info.orchestrator, info.isThisThread], [null, false]],
    [['orchestrator', 'register'], (info) => [info.orchestrator.id, info.isThisThread], [THREAD, true]],
    [['question', 'ask', 'Ok?', '--option', 'Yes', '--option', 'No'], (question) => question.key, 'Q-1'],
    [['question', 'list'], (questions) => questions.map((question: Question) => question.status), ['open']],
    [['question', 'show', 'Q-1'], (question) => question.options, ['Yes', 'No']],
    [['question', 'withdraw', 'Q-1'], (question) => question.status, 'withdrawn'],
    [['doc', 'add', key, file], (doc) => [doc.key, doc.title, doc.body], ['D-1', 'log', 'content']],
    [['doc', 'update', 'D-1', file, '--title', 'Log'], (result) => [result.changed, result.doc.version], [true, 2]],
    [['doc', 'show', 'D-1', '--version', '1'], (doc) => [doc.title, doc.versions.length], ['log', 2]],
    [['doc', 'list'], (docs) => docs.map((doc: DocSummary) => doc.title), ['Log']],
    [['doc', 'delete', 'D-1', '--yes'], (output) => output, { deleted: 'D-1' }],
    [['agents'], (list) => list.agents, []],
    [['commit', 'add', key], (result) => result, { added: 1, replaced: 0, known: 0 }],
    [['lookup', 'fix.ts'], (result) => [result.match, result.tickets[0].key], ['path', key]],
    [['search', 'B'], (hits) => hits.map((hit: SearchHit) => hit.kind), ['ticket']],
    [['archive', key], (ticket) => ticket.archivedAt !== null, true],
    [['restore', key], (ticket) => ticket.archivedAt, null],
    [['move', key, 'review'], (ticket) => ticket.status, 'review'],
    [['delete', key, '--yes'], (output) => output, { deleted: key }],
  ]
  for (const [args, select, expected] of checks) {
    assert.deepEqual(select(await json(args)), expected, args.join(' '))
  }
  const nameOf = ([first, second]: string[]) => (COMMANDS[`${first} ${second}`] ? `${first} ${second}` : first!)
  const tested = ['create', ...checks.map(([args]) => nameOf(args))]
  assert.deepEqual(tested.sort(), Object.keys(COMMANDS).sort())
})

test('the orchestrator chat: show, register, replace', async (t) => {
  const { board, run, text } = await cliBoard(t)
  const link = `https://app.example.com/threads/${THREAD}`
  assert.equal(
    await text(['orchestrator']),
    'Demo has no orchestrator chat. Register this chat with: kanban orchestrator register',
  )
  const registered = `Orchestrator chat of Demo: Uses the command  ${link}  (this chat)`
  assert.equal(await text(['orchestrator', 'register']), registered)
  assert.equal(await text(['orchestrator']), registered)
  board.t3.addThread({ id: 'second', projectId: DEMO, title: 'Second' })
  const second = (...args: string[]) => runCli(board.home, ['orchestrator', 'register', ...args], { thread: 'second' })
  const refused = await second()
  assert.equal(refused.code, 3)
  assert.match(refused.stderr, /^Error: Demo already has an orchestrator chat: .* Use --replace only if/)
  assert.equal((await second('--replace')).code, 0)
  assert.equal(await text(['orchestrator']), 'Orchestrator chat of Demo: Second  https://app.example.com/threads/second')
  assert.equal((await run(['orchestrator', 'remove'])).code, 2)
  assert.match(await text(['orchestrator', '--help']), /kanban orchestrator\n {2}kanban orchestrator register \[--replace\]\n/)
})

test('agents: text and JSON for each state', async (t) => {
  const { board, run, text, json } = await cliBoard(t)
  assert.equal(
    await text(['agents']),
    'Demo has no orchestrator chat. Register this chat with: kanban orchestrator register',
  )
  assert.deepEqual(await json(['agents']), { orchestrator: null, agents: [], more: 0 })
  await text(['orchestrator', 'register'])
  assert.equal(await text(['agents']), 'No agents.')

  const { agents } = board.t3
  /** One agent for each state. The number is the time since its last activity in minutes. */
  const add = (id: string, minutes: number, title: string, status: string, fields: { parent?: string; tasks?: string[] } = {}) => {
    const time = minutesAgo(minutes)
    const run = agents.addRunning({ id, title, parent: fields.parent ?? THREAD }, time)
    if (status === 'running') return run
    if (['queued', 'waiting'].includes(status)) {
      agents.run('UPDATE orchestration_v2_projection_runs SET status = ? WHERE run_id = ?', status, run)
    } else agents.endRun(run, time, { status, ...(fields.tasks ? { tasks: fields.tasks } : {}) })
    return run
  }
  add('a-running', 3.5, 'Fix the login', 'running')
  const warm = { usedTokens: 124_000, maxTokens: 1_000_000, promptCacheExpiresAt: minutesAgo(-41.5) }
  agents.addTurn('a-running', warm)
  add('a-starting', 4.5, 'Start the export', 'queued')
  add('a-user', 5.5, 'Ask', 'waiting')
  const limited = add('a-limit', 6.5, 'Limit', 'failed')
  agents.setLimit('a-limit', limited, minutesAgo(-60))
  add('a-background', 7.5, 'Build', 'completed', { tasks: ['build'] })
  add('a-owner', 150, 'Owner: search', 'completed')
  add('a-tests', 130, 'Tests for search', 'running', { parent: 'a-owner' })
  add('a-lost', 9.5, 'Owner: export', 'completed', { tasks: ['build'] })
  agents.setTasks('a-lost', [], minutesAgo(9.4))
  add('a-done', 10.5, 'Docs', 'completed')
  agents.addTurn('a-done', { usedTokens: 124_400, maxTokens: 258_000, autoCompactThreshold: 200_000, promptCacheExpiresAt: minutesAgo(1) })
  add('a-rolled', 11.5, 'Old', 'rolled_back')
  add('a-failed', 12.5, 'Broken', 'failed')
  add('a-interrupted', 13.5, 'Stopped', 'interrupted')
  add('a-cancelled', 14.5, 'Not needed', 'cancelled')
  const rest = 'context unknown  cache unknown'
  assert.deepEqual((await text(['agents'])).split('\n'), [
    'running  Fix the login  demo-model  active 3 min ago  124k of 1000k tokens (12%)  cache warm for 41 min  a-running',
    `starting  Start the export  demo-model  active 4 min ago  ${rest}  a-starting`,
    `waiting for the user  Ask  demo-model  active 5 min ago  ${rest}  a-user`,
    `waiting for a limit  Limit  demo-model  active 6 min ago  ${rest}  a-limit`,
    `waiting for a background task  Build  demo-model  active 7 min ago  ${rest}  a-background`,
    `running  Tests for search  (started by Owner: search)  demo-model  active 2 h ago  ${rest}  a-tests`,
    `waiting for its agents  Owner: search  demo-model  active 2 h ago  ${rest}  a-owner`,
    `completed, lost its background task  Owner: export  demo-model  active 9 min ago  ${rest}  a-lost`,
    'completed  Docs  demo-model  active 10 min ago  124k of 258k tokens (48%), compacts at 200k  cache cold  a-done',
    `rolled back  Old  demo-model  active 11 min ago  ${rest}  a-rolled`,
    `failed  Broken  demo-model  active 12 min ago  ${rest}  a-failed`,
    `interrupted  Stopped  demo-model  active 13 min ago  ${rest}  a-interrupted`,
    `cancelled  Not needed  demo-model  active 14 min ago  ${rest}  a-cancelled`,
  ])

  const list = await json<AgentList>(['agents'])
  assert.deepEqual([list.orchestrator!.id, list.agents.length], [THREAD, 13])
  assert.deepEqual(list.agents[0], {
    threadId: 'a-running',
    title: 'Fix the login',
    parent: null,
    model: 'demo-model',
    state: 'running',
    waitsFor: null,
    lostTask: false,
    lastActivityAt: list.agents[0]!.lastActivityAt,
    context: { usedTokens: 124_000, maxTokens: 1_000_000, compactAt: null },
    cacheExpiresAt: warm.promptCacheExpiresAt,
    cacheWarm: true,
  })
  assert.deepEqual(list.agents[5]!.parent, { threadId: 'a-owner', title: 'Owner: search' })
  assert.deepEqual(
    list.agents.map(({ state, waitsFor }) => waitsFor ?? state),
    [
      'running', 'starting', 'user', 'limit', 'background', 'running', 'agents', 'completed', 'completed', 'rolled_back',
      'failed', 'interrupted', 'cancelled',
    ],
  )

  assert.equal(list.more, 0)

  // Hidden without --all: ended agents of agents, and older ones of the chat than the newest 10.
  add('b-deep', 140, 'Helper', 'completed', { parent: 'a-tests' })
  add('b-deep-lost', 136, 'Helper build', 'completed', { parent: 'a-tests', tasks: ['build'] })
  agents.setTasks('b-deep-lost', [], minutesAgo(135))
  for (let index = 1; index <= 7; index++) add(`b-${index}`, 20 + index, `Older ${index}`, 'completed')
  const short = await json<AgentList>(['agents'])
  const ids = short.agents.map(({ threadId }) => threadId)
  assert.deepEqual(ids.slice(0, 7), ['a-running', 'a-starting', 'a-user', 'a-limit', 'a-background', 'a-tests', 'a-owner'])
  assert.deepEqual(ids.slice(7), [
    'a-lost', 'a-done', 'a-rolled', 'a-failed', 'a-interrupted', 'a-cancelled', 'b-1', 'b-2', 'b-3', 'b-4', 'b-5',
    'b-deep-lost',
  ])
  assert.equal(short.more, 3)
  const lines = (await text(['agents'])).split('\n')
  assert.deepEqual([lines.length, lines.at(-1)], [20, '3 more with --all'])
  const all = await json<AgentList>(['agents', '--all'])
  assert.deepEqual([all.agents.length, all.more], [22, 0])
  assert.equal((await text(['agents', '--all'])).split('\n').length, 22)
  assert.match(await text(['agents', '--help']), /kanban agents \[--all\]/)

  renameSync(board.t3.t3Database, `${board.t3.t3Database}.away`)
  const unreadable = await run(['agents'])
  assert.deepEqual([unreadable.code, unreadable.stderr], [5, 'Error: The board cannot read the agents of T3 Code\n'])
  renameSync(`${board.t3.t3Database}.away`, board.t3.t3Database)
  agents.run("UPDATE orchestration_v2_projection_runs SET status = 'paused' WHERE thread_id = 'a-done'")
  assert.equal((await run(['agents'])).code, 5)
})

test('questions: ask, list, show, withdraw, and no way to answer', async (t) => {
  const { board, run, text, json } = await cliBoard(t)
  await text(['create', 'Logo'])
  const asked = await text([
    'question', 'ask', 'Which color?', '--option', 'Red', '--option', 'Blue',
    '--recommend', '2', '--context', '-', '--ticket', 'DEMO-1', '--blocking',
  ], 'For the logo')
  assert.equal(asked, 'Q-1  open  Which color?\nThe answer arrives in this thread. Do not wait for it.')
  const question = await json<Question>(['question', 'show', 'Q-1'])
  assert.equal(question.recommended, 1)
  assert.equal(question.context, 'For the logo')
  assert.equal(question.ticketKey, 'DEMO-1')
  assert.equal(question.blocking, true)
  assert.equal(await text(['question', 'list', '--status', 'open']), 'Q-1  open  Which color?')

  assert.equal((await run(['question', 'answer', 'Q-1', '1'])).code, 2)
  const help = await text(['question', '--help'])
  assert.match(help, /Only the user can answer, on the board\./)
  assert.doesNotMatch(help, /kanban question answer/)
  assert.doesNotMatch(await text(['--help']), /kanban (question )?(answer|start|retry|resolve)/)

  await board.web('POST', '/api/questions/Q-1/answer', { option: 1 })
  assert.match(await text(['question', 'show', 'Q-1']), /Answer of the user: Blue/)
  assert.equal((await run(['question', 'withdraw', 'Q-1'])).code, 3)
  await text(['question', 'ask', 'Size?', '--option', 'S', '--option', 'L'])
  assert.equal(await text(['question', 'withdraw', 'Q-2', '--reason', 'Found it']), 'Q-2  withdrawn  Size?')
})

test('exit codes and errors', async (t) => {
  const { board, run } = await cliBoard(t)
  await board.createTicket('Taken', { status: 'backlog' })
  await board.agent('other', 'POST', '/agent/tickets/DEMO-1/claim')
  const cases: [string[], number, RegExp][] = [
    [['claim', 'DEMO-1'], 3, /^Error: DEMO-1 is claimed by another thread/],
    [['show', 'DEMO-99'], 4, /^Error: Ticket DEMO-99 does not exist\n$/],
    [['nonsense'], 2, /^Error: Unknown command "nonsense"\.\nRun kanban --help/],
    [['show'], 2, /Usage: kanban show KEY/],
    [['list', '--nope'], 2, /Usage: kanban list/],
    [['move', 'DEMO-1', 'finished'], 2, /"finished" is not a status/],
    [['move', 'DEMO-1', 'in-progress'], 2, /Use kanban claim DEMO-1\./],
    [['delete', 'DEMO-1'], 2, /Add --yes to confirm/],
    [['create', 'x', '--attach', '/nonexistent'], 2, /\/nonexistent is not a file/],
    [['list', '--project', 'none'], 4, /No project matches "none"/],
  ]
  for (const [args, code, message] of cases) {
    const result = await run(args)
    assert.equal(result.code, code, `${args.join(' ')}: ${result.stderr}`)
    assert.match(result.stderr, message)
    assert.equal(result.stdout, '')
  }
  const asJson = await run(['show', 'DEMO-99', '--json'])
  assert.deepEqual(JSON.parse(asJson.stderr), {
    error: { code: 'not_found', message: 'Ticket DEMO-99 does not exist' },
  })
})

test('a text above 1 MB always gives the same error', async (t) => {
  const { run } = await cliBoard(t)
  await run(['create', 'Long'])
  const results = await Promise.all(
    Array.from({ length: 4 }, () => run(['comment', 'DEMO-1', '-'], '€'.repeat(400_000))),
  )
  for (const { code, stderr } of results) {
    assert.deepEqual([code, stderr], [2, 'Error: The request is larger than 1 MB\n'])
  }
})

test('options stand before and after the arguments', async (t) => {
  const { text } = await cliBoard(t)
  assert.equal(await text(['--status', 'backlog', 'create', '--tag', 'x', 'Title']), 'DEMO-1  backlog  Title  #x')
  assert.equal(await text(['create', '--project', 'GP', '--', '--title']), 'GP-1  todo  --title')
})

test('without a server the command says how to start it', async (t) => {
  const result = await runCli(temporaryFolder(t), ['list'])
  assert.equal(result.code, 5)
  assert.match(result.stderr, /^Error: The kanban server is not running\.\nStart it with: launchctl kickstart/)
})
