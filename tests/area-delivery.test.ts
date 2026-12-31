import assert from 'node:assert/strict'
import { test } from 'node:test'
import { HUMAN } from '../src/server/app.ts'
import { renewOrHandOver, repairDispatcher, sendNote } from '../src/server/dispatcher.ts'
import { listAgents } from '../src/server/agents.ts'
import { startOrchestrator } from '../src/server/orchestrator.ts'
import { projectById } from '../src/server/projects.ts'
import { agentIn, AreaApp, type Part } from './area-app.ts'
import { DEMO } from './harness.ts'
import { MINUTE } from './schedule-app.ts'

/** Who gets the messages of each part of a project. The end of each case shows that no other thread got one. */

const handOverNow = (a: AreaApp, id: string) => renewOrHandOver(a.app, agentIn(id), projectById(a.app, DEMO))

/** A new ticket, a comment, an urgent change of a ticket in progress and a due ticket. */
async function allKinds(a: AreaApp, part: Part): Promise<string[]> {
  const first = a.create(part)
  await a.deliver()
  a.comment(first, 'Hello')
  await a.deliver()
  a.claim(first)
  a.edit(first, { priority: 'urgent' })
  await a.deliver()
  const due = a.create(part, { startAt: a.world.now(MINUTE) })
  await a.run(MINUTE)
  // A second round, so that a repeat would show up.
  a.pass()
  await a.run()
  return [`+${first}`, `${first}:Hello`, `!${first}`, `+${due}`]
}

interface Setup {
  part?: Part
  chats?: Part[]
  begin?(a: AreaApp): void | Promise<void>
  /** Null if all of them wait. */
  receiver: string | null
  /** The main orchestrator gets them in place of the sub-project. */
  isForMain?: true
  error?: string | null
  /** Null while the board waits for the next dispatcher after a handover. */
  reason?: 'no_dispatcher' | null
}

const SETUPS: Record<string, Setup> = {
  'a sub-project with a live chat': { begin: (a) => a.addDispatcher(null), receiver: 'web' },
  'a sub-project with a dispatcher': { begin: (a) => a.addDispatcher('Web'), receiver: 'web-d' },
  'a sub-project that never had a chat': { chats: [null, 'Api'], receiver: 'main', isForMain: true },
  'a sub-project without a chat, and main has a dispatcher': {
    chats: [null, 'Api'],
    begin: (a) => a.addDispatcher(null),
    receiver: 'main-d',
    isForMain: true,
  },
  'a sub-project whose chat was cleared': {
    begin(a) {
      a.addDispatcher('Web')
      a.register('Web', null)
    },
    receiver: 'main',
    isForMain: true,
  },
  'no sub-project': { part: null, receiver: 'main' },
  'no sub-project, and main has a dispatcher': { part: null, begin: (a) => a.addDispatcher(null), receiver: 'main-d' },
  'a sub-project whose chat is settled': { begin: (a) => a.settle('web'), receiver: 'main', isForMain: true },
  'a sub-project whose chat is settled, with a dispatcher': {
    begin(a) {
      a.addDispatcher('Web')
      a.settle('web')
    },
    receiver: 'main',
    isForMain: true,
  },
  'a sub-project whose chat is archived': { begin: (a) => a.end('web'), receiver: 'main', isForMain: true },
  'a sub-project whose chat is archived and whose dispatcher works': {
    begin(a) {
      a.addDispatcher('Web')
      a.end('web')
    },
    receiver: 'web-d',
  },
  'a sub-project whose chat and dispatcher are archived': {
    async begin(a) {
      a.addDispatcher('Web')
      a.end('web')
      a.end('web-d')
      await a.minutes(1)
    },
    receiver: 'main',
    isForMain: true,
  },
  'a sub-project whose chat is archived and whose dispatcher failed': {
    async begin(a) {
      a.addDispatcher('Web')
      a.t3.addTurn('web-d', { status: 'failed', endedAt: a.world.now() })
      a.end('web')
      // Both wakes of the board fail too.
      await a.minutesFailing(31)
      assert.deepEqual([a.got['web-d']!.length, a.got.web], [2, undefined])
    },
    receiver: 'main',
    isForMain: true,
  },
  'a sub-project whose chat is archived and whose dispatcher handed over': {
    begin(a) {
      a.addDispatcher('Web')
      handOverNow(a, 'web-d')
      a.end('web')
    },
    receiver: null,
    reason: null,
  },
  'a live chat whose dispatcher is archived': {
    begin(a) {
      a.addDispatcher('Web')
      a.end('web-d')
    },
    receiver: null,
    reason: 'no_dispatcher',
  },
  'a live chat whose dispatcher handed over': {
    begin(a) {
      a.addDispatcher('Web')
      handOverNow(a, 'web-d')
    },
    receiver: null,
    reason: null,
  },
  'main is settled, and the sub-project works': { begin: (a) => a.settle('main'), receiver: 'web' },
  'main is archived, and the sub-project works': { begin: (a) => a.end('main'), receiver: 'web' },
  'both are settled': {
    begin(a) {
      a.settle('main')
      a.settle('web')
    },
    receiver: null,
    error: 'The orchestrator chat of Web is settled in T3 Code.',
  },
  'the sub-project is settled, and main has no chat': {
    chats: ['Web'],
    begin: (a) => a.settle('web'),
    receiver: null,
    error: 'The orchestrator chat of Web is settled in T3 Code.',
  },
  'the sub-project is archived, and main is settled': {
    begin(a) {
      a.settle('main')
      a.end('web')
    },
    receiver: null,
    error: 'The orchestrator chat of Web is archived or deleted.',
  },
  'the sub-project has no chat, and main is settled': {
    chats: [null],
    begin: (a) => a.settle('main'),
    receiver: null,
    error: 'The orchestrator chat is settled in T3 Code.',
  },
  'the sub-project has no chat, and the board starts one for main': {
    chats: [],
    begin(a) {
      a.world.isOnline = false
      startOrchestrator(a.app, HUMAN, DEMO, null)
    },
    receiver: null,
    error: 'The board is starting an orchestrator chat for Demo.',
  },
  'the sub-project is archived, and the board starts a chat for main': {
    chats: ['Web'],
    begin(a) {
      a.end('web')
      a.world.isOnline = false
      startOrchestrator(a.app, HUMAN, DEMO, null)
    },
    receiver: null,
    error: 'The board is starting an orchestrator chat for Demo.',
  },
  'no sub-project, and main is settled next to a sub-project that works': {
    part: null,
    begin: (a) => a.settle('main'),
    receiver: null,
    error: 'The orchestrator chat is settled in T3 Code.',
  },
}

for (const [name, { part = 'Web', chats, begin, receiver, isForMain, error = null, reason = 'no_orchestrator' }] of Object.entries(SETUPS)) {
  test(`${name}: ${receiver === null ? 'all waits' : `${receiver} gets it`}`, async (t) => {
    const a = await AreaApp.open(t, chats)
    await begin?.(a)
    await a.deliver()
    const before = a.got
    const all = await allKinds(a, part)
    const got = a.got
    if (receiver === null) {
      assert.deepEqual(got, before)
      const { state, reason: shown, error: text } = a.delivery('DEMO-1')!
      assert.deepEqual([state, shown, text], ['pending', reason, error])
      return
    }
    const texts = isForMain ? all.map((text) => `${text} for Web`) : all
    assert.deepEqual(got, { ...before, [receiver]: [...(before[receiver] ?? []), ...texts] })
  })
}

test('nobody can get a ticket: it goes out once to the first chat that registers', async (t) => {
  for (const part of ['Web', null] as Part[]) {
    const a = await AreaApp.open(t, [])
    a.create('Web')
    await a.deliver()
    const { state, reason, error } = a.delivery('DEMO-1')!
    assert.deepEqual([state, reason, error], ['pending', 'no_orchestrator', null])
    a.register(part)
    await a.deliver()
    // The first chat that can get it has it. The chat of the sub-project hears of a free ticket again when it comes.
    assert.deepEqual(a.got, part === null ? { main: ['+DEMO-1 for Web'] } : { web: ['+DEMO-1'] })
    t.mock.timers.reset()
  }
})

test('a due ticket without anybody starts one main chat, and one with a settled chat of the sub-project starts none', async (t) => {
  const a = await AreaApp.open(t, ['Web'])
  a.t3.allowStart()
  a.settle('web')
  a.create('Web', { startAt: a.world.now(MINUTE) })
  await a.minutes(3)
  assert.equal(a.world.starts, 0)
  a.register('Web', null)
  await a.minutes(2)
  assert.equal(a.world.starts, 1)
  const [chat] = a.t3.startedThreads(DEMO)
  assert.equal(a.area(null).chat, chat)
  assert.equal(a.t3.messages(chat!).length, 2)
  assert.match(a.t3.messages(chat!)[1]!, /The sub-project Web has no orchestrator chat now, so you get its messages\./)
})

test('a chat of a sub-project that is reopened gets the next ticket, and nothing again', async (t) => {
  for (const [close, open] of [
    [(a: AreaApp) => a.settle('web'), (a: AreaApp) => a.settle('web', false)],
    [(a: AreaApp) => a.end('web'), (a: AreaApp) => a.end('web', false)],
  ] as const) {
    const a = await AreaApp.open(t)
    a.create('Web')
    await a.deliver()
    close(a)
    a.create('Web')
    await a.deliver()
    open(a)
    await a.deliver()
    a.create('Web')
    await a.deliver()
    assert.deepEqual(a.got, { web: ['+DEMO-1', '+DEMO-3'], main: ['+DEMO-2 for Web'] })
    t.mock.timers.reset()
  }
})

test('a message that waits for a chat goes to main when the user settles this chat', async (t) => {
  const a = await AreaApp.open(t)
  a.wait('web')
  a.create('Web')
  a.create('Web', { status: 'backlog' })
  a.comment('DEMO-2', 'Hello')
  await a.deliver()
  a.settle('web')
  a.pass()
  await a.deliver()
  assert.deepEqual(a.got, { main: ['+DEMO-1 DEMO-2:Hello for Web'] })
})

test('a chat that registers for a sub-project gets the free tickets that main was told about, once', async (t) => {
  const a = await AreaApp.open(t, [null])
  a.create('Web')
  a.create('Web', { parentKey: 'DEMO-1' })
  a.create('Web')
  a.create('Web')
  a.create(null)
  await a.deliver()
  a.claim('DEMO-3')
  a.archive('DEMO-4')
  const main = ['+DEMO-1 +DEMO-2 +DEMO-3 +DEMO-4 for Web', '+DEMO-5']
  assert.deepEqual(a.got, { main })
  a.register('Web')
  await a.deliver()
  assert.deepEqual(a.got, { main, web: ['+DEMO-1 +DEMO-2'] })

  a.settle('web')
  await a.deliver()
  a.settle('web', false)
  await a.deliver()
  a.register('Web', 'old')
  await a.deliver()
  assert.deepEqual(a.got, { main, web: ['+DEMO-1 +DEMO-2'] })
})

/** The message to main is in the thread now, although the board did not find it before. */
const arriveLate = (a: AreaApp) => {
  const { ref } = a.app.db.get<{ ref: string }>('SELECT ref FROM messages ORDER BY id LIMIT 1')!
  a.t3.addMessage('main', `The board\n\nTickets in Todo:\n- DEMO-1 Ticket\n\nReference: ${ref}`)
}

for (const [name, prepare, main] of [
  ['the message to main arrives late', async (a) => (a.create('Web'), await a.failSend(), arriveLate(a)), ['+DEMO-1']],
  ['no message to main arrived', async (a) => (a.create('Web'), await a.failAll()), []],
  ['the main chat created the ticket', async (a) => void a.create('Web', {}, agentIn('main')), []],
  [
    'the main chat put the ticket into Todo',
    async (a) => a.move(a.create('Web', { status: 'backlog' }), 'todo', agentIn('main')),
    [],
  ],
] as [string, (a: AreaApp) => Promise<void>, string[]][]) {
  test(`a chat registers for a sub-project, and ${name}: it gets the ticket once`, async (t) => {
    const a = await AreaApp.open(t, [null])
    await prepare(a)
    a.register('Web')
    await a.deliver()
    a.pass()
    await a.deliver()
    const got = { ...(main.length > 0 ? { main } : {}), web: ['+DEMO-1'] }
    assert.deepEqual(a.got, got)
    a.register('Web', 'old')
    await a.deliver()
    a.pass()
    await a.deliver()
    assert.deepEqual(a.got, got)
  })
}

/* What an agent puts into Todo. */

test('an agent that puts a ticket into Todo tells the receiver only in another part of the project', async (t) => {
  const cases: [string, (a: AreaApp) => void, Record<string, string[]>][] = [
    ['main chat creates in Web', (a) => a.create('Web', {}, agentIn('main')), { 'web-d': ['+DEMO-1'] }],
    ['main dispatcher creates in Web', (a) => a.create('Web', {}, agentIn('main-d')), { 'web-d': ['+DEMO-1'] }],
    ['chat of Web creates in Web', (a) => a.create('Web', {}, agentIn('web')), {}],
    ['dispatcher of Web creates in Web', (a) => a.create('Web', {}, agentIn('web-d')), {}],
    ['chat of Web creates in main', (a) => a.create(null, {}, agentIn('web')), { 'main-d': ['+DEMO-1'] }],
    ['worker names Web', (a) => a.create('Web', {}, agentIn('worker')), { 'web-d': ['+DEMO-1'] }],
    ['worker creates in main', (a) => a.create(null, {}, agentIn('worker')), {}],
    ['worker names Web in Backlog', (a) => a.create('Web', { status: 'backlog' }, agentIn('worker')), {}],
    ['worker claims it', (a) => a.create('Web', { claim: true }, agentIn('worker')), {}],
    [
      'main chat moves one of Web to Todo',
      (a) => a.move(a.create('Web', { status: 'backlog' }), 'todo', agentIn('main')),
      { 'web-d': ['+DEMO-1'] },
    ],
    ['worker moves one of Web to Todo', (a) => a.move(a.create('Web', { status: 'backlog' }), 'todo', agentIn('worker')), {}],
    [
      'main chat restores one of Web',
      (a) => {
        const key = a.create('Web', {}, agentIn('web'))
        a.archive(key)
        a.restore(key, agentIn('main'))
      },
      { 'web-d': ['+DEMO-1'] },
    ],
  ]
  for (const [name, act, got] of cases) {
    const a = await AreaApp.open(t)
    a.addDispatcher(null)
    a.addDispatcher('Web')
    act(a)
    await a.deliver()
    assert.deepEqual(a.got, got, name)
    t.mock.timers.reset()
  }
})

test('without a sub-project no ticket of an agent causes a message', async (t) => {
  const a = await AreaApp.open(t, [null])
  a.delete('Web')
  a.delete('Api')
  const key = a.create(null, {}, agentIn('worker'))
  a.create(null, { subProjectId: null }, agentIn('main'))
  a.move(key, 'backlog', agentIn('worker'))
  a.move(key, 'todo', agentIn('main'))
  a.edit(key, { subProjectId: null }, agentIn('worker'))
  a.archive(key)
  a.restore(key, agentIn('worker'))
  await a.deliver()
  assert.deepEqual(a.got, {})
})

/* Answers. */

test('an answer goes to the thread that gets the messages of the part of the asker', async (t) => {
  type Row = [asker: string, begin: (a: AreaApp) => unknown, receiver: string | null, isForMain?: boolean]
  const none = () => {}
  const clear = (a: AreaApp) => a.register('Web', null)
  const settle = (a: AreaApp) => a.settle('web')
  const archive = (a: AreaApp) => a.end('web')
  const remove = (a: AreaApp) => a.delete('Web')
  const order = (a: AreaApp) => {
    archive(a)
    startOrchestrator(a.app, HUMAN, DEMO, a.id('Web'))
  }
  const hide = (a: AreaApp) => a.app.db.run('UPDATE projects SET hidden = 1 WHERE id = ?', DEMO)
  const withoutMain = (begin: (a: AreaApp) => void) => (a: AreaApp) => {
    begin(a)
    a.register(null, null)
  }
  const rows: Row[] = [
    ...(['web', 'old'] as const).flatMap((asker): Row[] => [
      [asker, none, 'web'],
      [asker, (a) => a.addDispatcher('Web'), 'web-d'],
      [asker, settle, 'main', true],
      [asker, archive, 'main', true],
      [asker, clear, 'main', true],
      [asker, remove, 'main'],
      [asker, withoutMain(settle), null],
    ]),
    // Nobody else is there, so the thread that asked gets it. But not the registered one that is gone.
    ['old', withoutMain(archive), 'old'],
    ['web', withoutMain(archive), null],
    ['old', withoutMain(clear), 'old'],
    ['old', withoutMain(remove), 'old'],
    ['web-d', (a) => a.addDispatcher('Web'), 'web-d'],
    ['old-d', (a) => a.addDispatcher('Web'), 'web-d'],
    ['old-d', settle, 'main', true],
    ['old-d', clear, 'main', true],
    ['old-d', remove, 'main'],
    // The dispatcher, and one that handed over to api-d, with each state of the chat.
    ...(
      [
        [none, 'web-d', 'api-d'],
        [archive, 'web-d', 'api-d'],
        [settle, 'main', 'main'],
        [remove, 'main', 'main'],
        [order, null, null],
        [hide, 'web-d', 'api-d'],
        [withoutMain(archive), 'web-d', 'api-d'],
        [withoutMain(settle), null, null],
        [withoutMain(remove), 'web-d', null],
      ] as const
    ).flatMap(([change, working, handedOver]): Row[] => {
      const isForMain = change === settle
      return [
        ['web-d', (a) => (a.addDispatcher('Web'), change(a)), working, isForMain],
        ['web-d', (a) => (a.addDispatcher('Web'), handOverNow(a, 'web-d'), a.addDispatcher('Web', 'api-d'), change(a)), handedOver, isForMain],
      ]
    }),
    // The next one did not register yet.
    ['web-d', (a) => (a.addDispatcher('Web'), handOverNow(a, 'web-d')), null],
    ['web', hide, 'web'],
    ['old', hide, 'old'],
    ['main', settle, 'main'],
    ['main', (a) => a.settle('main'), null],
    ['worker', settle, 'worker'],
    ['worker', remove, 'worker'],
  ]
  for (const [index, [asker, begin, receiver, isForMain]] of rows.entries()) {
    const a = await AreaApp.open(t, [null, 'Api'])
    a.t3.addThread({ id: 'worker', projectId: DEMO, title: 'Worker' })
    a.register('Web', 'old')
    a.register('Web')
    a.addDispatcher('Web', 'old-d')
    a.register('Web', null)
    a.register('Web')
    begin(a)
    a.answer(asker)
    a.pass()
    await a.deliver()
    const text = `The user answered question Q-1 on the kanban board.${isForMain ? ' for Web' : ''}`
    assert.deepEqual(a.got, receiver === null ? {} : { [receiver]: [text] }, `row ${index}: ${asker}`)
    t.mock.timers.reset()
  }
})

/* The dispatcher and the agents of each part. */

test('notes, the loss of a dispatcher and stalls stay in their part of the project', async (t) => {
  const a = await AreaApp.open(t)
  a.t3.behave({ turn: { status: 'completed' } })
  a.addDispatcher(null)
  a.addDispatcher('Web')
  const project = projectById(a.app, DEMO)
  assert.deepEqual([a.area(null).dispatcher, a.area('Web').dispatcher], ['main-d', 'web-d'])

  sendNote(a.app, agentIn('web'), project, 'For Web')
  sendNote(a.app, agentIn('main'), project, 'For main')
  await a.deliver()
  const note = (label: string) => `Message from the orchestrator chat of ${label}, for you as the dispatcher. The chat talks with the user.`
  assert.deepEqual(a.got, { 'main-d': [note('Demo')], 'web-d': [note('Demo / Web')] })

  const start = a.world.now()
  a.t3.agents.addRunning({ id: 'web-owner', parent: 'web-d', title: 'Owner of Web' }, start)
  a.t3.agents.addRunning({ id: 'main-owner', parent: 'main', title: 'Owner of main' }, start)
  await a.minutes(21)
  assert.deepEqual(
    ['main', 'main-d', 'web', 'web-d'].map((thread) => a.t3.messages(thread).filter((text) => text.startsWith('Agents without')).map((text) => /"(.*?)"/.exec(text)![1])),
    [[], ['Owner of main'], [], ['Owner of Web']],
  )
  const agentsOf = (part: Part) => listAgents(a.app, project, new Date(), true, a.id(part)).agents.map(({ title }) => title)
  assert.ok(agentsOf('Web').includes('Owner of Web') && !agentsOf('Web').includes('Owner of main'))
  assert.ok(agentsOf(null).includes('Owner of main') && !agentsOf(null).includes('Owner of Web'))

  a.end('web-d')
  await a.minutes(12)
  assert.deepEqual(a.textsOf('web'), [])
  repairDispatcher(a.app, HUMAN, { projectId: DEMO, subProjectId: a.id('Web') })
  await a.deliver()
  assert.deepEqual(a.textsOf('web'), ['The user pressed "Start again" on the kanban board. The dispatcher of Demo / Web is archived or deleted.'])
  assert.deepEqual(a.textsOf('main'), [])
  a.create(null)
  a.create('Web')
  await a.deliver()
  assert.equal(a.textsOf('main-d').at(-1), '+DEMO-1')
  assert.equal(a.delivery('DEMO-2')!.reason, 'no_dispatcher')
  a.addDispatcher('Web', 'old-d')
  await a.deliver()
  assert.deepEqual(a.textsOf('old-d'), ['+DEMO-2'])
})

test('the main chat becomes the one of a sub-project while a stall waits for it: it hears of the stall there', async (t) => {
  const a = await AreaApp.open(t, [null])
  a.t3.behave({ turn: { status: 'completed' } })
  a.t3.agents.addRunning({ id: 'owner', parent: 'main', title: 'Owner' }, a.world.now())
  a.wait('main')
  await a.minutes(21)
  assert.deepEqual([a.messages.map(({ news }) => news), a.got], [['stalls'], {}])
  a.register(null, null)
  a.register('Web', 'main')
  a.wait('main', false)
  await a.minutes(2)
  assert.deepEqual(a.t3.messages('main').map((text) => text.split('"')[1]), ['Owner'])
  assert.deepEqual(a.messages.map(({ state }) => state), ['sent'])
})

test('a handover in one part does not touch the other one', async (t) => {
  const a = await AreaApp.open(t)
  a.addDispatcher(null)
  a.addDispatcher('Web')
  assert.match(handOverNow(a, 'web-d').instructions, /REPLACE/)
  a.create('Web')
  a.create(null)
  await a.deliver()
  assert.deepEqual(a.got, { 'main-d': ['+DEMO-2'] })
  sendNote(a.app, agentIn('web-d'), projectById(a.app, DEMO), 'One more thing')
  a.addDispatcher('Web', 'old-d')
  await a.deliver()
  assert.deepEqual(a.textsOf('old-d').toSorted(), ['+DEMO-1', 'Message from the dispatcher before you, which handed over.'])
  assert.deepEqual(Object.keys(a.got).toSorted(), ['main-d', 'old-d'])
})

test('the offer of a dispatcher is for each chat that never had one', async (t) => {
  const a = await AreaApp.open(t)
  a.app.config = { ...a.app.config, dispatcher: 'offer' }
  a.addDispatcher(null)
  a.register(null, null)
  a.register(null)
  a.create(null)
  a.create('Web')
  await a.deliver()
  const hasOffer = (thread: string) => a.t3.messages(thread).map((text) => text.includes('the user wants that a dispatcher takes'))
  assert.deepEqual([hasOffer('main'), hasOffer('web')], [[false], [true]])
})

test('the look for messages of other parts uses the indexes of the open and of the failed ones', async (t) => {
  const a = await AreaApp.open(t)
  const { db } = a.app
  const queries = new Set<string>()
  const all = db.all.bind(db)
  t.mock.method(db, 'all', (query: string, ...values: never[]) => {
    queries.add(query)
    return all(query, ...values)
  })
  a.create('Web')
  await a.deliver()
  const [query, ...others] = [...queries].filter((text) => /'failed'/.test(text) && /is_obsolete = 1 OR/.test(text))
  assert.deepEqual(others, [])
  const plan = db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`).map(({ detail }) => detail).filter((detail) => /^(SCAN|SEARCH) m\b/.test(detail))
  assert.deepEqual(plan.map((detail) => /INDEX (\w+)/.exec(detail)?.[1]).toSorted(), ['messages_failed', 'messages_open'])
})

test('the delivery of one ticket needs no scan of all messages', async (t) => {
  const a = await AreaApp.open(t)
  const key = a.create('Web')
  await a.deliver()
  const { db } = a.app
  const queries = new Set<string>()
  const get = db.get.bind(db)
  t.mock.method(db, 'get', (query: string, ...values: never[]) => {
    queries.add(query)
    return get(query, ...values)
  })
  assert.equal(a.delivery(key)!.state, 'sent')
  const plans = [...queries].filter((query) => /\bmessages\b/.test(query)).flatMap((query) => db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`))
  assert.ok(plans.some(({ detail }) => /^SEARCH messages\b/.test(detail)))
  assert.deepEqual(plans.filter(({ detail }) => /^SCAN messages\b/.test(detail)), [])
})
