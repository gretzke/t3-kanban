// Rare states for the development: messages that did not arrive, a missing chat, stopped standing tasks, long lists.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { HUMAN, type App } from '../../src/server/app.ts'
import { registerDispatcher } from '../../src/server/dispatcher.ts'
import { addDoc, updateDoc } from '../../src/server/docs.ts'
import { saveLoss } from '../../src/server/losses.ts'
import { notifyNotDelivered, notifyStandingFailed } from '../../src/server/notifications.ts'
import { askQuestion, answerQuestion, withdrawQuestion } from '../../src/server/questions.ts'
import { projectById } from '../../src/server/projects.ts'
import {
  createStanding,
  editStanding,
  endByTime,
  pause,
  pauseStanding,
  startStanding,
} from '../../src/server/standing.ts'
import { addComment, createTicket, ticketByKey, type NewTicket } from '../../src/server/tickets.ts'
import type { StandingEnd } from '../../src/shared/types.ts'
import type { FakeT3 } from '../../tests/fake-t3-store.ts'
import { FakeShop } from '../../tests/fake-shop.ts'
import { agent, DAY, HOUR, setDelivery, type Player, type ProjectStory } from './player.ts'

const GONE = 'Thread is no longer available'
const UNCERTAIN = 'The T3 Code database cannot be read, so it is not known whether the message arrived'

/** "attic" has no orchestrator chat, those of "kite" and "night" are settled and gone, "switchpath" lost its dispatcher. */
export function tellStates(player: Player, fake: FakeT3): void {
  const attic = player.project('attic')
  const night = player.project('night')
  const kite = player.project('kite')

  kite.ticket(12 * DAY, 'Weigh the frame parts', { tags: ['frames'] }).claim(11 * DAY).move(10 * DAY, 'review', 'Each part has its weight in the list.')
  player.at(3 * DAY, () => fake.settle('kite-chat-1'))
  player.at(2 * HOUR, () => todo(kite, 'Show the wind range of each kite', { tags: ['shop'], priority: 'high' }))

  player.at(5 * HOUR, () => {
    const key = todo(attic, 'Scan both sides of a photo', { tags: ['scanner'] })
    addComment(player.app, HUMAN, key, { clientId: null, body: 'Skip an empty back.', mediaIds: [] })
  })
  attic.ticket(4 * HOUR, 'Read the date on the back', { tags: ['text'], status: 'backlog' }).claim(3 * HOUR)
  player.at(3 * HOUR, () => {
    const { key } = askQuestion(player.app, attic.chat, projectById(player.app, 'attic'), {
      question: 'Keep a scan with a fold?',
      options: ['Keep', 'Scan again'],
      context: '',
      recommended: null,
      ticketKey: null,
      blocking: false,
      mediaIds: [],
    })
    const answered = answerQuestion(player.app, HUMAN, key, { text: 'Keep it, and mark the fold.' })
    setDelivery(player.app, answered.delivery, 'uncertain', UNCERTAIN)
  })

  player.at(50, () => fail(player, todo(night, 'Water only after sunset', { priority: 'high' }), 'failed'))
  player.at(45, () => fail(player, todo(night, 'Tell me about frost before 22:00'), 'uncertain'))
  player.at(40, async () => {
    const { key } = askQuestion(player.app, night.chat, projectById(player.app, 'night'), {
      question: 'Does the sensor report Fahrenheit?',
      options: ['Yes', 'No'],
      context: '',
      recommended: null,
      ticketKey: null,
      blocking: false,
      mediaIds: [],
    })
    await withdrawQuestion(player.app, night.chat, key, 'The export has the unit in its first line.')
  })
  player.at(40, () => fake.removeThread('night-chat-1'))
  player.at(39, () => fake.setPending('kiln-chat-1', true))

  player.at(30, () => addDispatcher(player, fake, 'sideband'))
  player.at(30, () => {
    const dispatcher = addDispatcher(player, fake, 'switchpath')
    todo(player.project('switchpath'), 'Show the wind along a route', { tags: ['map'] })
    fake.endThread(dispatcher, 'archived_at')
    saveLoss(player.app, dispatcher, { reason: 'gone', since: new Date().toISOString(), runId: null })
  })
  player.draft(190, { projectId: 'kiln', title: 'Show the time difference at the peak', priority: 'high' })

  // A doc with each element of Markdown, in the archive.
  const cart = night.ticket(30 * DAY, 'Keep the cart still while the prices load', { tags: ['shop'] })
  cart.claim(29 * DAY)
  player.at(29 * DAY, () => {
    const { key } = addDoc(player.app, night.chat, cart.key, { title: 'Price display', body: 'Reserve a row.' })
    updateDoc(player.app, night.chat, key, {
      title: 'Price display in the cart',
      body: readFileSync(join(import.meta.dirname, 'price-display.md'), 'utf8'),
    })
  })
  cart.move(28 * DAY, 'done').archive(20 * DAY)

  // More than one page of the archive.
  for (const format of ['WAV', 'FLAC', 'AIFF', 'MP3', 'AAC', 'Opus', 'ALAC']) {
    for (const task of ['Read the cover', 'Read cue points', 'Check the length', 'Find silence', 'Keep the titles', 'Keep the date', 'Read the artist']) {
      night.ticket(41 * DAY, `${task} of a ${format} file`, { tags: ['import'], byAgent: true, status: 'done' }).archive(40 * DAY)
    }
  }
  player.at(30, () => stoppedTasks(player))
  tasksWithEnd(player)
}

/** A buffer and a dispatcher below the orchestrator chat. */
function addDispatcher({ app }: Player, fake: FakeT3, projectId: string): string {
  const [buffer, dispatcher] = [`${projectId}-buffer`, `${projectId}-dispatcher`]
  fake.agents.add({ id: buffer, parent: `${projectId}-chat-1`, title: 'Buffer' })
  fake.addAgentThread({ id: dispatcher, parent: buffer, projectId, title: 'Dispatcher' })
  registerDispatcher(app, agent(dispatcher), projectById(app, projectId), false)
  return dispatcher
}

function todo(project: ProjectStory, title: string, fields: Partial<NewTicket> = {}): string {
  const empty = { clientId: null, description: '', tags: [], mediaIds: [], claim: false }
  const { app } = project.player
  return createTicket(app, HUMAN, { ...empty, ...fields, projectId: project.id, title, status: 'todo' }).key
}

/** The message about this ticket did not arrive, or nobody knows. */
function fail({ app }: Player, key: string, state: 'failed' | 'uncertain'): void {
  const { id: ticketId, project_id: projectId, title } = ticketByKey(app, key)
  const message = app.db.get<{ id: number }>('SELECT message_id AS id FROM message_items WHERE ticket_id = ?', ticketId)!
  const error = state === 'failed' ? GONE : UNCERTAIN
  setDelivery(app, { id: message.id, state: 'pending', reason: null, error: null }, state, error)
  notifyNotDelivered(app, { messageId: message.id, retries: 0, projectId, ticketId, title: `${key} ${title}`, error })
}

// The worker only prints invented data.
function createTask(app: App, name: string, instructions: string, end: StandingEnd | null = null): string {
  return createStanding(app, agent('night-chat-1'), 'night', {
    name,
    instructions,
    permissions: ['Read(logs/*)'],
    check: { kind: 'script', script: "#!/bin/sh\necho 'New report'" },
    workerCommand: ['/usr/bin/printf', '%s', JSON.stringify({ result: 'done', log: 'Read the report.' })],
    model: 'demo',
    end,
  }).key
}

/** The first one ended at its time. The second one still runs. */
function tasksWithEnd(player: Player): void {
  const { app } = player
  let ended = ''
  player.at(3 * DAY, () => {
    ended = createTask(app, 'Watch the beta', 'Report errors of the beta.', { kind: 'after', minutes: 2 * DAY })
    startStanding(app, HUMAN, ended, 1, true)
  })
  player.at(DAY, () => endByTime(app, Number(ended.slice(2))))
  player.at(HOUR, () => {
    const end: StandingEnd = { kind: 'after', minutes: 3 * DAY }
    startStanding(app, HUMAN, createTask(app, 'Watch the new sensor', 'Report each gap in the log.', end), 1, true)
  })
}

function stoppedTasks({ app }: Player): void {
  const create = (name: string, instructions: string) => createTask(app, name, instructions)

  const changed = create('Read the garden log', 'Read each log.\nReport missing temperatures.')
  startStanding(app, HUMAN, changed, 1, true)
  editStanding(app, agent('night-chat-1'), changed, {
    permissions: ['Read(logs/*)', 'Read(sensors/*)'],
    intervalMinutes: 30,
    instructions: 'Read each log.\nReport missing temperatures and broken sensors.',
  })

  const failed = create('Read the weather', 'Report frost for the next night.')
  startStanding(app, HUMAN, failed, 1, true)
  const id = Number(failed.slice(2))
  const error = 'The weather service did not answer.'
  app.db.tx(() => {
    pause(app, id, 'board', 'failures')
    app.db.run('UPDATE standing_tasks SET failures = 3, error = ? WHERE id = ?', error, id)
    const time = new Date().toISOString()
    for (let left = 2; left >= 0; left--) {
      const run = app.db.insert(
        `INSERT INTO standing_runs (standing_id, version, kind, started_at, ended_at, outcome, error)
         VALUES (?, 1, 'check', ?, ?, 'failed', ?)`,
        id,
        time,
        time,
        error,
      )
      if (left === 0) notifyStandingFailed(app, { id, project_id: 'night', name: 'Read the weather' }, run, 3, 'Paused')
    }
  })

  const paused = create('Count the seeds', 'Tell me when a kind runs out.')
  startStanding(app, HUMAN, paused, 1, true)
  pauseStanding(app, HUMAN, paused, undefined)

  const shop = new FakeShop(join(app.home, 'fake-shop'))
  shop.comment(shop.open({ author: shop.settings.login }), 'Add a test for a cancelled order.')
  shop.save()
  createStanding(app, agent('night-chat-1'), 'night', {
    name: 'Watch the shop reviews',
    instructions: 'Report new reviews and failed checks. Ask before you merge a change.',
    permissions: ['Bash(gh pr view * --repo acme/shop)'],
    check: { kind: 'prs', repos: ['acme/shop'], author: '@me', events: ['approval', 'comments', 'checks'], withBots: false },
    workerCommand: ['/usr/bin/printf', '%s', JSON.stringify({ result: 'done', log: 'Read the reviews.' })],
    env: { PATH: shop.path },
    model: 'demo',
  })
}

/** Many tickets on the board, to test the scrolling. */
export function tellMany(player: Player, count: number): void {
  const kinds = ['field recordings', 'interviews', 'drum loops', 'voice notes', 'stems', 'mixes', 'live sets', 'mono tracks']
  const tasks = ['Keep the markers', 'Read the cover', 'Skip silence', 'Check the channels', 'Restore the tags', 'Find clipping', 'Check the length']
  for (let i = 0; i < count; i++) {
    const title = `${tasks[i % tasks.length]} of ${kinds[Math.floor(i / tasks.length) % kinds.length]}, part ${i + 1}`
    player.project('sideband').ticket(10 * HOUR, title, { tags: ['import'], byAgent: true, status: 'backlog' })
  }
}
