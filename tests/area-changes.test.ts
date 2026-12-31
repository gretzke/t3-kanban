import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Actor } from '../src/server/app.ts'
import { agentIn, AreaApp, chatOf, type Part } from './area-app.ts'
import { MINUTE } from './schedule-app.ts'

/*
 * A ticket gets another sub-project while a message about it is in some state. Each case is a sequence and the messages
 * that each thread has at the end, so a second message or one to a wrong thread is an error too.
 */

type Got = Record<string, string[]>
/** Without chats all three parts have one. */
interface Case {
  chats?: Part[]
  run(a: AreaApp): Promise<unknown>
  got: Got
}

/** The first ticket of the project. */
const T = 'DEMO-1'
const HOUR_LATER = 60 * MINUTE

function table(cases: Record<string, Case>): void {
  for (const [name, { chats, run, got }] of Object.entries(cases)) {
    test(name, async (t) => {
      const a = await AreaApp.open(t, chats)
      await run(a)
      // A retry that is left would come now.
      for (let round = 0; round < 2; round++) {
        a.pass()
        await a.deliver()
      }
      assert.deepEqual(a.got, got)
      assert.deepEqual(a.app.db.all('PRAGMA foreign_key_check'), [])
    })
  }
}

/* The state of the message about the ticket when the change comes. Lost is a message that did not arrive. */

const STATES: Record<string, { reach(a: AreaApp, from: Part): Promise<void>; isLost: boolean; after?(a: AreaApp, from: Part): Promise<void> }> = {
  'in the quiet time': { isLost: true, reach: async () => {} },
  'the chat waits for input': {
    isLost: true,
    async reach(a, from) {
      a.wait(chatOf(from))
      await a.deliver()
    },
    after: async (a, from) => a.wait(chatOf(from), false),
  },
  'is sent and arrives': {
    isLost: false,
    reach: (a) => a.startSend(),
    after: (a) => a.finishSend(),
  },
  'is sent and does not arrive': {
    isLost: true,
    reach: (a) => a.startSend(true),
    after: (a) => a.finishSend(),
  },
  'waits after an attempt': { isLost: true, reach: (a) => a.failSend() },
  'has failed': { isLost: true, reach: (a) => a.failAll() },
  'was sent': { isLost: false, reach: (a) => a.deliver() },
}

const WAYS: [Part, Part][] = [
  [null, 'Web'],
  ['Web', null],
  ['Web', 'Api'],
]

const labelOf = (part: Part) => part ?? 'main'

table(
  Object.fromEntries(
    Object.entries(STATES).flatMap(([state, { reach, after, isLost }]) =>
      WAYS.flatMap(([from, to]): [string, Case][] => {
        const [old, target] = [chatOf(from), chatOf(to)]
        const start = async (a: AreaApp) => {
          a.create(from)
          await reach(a, from)
        }
        return [
          [
            `${labelOf(from)} to ${labelOf(to)}, the message ${state}`,
            {
              async run(a) {
                await start(a)
                a.give(T, to)
                await after?.(a, from)
              },
              got: { ...(isLost ? {} : { [old]: [`+${T}`] }), [target]: [`+${T}`] },
            },
          ],
          [
            `${labelOf(from)} to ${labelOf(to)} and back at once, the message ${state}`,
            {
              async run(a) {
                await start(a)
                a.give(T, to)
                a.give(T, from)
                await after?.(a, from)
              },
              got: { [old]: [`+${T}`] },
            },
          ],
          [
            `${labelOf(from)} to ${labelOf(to)} and back after a while, the message ${state}`,
            {
              async run(a) {
                await start(a)
                a.give(T, to)
                await after?.(a, from)
                await a.deliver()
                a.give(T, from)
              },
              got: { [old]: isLost ? [`+${T}`] : [`+${T}`, `+${T}`], [target]: [`+${T}`] },
            },
          ],
        ]
      }),
    ),
  ),
)

/* The main orchestrator gets the tickets of both, so it hears of the ticket once. */

table(
  Object.fromEntries(
    Object.entries(STATES).map(([state, { reach, after }]): [string, Case] => {
      const hadNoAttempt = state === 'in the quiet time' || state === 'the chat waits for input'
      return [
        `Web to Api with the same receiver, the message ${state}`,
        {
          chats: [null],
          async run(a) {
            a.create('Web')
            await reach(a, null)
            a.give(T, 'Api')
            await after?.(a, null)
            // A failed message stays the decision of the user.
            if (state === 'has failed') a.retry(a.messages[0]!.id)
          },
          got: { main: [`+${T} for ${hadNoAttempt ? 'Api' : 'Web'}`] },
        },
      ]
    }),
  ),
)

/* An uncertain message. */

async function unclear(a: AreaApp, from: Part): Promise<number> {
  a.create(from)
  await a.startSend(true)
  await a.finishSend(true)
  assert.equal(a.delivery(T)!.state, 'uncertain')
  const id = a.messages.at(-1)!.id
  a.give(T, from === null ? 'Web' : null)
  return id
}

const openNotifications = (a: AreaApp) =>
  a.world.notifications().filter(({ ticketKey, isRead }) => ticketKey === T && !isRead).length

table({
  'an uncertain message: the new receiver is told, and the notification ends': {
    async run(a) {
      await unclear(a, null)
      assert.equal(openNotifications(a), 0)
      await a.deliver()
      assert.equal(a.delivery(T)!.state, 'sent')
    },
    got: { web: [`+${T}`] },
  },
  'an uncertain message, there and back at once: the user decides again': {
    async run(a) {
      const id = await unclear(a, null)
      a.give(T, null)
      await a.deliver()
      assert.deepEqual(a.got, {})
      assert.equal(a.delivery(T)!.state, 'uncertain')
      assert.equal(openNotifications(a), 1)
      a.retry(id)
    },
    got: { main: [`+${T}`] },
  },
  'an uncertain message to a sub-project, then a retry': {
    async run(a) {
      const id = await unclear(a, 'Web')
      a.retry(id)
    },
    got: { main: [`+${T}`] },
  },
})

/* Who changed it. */

const setUp = async (a: AreaApp) => {
  a.addDispatcher(null)
  a.addDispatcher('Web')
  a.create(null)
  await a.deliver()
}
const changedBy = (actor: Actor, isTold: boolean): Case => ({
  async run(a) {
    await setUp(a)
    a.give(T, 'Web', actor)
  },
  got: { 'main-d': [`+${T}`], ...(isTold ? { 'web-d': [`+${T}`] } : {}) },
})

table({
  'the user gives it to Web': changedBy({ type: 'human' }, true),
  'the main chat gives it to Web': changedBy(agentIn('main'), true),
  'the main dispatcher gives it to Web': changedBy(agentIn('main-d'), true),
  'another agent gives it to Web': changedBy(agentIn('worker'), true),
  'an agent without a thread gives it to Web': changedBy({ type: 'agent', threadId: null }, true),
  'the chat of Api gives it to Web': changedBy(agentIn('api'), true),
  'the chat of Web takes it': changedBy(agentIn('web'), false),
  'the dispatcher of Web takes it': changedBy(agentIn('web-d'), false),
})

/* What else waits for the ticket. */

table({
  'a comment that waits moves with the ticket': {
    async run(a) {
      a.create(null, { status: 'backlog' })
      a.wait('main')
      a.comment(T, 'Hello')
      await a.deliver()
      a.give(T, 'Web')
      a.wait('main', false)
    },
    got: { web: [`${T}:Hello`] },
  },
  'a comment that did not arrive moves with the ticket': {
    async run(a) {
      a.create(null, { status: 'backlog' })
      a.comment(T, 'Hello')
      await a.failSend()
      a.give(T, 'Web')
    },
    got: { web: [`${T}:Hello`] },
  },
  'a comment that arrives during the change stays where it is': {
    async run(a) {
      a.create(null, { status: 'backlog' })
      a.comment(T, 'Hello')
      await a.startSend()
      a.give(T, 'Web')
      await a.finishSend()
    },
    got: { main: [`${T}:Hello`] },
  },
  'only the ticket that changed leaves a message with two': {
    async run(a) {
      a.create(null)
      a.create(null)
      a.comment(T, 'Hello')
      await a.failSend()
      a.give(T, 'Web')
    },
    got: { main: ['+DEMO-2'], web: [`+${T} ${T}:Hello`] },
  },
  'an urgent change that waits goes to the new receiver, also after a claim': {
    async run(a) {
      a.create(null)
      await a.deliver()
      a.wait('main')
      a.edit(T, { priority: 'urgent' })
      await a.deliver()
      a.give(T, 'Web')
      a.claim(T)
      a.wait('main', false)
    },
    got: { main: [`+${T}`], web: [`!${T}`] },
  },
  'an urgent change of a ticket in progress': {
    async run(a) {
      a.create(null)
      await a.deliver()
      a.claim(T)
      a.edit(T, { priority: 'urgent' })
      await a.failSend()
      a.give(T, 'Web')
    },
    got: { main: [`+${T}`], web: [`!${T}`] },
  },
  'an urgent change in the same edit': {
    async run(a) {
      a.create(null)
      await a.deliver()
      a.edit(T, { priority: 'urgent', subProjectId: a.id('Web') })
    },
    got: { main: [`+${T}`], web: [`+${T}`] },
  },
  'a sub-ticket moves with its parent': {
    async run(a) {
      a.create(null)
      a.create(null, { parentKey: T })
      await a.deliver()
      a.give(T, 'Web')
      assert.equal(a.ticket('DEMO-2').subProject!.name, 'Web')
    },
    got: { main: [`+${T} +DEMO-2`], web: [`+${T} +DEMO-2`] },
  },
  'a new parent in another sub-project': {
    async run(a) {
      a.create('Web', { status: 'backlog' })
      a.create(null)
      await a.deliver()
      a.edit('DEMO-2', { parentKey: T })
      assert.equal(a.ticket('DEMO-2').subProject!.name, 'Web')
    },
    got: { main: ['+DEMO-2'], web: ['+DEMO-2'] },
  },
  'a ticket without its parent keeps the sub-project': {
    async run(a) {
      a.create('Web', { status: 'backlog' })
      a.create(null, { parentKey: T })
      await a.deliver()
      a.edit('DEMO-2', { parentKey: null })
      assert.equal(a.ticket('DEMO-2').subProject!.name, 'Web')
    },
    got: { web: ['+DEMO-2'] },
  },
  'a ticket that is not in Todo or not free: nobody is told': {
    async run(a) {
      a.create(null, { status: 'backlog' })
      a.create(null)
      await a.deliver()
      a.claim('DEMO-2')
      a.give(T, 'Web')
      a.give('DEMO-2', 'Web')
    },
    got: { main: ['+DEMO-2'] },
  },
})

/* Then something else happens. */

table({
  'then the user settles the new chat before its message': {
    async run(a) {
      a.create('Web')
      a.wait('api')
      await a.deliver()
      a.give(T, 'Api')
      await a.deliver()
      a.settle('api')
      a.wait('api', false)
    },
    got: { web: [`+${T}`], main: [`+${T} for Api`] },
  },
  'then a claim before the send': {
    async run(a) {
      a.create(null)
      await a.deliver()
      a.give(T, 'Web')
      a.claim(T)
    },
    got: { main: [`+${T}`] },
  },
  'then archive and restore': {
    async run(a) {
      a.create(null)
      await a.deliver()
      a.give(T, 'Web')
      a.archive(T)
      a.restore(T)
    },
    got: { main: [`+${T}`], web: [`+${T}`] },
  },
  'then the delete of the sub-project before the send: the main chat has it already': {
    async run(a) {
      a.create(null)
      await a.deliver()
      a.give(T, 'Web')
      a.delete('Web')
    },
    got: { main: [`+${T}`] },
  },
  'then the delete of the sub-project after the send': {
    async run(a) {
      a.create(null)
      await a.deliver()
      a.give(T, 'Web')
      await a.deliver()
      a.delete('Web')
    },
    got: { main: [`+${T}`, `+${T}`], web: [`+${T}`] },
  },
  'then a new server': {
    async run(a) {
      a.create(null)
      await a.deliver()
      a.give(T, 'Web')
      await a.deliver()
      a.world.restart()
    },
    got: { main: [`+${T}`], web: [`+${T}`] },
  },
})

/* A ticket with a start time. */

/** The last turn of the thread fails, and then the pause before the repeat is over. */
async function repeat(a: AreaApp, thread: string, minutes: number): Promise<void> {
  a.t3.setTurn(thread, { status: 'failed', endedAt: a.world.now() })
  await a.run(minutes * MINUTE)
}

const scheduled = async (a: AreaApp, part: Part) => {
  a.create(part, { startAt: a.world.now(MINUTE) })
  await a.run(MINUTE)
}

table({
  'a due ticket: the repeats after a failed turn go to the new chat': {
    async run(a) {
      await scheduled(a, null)
      a.t3.setTurn('main', { status: 'failed', endedAt: a.world.now() })
      a.give(T, 'Web')
      await a.run(2 * MINUTE)
      await repeat(a, 'web', 2)
      await a.run(HOUR_LATER)
    },
    got: { main: [`+${T}`], web: [`+${T}`, `+${T}`] },
  },
  'a due ticket changes before its time': {
    async run(a) {
      a.create(null, { startAt: a.world.now(MINUTE) })
      a.give(T, 'Web')
      await a.run(MINUTE)
    },
    got: { web: [`+${T}`] },
  },
  'a due ticket whose message waits after an attempt': {
    async run(a) {
      a.create(null, { startAt: a.world.now(MINUTE) })
      a.t3.behave({ send: { fail: 'before' } })
      await a.run(MINUTE)
      a.t3.behave({})
      a.give(T, 'Web')
      await a.run()
    },
    got: { web: [`+${T}`] },
  },
  'the new chat takes a due ticket itself: no repeat': {
    async run(a) {
      await scheduled(a, null)
      a.give(T, 'Web', agentIn('web'))
      a.t3.setTurn('main', { status: 'failed', endedAt: a.world.now() })
      await a.run(HOUR_LATER)
    },
    got: { main: [`+${T}`] },
  },
})


/* The examples of the decision. */

table({
  'example 1: main has it, Web waits for input, and the user settles Web': {
    async run(a) {
      a.create(null)
      await a.deliver()
      a.wait('web')
      a.give(T, 'Web')
      await a.deliver()
      a.settle('web')
      a.wait('web', false)
    },
    got: { main: [`+${T}`] },
  },
  'example 2: the message to main did not arrive, and Web takes the ticket itself': {
    async run(a) {
      a.create(null)
      await a.failSend()
      a.give(T, 'Web', agentIn('web'))
      await a.deliver()
      assert.deepEqual(a.messages, [])
    },
    got: {},
  },
  'example 3: uncertain in main, told in Web, back to main, then a retry': {
    async run(a) {
      const id = await unclear(a, null)
      await a.deliver()
      a.give(T, null)
      await a.deliver()
      assert.deepEqual(a.got, { web: [`+${T}`], main: [`+${T}`] })
      a.retry(id)
      await a.deliver()
      assert.ok(!a.messages.some((message) => message.id === id))
    },
    got: { web: [`+${T}`], main: [`+${T}`] },
  },
  'example 4: a comment failed in Web, the ticket goes to Api, Web is settled and main has no chat': {
    chats: ['Web', 'Api'],
    async run(a) {
      a.create('Web', { status: 'backlog' })
      a.comment(T, 'Hello')
      await a.failAll()
      a.settle('web')
      a.give(T, 'Api')
    },
    got: { api: [`${T}:Hello`] },
  },
  'example 5: the message to main waits after an attempt, Web has no chat, archive and restore': {
    chats: [null],
    async run(a) {
      a.create(null)
      await a.failSend()
      a.give(T, 'Web')
      a.archive(T)
      a.restore(T)
    },
    got: { main: [`+${T}`] },
  },
  'example 6: main has it, Web waits for input, archive and restore, then the user settles Web': {
    async run(a) {
      a.create(null)
      await a.deliver()
      a.wait('web')
      a.give(T, 'Web')
      await a.deliver()
      a.archive(T)
      a.restore(T)
      await a.deliver()
      a.settle('web')
      a.wait('web', false)
    },
    got: { main: [`+${T}`] },
  },
  'example 7: the repeat of a due ticket waits in main, and Web gets a chat': {
    chats: [null],
    async run(a) {
      await scheduled(a, 'Web')
      a.wait('main')
      await repeat(a, 'main', 2)
      a.register('Web')
      a.wait('main', false)
      await a.run()
      await repeat(a, 'web', 2)
    },
    got: { main: [`+${T} for Web`], web: [`+${T}`, `+${T}`] },
  },
  'example 9: three sends to main, then there and back': {
    async run(a) {
      await scheduled(a, null)
      await repeat(a, 'main', 2)
      await repeat(a, 'main', 6)
      assert.equal(a.got.main!.length, 3)
      a.wait('web')
      a.give(T, 'Web')
      await a.deliver()
      a.give(T, null)
      a.wait('web', false)
      for (const minutes of [31, 121, 600]) await repeat(a, 'main', minutes)
    },
    got: { main: Array.from({ length: 5 }, () => `+${T}`) },
  },
})
