import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { Question, TicketDetail } from '../src/shared/types.ts'
import { runCli, type CliResult } from './cli-runner.ts'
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
  for (const part of ['Long\ntext', 'Comment by an agent', '- a\n- b', 'image/jpeg  5 bytes', 'Thread: https://']) {
    assert.ok(shown.includes(part), part)
  }
  assert.match(await text(['projects']), /^DEMO {2}Demo {2}\/.*\nGP {2}Garden planner {2}\//)
  assert.equal(await text(['delete', 'DEMO-1', '--yes']), 'Deleted DEMO-1')
  assert.equal(board.t3.calls('start').length + board.t3.calls('send').length, 0)
})

test('the same objects as JSON, with paths of the media', async (t) => {
  const { board, json } = await cliBoard(t)
  const file = join(board.home, 'log.txt')
  writeFileSync(file, 'content')
  const created = await json<TicketDetail>(['create', 'A', '--status', 'in-progress', '--claim', '--attach', file])
  assert.equal(created.status, 'in_progress')
  assert.equal(created.thread!.id, THREAD)
  assert.equal(readFileSync(created.media[0]!.path!, 'utf8'), 'content')
  const shown = await json<TicketDetail>(['show', created.key])
  assert.deepEqual(shown.media, created.media)
  assert.deepEqual((await json<TicketDetail[]>(['list'])).map(({ key }) => key), [created.key])
  assert.deepEqual(await json(['tags']), [])
  assert.equal((await json<{ created: string[] }>(['tag', 'add', created.key, 'x'])).created[0], 'x')
  assert.deepEqual(await json(['delete', created.key, '--yes']), { deleted: created.key })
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
