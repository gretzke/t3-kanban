// Fills a data folder with invented demo data and a fake T3 Code. It starts no thread.
import { createReadStream, existsSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import type { IncomingMessage } from 'node:http'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { HUMAN, type Actor, type App } from '../src/server/app.ts'
import { defaultHome, loadConfig } from '../src/server/config.ts'
import { openDatabase } from '../src/server/db.ts'
import { takeLock } from '../src/server/lock.ts'
import { createLog } from '../src/server/log.ts'
import { uploadMedia } from '../src/server/media.ts'
import { notifyTicket, readNotifications } from '../src/server/notifications.ts'
import { latestPickup, markFailed, markStarted, setPickupState } from '../src/server/pickups.ts'
import { projectById, refreshProjects } from '../src/server/projects.ts'
import { answerQuestion, askQuestion, withdrawQuestion, type NewQuestion } from '../src/server/questions.ts'
import { T3Cli } from '../src/server/t3-cli.ts'
import { T3Db } from '../src/server/t3-db.ts'
import { addComment, claimTicket, createTicket, moveTicket, ticketByKey, type NewTicket } from '../src/server/tickets.ts'
import type { DeliveryState, ThreadState } from '../src/shared/types.ts'
import type { FakeT3 } from '../tests/fake-t3-store.ts'
import { createFakeT3 } from '../tests/harness.ts'
import { DEV_PORT, devHome } from './dev-home.ts'

const REPO = fileURLToPath(new URL('..', import.meta.url))
const PHOTO = join(REPO, 'scripts/demo/photo.jpg')
const CLIP = join(REPO, 'scripts/demo/clip.mp4')
const HOUR = 3_600_000

const PROJECTS = [
  { id: 'demo-shop', title: 'Demo shop', icon: 'shopping-cart', color: 'blue' },
  { id: 'garden-planner', title: 'Garden planner', icon: 'sprout', color: 'green' },
  { id: 'recipe-box', title: 'Recipe box', icon: 'cooking-pot', color: 'orange' },
  { id: 'weather-station', title: 'Weather station', icon: 'cloud-sun', color: 'cyan' },
]

const home = devHome()
const fake = prepareFolder()
const app = await openApp()
await seedDemoShop()
await seedGardenPlanner()
await seedRecipeBox()
seedMany(Number(process.env.KANBAN_SEED_TICKETS ?? 12))
finish()
console.log(`Demo data is in ${home}`)

function prepareFolder(): FakeT3 {
  if (home === defaultHome()) throw new Error('This is the folder of the installed board. Set KANBAN_HOME.')
  const folder = join(home, 'fake-t3')
  if (existsSync(home)) {
    if (!existsSync(folder)) throw new Error(`${home} exists and has no demo data. Set KANBAN_HOME to a new folder.`)
    takeLock(home).close()
    rmSync(home, { recursive: true })
  }
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  const { t3 } = createFakeT3(
    folder,
    PROJECTS.map(({ id, title, icon, color }) => ({
      id,
      title,
      root: `/home/you/projects/${id}`,
      icon: { kind: 'lucide', name: icon, color },
    })),
  )
  // A list that never ends keeps the ticket with the state "starting" in that state.
  t3.behave({ list: { holdProjects: ['demo-shop'] } })
  return t3
}

async function openApp(): Promise<App> {
  const settings = {
    localPort: DEV_PORT,
    tailnetPort: DEV_PORT + 1,
    t3Command: join(fake.folder, 't3'),
    t3Database: fake.t3Database,
    timing: { t3CallMs: 2 ** 31 - 1, graceMs: 1000, monitorMs: 5000, showMs: 10_000 },
  }
  writeFileSync(join(home, 'config.json'), `${JSON.stringify(settings, null, 2)}\n`)
  const { config } = loadConfig(home)
  const log = createLog(home)
  const created: App = {
    home,
    command: 'kanban',
    config,
    db: await openDatabase(home),
    log,
    t3: new T3Cli(config),
    t3db: new T3Db(config.t3Database, log),
  }
  refreshProjects(created)
  return created
}

function agent(threadId: string): Actor {
  return { type: 'agent', threadId }
}

function ticket(projectId: string, title: string, fields: Partial<NewTicket> = {}, actor: Actor = HUMAN): string {
  const empty = { description: '', status: 'backlog' as const, tags: [], mediaIds: [], claim: false }
  return createTicket(app, actor, { clientId: null, projectId, title, ...empty, ...fields }).key
}

async function upload(file: string, name = basename(file)): Promise<string> {
  const headers = { 'x-file-name': encodeURIComponent(name), 'content-length': String(statSync(file).size) }
  const request = Object.assign(createReadStream(file), { headers }) as unknown as IncomingMessage
  return (await uploadMedia(app, HUMAN, request)).id
}

function comment(key: string, actor: Actor, body: string, mediaIds: string[] = []): number {
  return addComment(app, actor, key, { clientId: null, body, mediaIds }).id
}

/** Gives a ticket in Todo a thread that already runs in the fake T3 Code. */
function start(key: string, state: ThreadState = 'running', error: string | null = null): Actor {
  const { id, title, project_id: projectId } = ticketByKey(app, key)
  const threadId = `thread-${key.toLowerCase()}`
  fake.addThread({ id: threadId, projectId, title: `${key} ${title}` })
  app.db.tx(() => {
    const pickup = latestPickup(app, id)!
    app.db.run('UPDATE pickups SET attempt_at = created_at WHERE id = ?', pickup.id)
    markStarted(app, pickup, threadId)
  })
  claimTicket(app, agent(threadId), key, false)
  if (state === 'needs_input') fake.setPending(threadId, true)
  if (state === 'ended' || state === 'waiting_answer') fake.setStatus(threadId, 'completed')
  if (state === 'failed') fake.setStatus(threadId, 'failed', error ? { error } : {})
  app.db.run(
    'UPDATE tickets SET thread_state = ?, thread_error = ?, thread_run_id = ? WHERE id = ?',
    state,
    error,
    `run:${threadId}:1`,
    id,
  )
  if (state === 'ended' || state === 'failed') {
    const current = ticketByKey(app, key)
    const dedupe = `${current.status_changed_at}:${latestPickup(app, id)!.id}`
    notifyTicket(app, current, 'thread_ended', dedupe, error ? `Thread failed: ${error}` : 'Thread ended')
  }
  return agent(threadId)
}

function ask(actor: Actor, projectId: string, question: string, options: string[], fields: Partial<NewQuestion> = {}) {
  const empty = { context: '', recommended: null, ticketKey: null, blocking: false, mediaIds: [] }
  return askQuestion(app, actor, projectById(app, projectId), { question, options, ...empty, ...fields }).key
}

function setDelivery(column: 'comment_id' | 'question_number', id: number, state: DeliveryState, error: string | null) {
  app.db.run(
    `UPDATE deliveries SET state = ?, error = ?, attempts = 1, attempt_at = created_at WHERE ${column} = ?`,
    state,
    error,
    id,
  )
}

function age(key: string, hours: number): void {
  const { id } = ticketByKey(app, key)
  const time = new Date(Date.now() - hours * HOUR).toISOString()
  app.db.run('UPDATE tickets SET created_at = :time, updated_at = :time WHERE id = :id', { time, id })
}

async function seedDemoShop(): Promise<void> {
  const project = 'demo-shop'
  const checkout = ticket(project, 'Checkout button jumps on small phones', {
    status: 'todo',
    description:
      'The button moves when the price loads.\n\n**Steps**\n\n1. Open the cart on a small phone\n2. Change the quantity\n\nThe video shows it. The code is in `cart/summary.tsx`.',
    tags: ['checkout', 'mobile'],
    mediaIds: [await upload(PHOTO, 'cart.jpg'), await upload(CLIP, 'jumping-button.mp4')],
  })
  const worker = start(checkout)
  comment(checkout, worker, 'The price has no fixed height. I reserve the space and add a test for 320 px.')
  const human = comment(checkout, HUMAN, 'Also check the gift card row please.')
  setDelivery('comment_id', human, 'sent', null)
  comment(checkout, worker, 'Gift card row fixed too. This is the new state.', [await upload(PHOTO, 'after.jpg')])
  age(checkout, 5)

  const payment = ticket(project, 'Add a second payment provider', { status: 'todo', tags: ['checkout', 'backend'] })
  start(payment, 'needs_input')
  comment(payment, HUMAN, 'Start with the sandbox account.')
  age(payment, 3)

  const starting = ticket(project, 'Show delivery dates in the cart', { status: 'todo', tags: ['checkout'] })
  app.db.tx(() => {
    const pickup = latestPickup(app, ticketByKey(app, starting).id)!
    app.db.run('UPDATE pickups SET attempt_at = ? WHERE id = ?', new Date().toISOString(), pickup.id)
    setPickupState(app, pickup, 'starting')
  })
  ticket(project, 'Compress the product photos', { status: 'todo', tags: ['performance'] })
  ticket(project, 'Search finds plural forms', { status: 'todo', tags: ['search'] })

  const reviewer = agent('thread-review')
  const review = ticket(project, 'Order mail in dark mode', { status: 'backlog', tags: ['mail'] }, reviewer)
  claimTicket(app, reviewer, review, false)
  moveTicket(app, reviewer, review, {
    status: 'review',
    comment: {
      body: '## Result\n\n- Colors follow the system setting\n- Tested in three mail apps\n\nThe old template is still in `mail/legacy`.',
      mediaIds: [await upload(PHOTO, 'mail-dark.jpg')],
    },
  })
  ask(worker, project, 'Which date format do you want in the cart?', ['Tue, 5 January', '05.01.', 'In 2 days'], {
    context: 'The cart has space for about 14 characters on a small phone. The order mail uses the long format.',
    recommended: 0,
    ticketKey: checkout,
  })
}

async function seedGardenPlanner(): Promise<void> {
  const project = 'garden-planner'
  const failed = ticket(project, 'Import plants from a table', { status: 'todo', tags: ['import'] })
  app.db.tx(() => markFailed(app, latestPickup(app, ticketByKey(app, failed).id)!, 'T3 Code is not running'))
  age(failed, 8)

  const waiting = ticket(project, 'Calendar for sowing and harvest', { status: 'todo', tags: ['calendar', 'design'] })
  const planner = start(waiting, 'waiting_answer')
  ask(planner, project, 'How should the calendar show a month?', ['Grid with 7 columns', 'List of weeks', 'Timeline'], {
    context: 'A grid has no space for plant names at phone width. A list needs more scrolling.',
    recommended: 1,
    ticketKey: waiting,
    blocking: true,
    mediaIds: [await upload(PHOTO, 'calendar-drafts.jpg')],
  })

  const answered = ask(planner, project, 'Do you want to keep the old beds?', ['Yes', 'No'], { ticketKey: waiting })
  answerQuestion(app, HUMAN, answered, { text: 'Yes, but hide them in the overview.' })
  setDelivery('question_number', numberOf(answered), 'uncertain', 'The T3 Code database cannot be read, so it is not known whether the message arrived')

  const ended = ticket(project, 'Frost warning for the next night', { status: 'todo', tags: ['weather'] })
  start(ended, 'ended')
  const unclear = comment(ended, HUMAN, 'Use the forecast of 18:00.')
  setDelivery('comment_id', unclear, 'uncertain', 'The T3 Code database cannot be read, so it is not known whether the message arrived')
  age(ended, 26)

  const broken = ticket(project, 'Share a bed plan as an image', { status: 'todo', tags: ['design'] })
  start(broken, 'failed', 'The usage limit of the provider is reached')
  const lost = comment(broken, HUMAN, 'Portrait format is enough.')
  setDelivery('comment_id', lost, 'failed', 'Thread is no longer available')
}

async function seedRecipeBox(): Promise<void> {
  const project = 'recipe-box'
  const writer = agent('thread-recipes')
  fake.addThread({ id: 'thread-recipes', projectId: project, title: 'Recipe box orchestrator' })
  const claimed = ticket(project, 'Scale amounts for the number of guests', { tags: ['recipes'] }, writer)
  claimTicket(app, writer, claimed, false)

  const done = ask(writer, project, 'Round amounts to whole grams?', ['Yes', 'Only above 10 g'], { recommended: 1 })
  answerQuestion(app, HUMAN, done, { option: 1 })
  setDelivery('question_number', numberOf(done), 'sent', null)
  const withdrawn = ask(writer, project, 'Which unit for liquids?', ['ml', 'cups'])
  await withdrawQuestion(app, writer, withdrawn, 'The settings already have a unit.', async () => project)
  readNotifications(app, HUMAN, 'all')
  ask(writer, project, 'Can I delete the empty test recipes?', ['Delete them', 'Keep them'], { blocking: true })

  const finished = ticket(project, 'Print view for one recipe', { tags: ['print'] }, writer)
  moveTicket(app, writer, finished, { status: 'review' })
  moveTicket(app, HUMAN, finished, { status: 'done' })
}

function seedMany(count: number): void {
  const statuses = ['backlog', 'done', 'review'] as const
  const topics = ['Tidy up the settings', 'Faster start screen', 'Better empty lists', 'Update the help pages']
  const tags = ['design', 'performance', 'docs']
  for (let index = 0; index < count; index++) {
    const project = PROJECTS[index % PROJECTS.length]!
    const key = ticket(project.id, `${topics[index % topics.length]} ${Math.floor(index / topics.length) + 1}`, {
      status: statuses[index % statuses.length]!,
      tags: [tags[index % tags.length]!],
    })
    age(key, 30 + index)
  }
}

function numberOf(questionKey: string): number {
  return Number(questionKey.slice(2))
}

function finish(): void {
  app.db.run(
    `INSERT INTO threads (thread_id, project_id, link, seen_at)
     SELECT DISTINCT thread_id, project_id, 'https://app.example.com/threads/' || thread_id, created_at
     FROM (SELECT thread_id, project_id, created_at FROM tickets UNION SELECT thread_id, project_id, created_at FROM questions)
     WHERE thread_id IS NOT NULL GROUP BY thread_id
     ON CONFLICT (thread_id) DO UPDATE SET link = excluded.link, project_id = excluded.project_id`,
  )
}
