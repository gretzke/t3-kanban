import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { SearchHit } from '../src/shared/types.ts'
import { runCli } from './cli-runner.ts'
import { Board, GARDEN } from './harness.ts'

const agentPost = (board: Board, path: string, body: object) => board.agent<{ key: string }>('agent-1', 'POST', path, body)

test('search finds words in tickets, comments, docs and answered questions', async (t) => {
  const board = await Board.create(t)
  board.t3.addThread({ id: 'agent-1', projectId: 'project-demo', title: 'Agent' })
  const find = async (query: string, options = '') =>
    (await board.agent<SearchHit[]>('agent-1', 'GET', `/agent/search?q=${encodeURIComponent(query)}${options}`)).map(
      ({ kind, key }) => `${kind} ${key}`,
    )
  await board.createTicket('Über den Warenkorb', { status: 'backlog', description: 'Rounding of prices' })
  await board.createTicket('Mail', { status: 'backlog', description: 'Mentions the warenkorb once' })
  await board.createTicket('Beds', { status: 'backlog', projectId: GARDEN, description: 'warenkorb too' })
  await board.comment('DEMO-2', 'The gift card row')
  await agentPost(board, '/agent/tickets/DEMO-1/docs', { title: 'Decision', body: 'We keep the obsolete template' })
  await board.agent('agent-1', 'PUT', '/agent/docs/D-1', { body: 'We remove the template' })
  const ask = (question: string, fields: object = {}) =>
    agentPost(board, '/agent/questions', { question, options: ['Alpha', 'Omega'], ...fields })
  await ask('Which letter?', { context: 'For the logo', ticketKey: 'DEMO-1' })
  await ask('Which size?')
  await ask('Open question?')
  await board.web('POST', '/api/questions/Q-1/answer', { option: 1 })
  await board.web('POST', '/api/questions/Q-2/answer', { text: 'Twelve points' })

  assert.deepEqual(await find('uber'), ['ticket DEMO-1'])
  assert.deepEqual(await find('U\u0308BER  waren'), ['ticket DEMO-1'])
  assert.deepEqual(await find('rounding uber'), ['ticket DEMO-1'])
  assert.deepEqual(await find('rounding gift'), [])
  assert.deepEqual(await find('gift'), ['comment DEMO-2'])
  assert.deepEqual(await find('decision'), ['doc D-1'])
  assert.deepEqual(await find('remove template'), ['doc D-1'])
  assert.deepEqual(await find('obsolete'), [])
  assert.deepEqual(await find('letter'), ['question Q-1'])
  assert.deepEqual(await find('logo'), ['question Q-1'])
  assert.deepEqual(await find('omega'), ['question Q-1'])
  assert.deepEqual(await find('alpha'), [])
  assert.deepEqual(await find('twelve'), ['question Q-2'])
  assert.deepEqual(await find('open question'), [])
  assert.deepEqual(await find('warenkorb'), ['ticket DEMO-1', 'ticket DEMO-2'])
  assert.deepEqual(await find('warenkorb', '&all=1'), ['ticket DEMO-1', 'ticket DEMO-2', 'ticket GP-1'])
  assert.deepEqual(await find('warenkorb', '&limit=1'), ['ticket DEMO-1'])
  assert.deepEqual(await find('%_'), [])
  for (const query of ['q=', 'q=%20', '', 'q=x&limit=101']) {
    assert.equal((await board.agentRaw('agent-1', 'GET', `/agent/search?${query}`)).status, 400, query)
  }
})

test('the snippet is at the right place in a long text', async (t) => {
  const board = await Board.create(t)
  // The search form of each text is longer or shorter than the text, over several blocks.
  const texts = ['plain ', 'ﬁ… ', 'a\u0301\u0302 ', '😀', 'x😀 é한']
  for (const text of texts) {
    const description = `${text.repeat(5000).slice(0, 9_999)}. Needle here ${text.repeat(100)}`
    await board.createTicket('Hay', { status: 'backlog', description: description.toWellFormed() })
  }
  const hits = await board.agent<SearchHit[]>('agent-1', 'GET', '/agent/search?q=needle')
  assert.equal(hits.length, texts.length)
  for (const { snippet } of hits) {
    const before = snippet.indexOf('Needle')
    assert.ok(before > 30 && before <= 62, `${before}: ${snippet}`)
  }
})

test('a snippet shows the text around the first word on one line', async (t) => {
  const board = await Board.create(t)
  const description = `${'ä\u0301 ﬁ 😀\n'.repeat(100)}the Needle is here\n${'after '.repeat(100)}`
  await board.createTicket('Hay', { status: 'backlog', description })
  await board.createTicket('Only the needle title', { status: 'backlog', description: 'Short' })
  const hits = await board.agent<SearchHit[]>('agent-1', 'GET', '/agent/search?q=needle')
  assert.deepEqual(hits.map(({ snippet }) => snippet.length < 170), [true, true])
  assert.equal(hits[0]!.snippet, 'Short')
  assert.match(hits[1]!.snippet, /^….*😀 the Needle is here after after .*…$/u)
  assert.ok(hits[1]!.snippet.isWellFormed())

  const result = await runCli(board.home, ['search', 'needle', 'title', '--project', 'DEMO'])
  assert.equal(result.stdout, 'DEMO-2  ticket  Only the needle title\n  Short\n')
  assert.equal((await runCli(board.home, ['search', 'nothing', '--all'])).stdout, 'Nothing found.\n')
})
