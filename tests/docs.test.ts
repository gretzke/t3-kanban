import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { headingOf } from '../src/cli/commands.ts'
import type { Doc, DocSummary, TicketDetail, UpdateDocResult } from '../src/shared/types.ts'
import { runCli } from './cli-runner.ts'
import { Board, errorOf } from './harness.ts'

async function boardWithTicket(t: TestContext) {
  const board = await Board.create(t)
  await board.createTicket('Cart', { status: 'backlog' })
  const add = (title: string, body: string) =>
    board.agent<Doc>('writer', 'POST', '/agent/tickets/DEMO-1/docs', { title, body })
  const update = (key: string, changes: object) =>
    board.agent<UpdateDocResult>('writer', 'PUT', `/agent/docs/${key}`, changes)
  return { board, add, update }
}

test('a doc keeps all versions, and a change without a difference makes none', async (t) => {
  const { board, add, update } = await boardWithTicket(t)
  const first = await add('Plan', '# Plan\n')
  assert.deepEqual([first.key, first.ticketKey, first.version, first.author], ['D-1', 'DEMO-1', 1, 'agent'])
  assert.equal((await update('d-1', { title: 'Plan', body: '# Plan\n' })).changed, false)
  assert.equal((await update('D-1', {})).changed, false)
  const { doc, changed } = await update('D-1', { body: '# New plan\n' })
  assert.deepEqual([changed, doc.version, doc.title, doc.body], [true, 2, 'Plan', '# New plan\n'])
  await update('D-1', { title: 'Better plan' })

  const newest = await board.web<Doc>('GET', '/api/docs/D-1')
  assert.deepEqual([newest.title, newest.body, newest.shownVersion], ['Better plan', '# New plan\n', 3])
  assert.deepEqual(newest.versions.map(({ version, title, threadId }) => [version, title, threadId]), [
    [3, 'Better plan', 'writer'],
    [2, 'Plan', 'writer'],
    [1, 'Plan', 'writer'],
  ])
  const old = await board.web<Doc>('GET', '/api/docs/D-1?version=1')
  assert.deepEqual([old.title, old.body, old.shownVersion, old.version], ['Plan', '# Plan\n', 1, 3])
  const ticket = await board.ticket('DEMO-1')
  assert.deepEqual(ticket.docs.map(({ key, title, version }) => [key, title, version]), [['D-1', 'Better plan', 3]])
  assert.equal(ticket.docCount, 1)
  assert.equal((await board.webRaw('GET', '/api/docs/D-1?version=4')).status, 404)
  assert.equal((await board.webRaw('GET', '/api/docs/D-1?version=x')).status, 400)
  assert.equal((await board.webRaw('GET', '/api/docs/D-9')).status, 404)
})

test('two updates at the same time make two versions', async (t) => {
  const { board, add, update } = await boardWithTicket(t)
  await add('Plan', 'one')
  await Promise.all([update('D-1', { body: 'two' }), update('D-1', { body: 'three' })])
  const bodies = await Promise.all(
    [2, 3].map(async (version) => (await board.web<Doc>('GET', `/api/docs/D-1?version=${version}`)).body),
  )
  assert.deepEqual(bodies.sort(), ['three', 'two'])
})

test('the user can delete a doc, and a deleted ticket takes its docs with it', async (t) => {
  const { board, add } = await boardWithTicket(t)
  await add('One', 'x')
  await add('Two', 'x')
  assert.equal((await board.webRaw('DELETE', '/api/docs/D-1')).status, 204)
  assert.deepEqual((await board.ticket('DEMO-1')).docs.map(({ key }) => key), ['D-2'])
  await board.web('DELETE', '/api/tickets/DEMO-1')
  assert.equal((await board.webRaw('GET', '/api/docs/D-2')).status, 404)
  assert.equal(board.row<{ versions: number }>('SELECT COUNT(*) AS versions FROM doc_versions').versions, 0)
})

test('the limits of the doc routes', async (t) => {
  const { board } = await boardWithTicket(t)
  const send = (method: string, path: string, body: object) => board.agentRaw('writer', method, path, body)
  const long = '€'.repeat(500_000)
  assert.equal((await send('POST', '/agent/tickets/DEMO-1/docs', { title: 'Long', body: long })).status, 201)
  const refused: [object, RegExp][] = [
    [{ title: 'x', body: `${long}€` }, /"body" is too long/],
    [{ title: 'x', body: ' \n' }, /"body" must not be empty/],
    [{ title: 'x'.repeat(201), body: 'x' }, /"title" is too long/],
    [{ title: 'a\nb', body: 'x' }, /"title" must not contain line breaks/],
  ]
  for (const [body, message] of refused) {
    const response = await send('POST', '/agent/tickets/DEMO-1/docs', body)
    assert.equal(response.status, 400)
    assert.match(errorOf(response).message, message)
  }
  // The server does not read the rest, so the client can see a closed connection before the answer.
  const refusal = (path: string, megabytes: number) =>
    send('POST', path, { title: 'x', body: 'x'.repeat(megabytes * 1024 * 1024) }).then(
      ({ status }) => status,
      (error: NodeJS.ErrnoException) => error.code,
    )
  for (const [path, megabytes] of [['comments', 1.1], ['docs', 3.1]] as const) {
    const reason = await refusal(`/agent/tickets/DEMO-1/${path}`, megabytes)
    assert.ok([413, 'EPIPE', 'ENOTCONN', 'ECONNRESET'].includes(reason!), `${path}: ${reason}`)
  }
  assert.equal(await refusal('/agent/tickets/DEMO-1/docs', 2.9), 400)
})

test('the title from the first heading outside of a code block', () => {
  const cases: [string, string | undefined][] = [
    ['Text\n# Title\n# Second', 'Title'],
    ['# Title ##\r\n', 'Title'],
    ['# C#', 'C#'],
    ['# #\n#\n#No space\n## Second level\n# Title', 'Title'],
    ['```sh\n# code\n```\n# Title', 'Title'],
    ['````\n```\n# code\n```\n# code\n````\n# Title', 'Title'],
    ['~~~\n```\n# code\n~~~~\n# Title', 'Title'],
    ['```\n``` sh\n# code\n```\n# Title', 'Title'],
    ['```inline``` text\n# Title', 'Title'],
    ['```\n# never closed', undefined],
    ['No heading', undefined],
  ]
  for (const [body, title] of cases) assert.equal(headingOf(body), title, JSON.stringify(body))
  const start = performance.now()
  for (const long of [' '.repeat(400_000), `${' '.repeat(400_000)}#x`, '# '.repeat(200_000), '`'.repeat(400_000)]) {
    headingOf(`# ${long}`)
    headingOf(`${long}\n${long}`)
  }
  assert.ok(performance.now() - start < 1000)
})

test('the doc commands', async (t) => {
  const { board } = await boardWithTicket(t)
  const run = (args: string[], input?: string) =>
    runCli(board.home, args, { thread: 'writer', cwd: join(board.home, 'work/demo'), ...(input === undefined ? {} : { input }) })
  const text = async (args: string[], input?: string) => {
    const { code, stdout, stderr } = await run(args, input)
    assert.equal(code, 0, stderr)
    return stdout
  }
  const file = join(board.home, 'design notes.md')
  const content = 'Intro\n\n```sh\n# a comment in code\n```\n\n# The *cart*\tdesign #\n\nText'
  writeFileSync(file, content)

  assert.equal(await text(['doc', 'add', 'DEMO-1', file]), 'D-1\n')
  assert.equal(await text(['doc', 'show', 'D-1']), content)
  assert.equal(await text(['doc', 'add', 'DEMO-1', '-'], '# From input\r\n'), 'D-2\n')
  assert.equal(await text(['doc', 'show', 'D-2']), '# From input\r\n')
  writeFileSync(file, 'No heading')
  assert.equal(await text(['doc', 'add', 'DEMO-1', file]), 'D-3\n')
  assert.equal(await text(['doc', 'add', 'DEMO-1', file, '--title', `${'x'.repeat(199)}😀`]), 'D-4\n')
  const docs = JSON.parse(await text(['doc', 'list', 'DEMO-1', '--json'])) as DocSummary[]
  assert.deepEqual(docs.map(({ title }) => title), ['The *cart* design', 'From input', 'design notes', 'x'.repeat(199)])

  assert.equal(await text(['doc', 'update', 'D-3', file]), 'D-3 is the same as version 1. There is no new version.\n')
  assert.equal(await text(['doc', 'update', 'D-3', '-', '--title', 'Notes'], 'More'), 'D-3  Notes  version 2\n')
  assert.equal(await text(['doc', 'show', 'D-3', '--version', '1']), 'No heading')
  assert.equal(await text(['doc', 'delete', 'D-4', '--yes']), 'Deleted D-4\n')
  assert.match(await text(['doc', 'list']), /^D-1 {2}DEMO-1 {2}The \*cart\* design {2}version 1 {2}20\d\d-.*Z\nD-2 /)
  assert.match(await text(['show', 'DEMO-1']), /\n\nDocs:\n {2}D-1 {2}The \*cart\* design {2}version 1 {2}20/)
  assert.equal(((await board.ticket('DEMO-1')) as TicketDetail).docCount, 3)

  writeFileSync(file, Buffer.from([0xff, 0xfe, 0x00]))
  const refused: [string[], RegExp, string?][] = [
    [['doc', 'add', 'DEMO-1', '-'], /Add --title/, 'No heading'],
    [['doc', 'add', 'DEMO-1', '/nonexistent.md'], /\/nonexistent\.md is not a file/],
    [['doc', 'add', 'DEMO-1', file], /is not a UTF-8 text/],
    [['doc', 'add', 'DEMO-1', '-'], /too long/, `# x\n${'x'.repeat(500_000)}`],
    [['doc', 'delete', 'D-1'], /Add --yes to confirm/],
    [['doc', 'show', 'D-1', '--version', '0'], /--version needs a whole number/],
  ]
  for (const [args, message, input] of refused) {
    const result = await run(args, input)
    assert.equal(result.code, 2, args.join(' '))
    assert.match(result.stderr, message)
  }
})
