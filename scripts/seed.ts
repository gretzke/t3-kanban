// Fills a data folder with invented demo data and a fake T3 Code.
import { createHash } from 'node:crypto'
import { createReadStream, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import type { IncomingMessage } from 'node:http'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { HUMAN, type Actor, type App } from '../src/server/app.ts'
import { archiveTicket } from '../src/server/archive.ts'
import { addCommits } from '../src/server/commits.ts'
import { defaultHome, loadConfig } from '../src/server/config.ts'
import { openDatabase } from '../src/server/db.ts'
import { addDoc, updateDoc } from '../src/server/docs.ts'
import { takeLock } from '../src/server/lock.ts'
import { createLog } from '../src/server/log.ts'
import { uploadMedia } from '../src/server/media.ts'
import { notifyNotDelivered, readNotifications } from '../src/server/notifications.ts'
import { setOrchestrator } from '../src/server/orchestrator.ts'
import { projectById, refreshProjects } from '../src/server/projects.ts'
import {
  answerQuestion,
  askQuestion,
  withdrawQuestion,
  type NewQuestion,
} from '../src/server/questions.ts'
import { T3Cli } from '../src/server/t3-cli.ts'
import { T3Db } from '../src/server/t3-db.ts'
import {
  addComment,
  claimTicket,
  createTicket,
  getTicket,
  moveTicket,
  ticketByKey,
  type NewTicket,
} from '../src/server/tickets.ts'
import type { Comment, Delivery } from '../src/shared/types.ts'
import type { FakeT3 } from '../tests/fake-t3-store.ts'
import { createFakeT3 } from '../tests/harness.ts'
import { DEV_PORT, devHome } from './dev-home.ts'

const REPO = fileURLToPath(new URL('..', import.meta.url))
const PHOTO = join(REPO, 'scripts/demo/photo.jpg')
const CLIP = join(REPO, 'scripts/demo/clip.mp4')
const DESIGN_DOC = join(REPO, 'scripts/demo/price-display.md')
const HOUR = 3_600_000
/** More than one page of the archive. */
const ARCHIVED_TICKETS = 60
const GONE = 'Thread is no longer available'
const UNCERTAIN = 'The T3 Code database cannot be read, so it is not known whether the message arrived'

const PROJECTS = [
  { id: 'demo-shop', title: 'Demo shop', icon: 'shopping-cart', color: 'blue' },
  { id: 'garden-planner', title: 'Garden planner', icon: 'sprout', color: 'green' },
  { id: 'recipe-box', title: 'Recipe box', icon: 'cooking-pot', color: 'orange' },
  { id: 'weather-station', title: 'Weather station', icon: 'cloud-sun', color: 'cyan' },
]

/** The threads of each project in the fake T3 Code, newest first. The board can choose one as the orchestrator chat. */
const THREADS = [
  { title: 'Orchestrator', status: 'idle' },
  { title: 'Release notes for the next version', status: 'running' },
  { title: 'Why is the start screen slow?', status: 'completed' },
  { title: 'Plan the work for this month and collect all open points from the last review', status: 'waiting' },
  { title: 'Update the packages', status: 'failed' },
]

const home = devHome()
const fake = prepareFolder()
const app = await openApp()
await seedDemoShop()
await seedGardenPlanner()
await seedRecipeBox()
await seedWeatherStation()
seedArchive()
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
  for (const project of PROJECTS) {
    THREADS.forEach(({ title, status }, index) =>
      t3.addThread({
        id: `${project.id}-chat-${index + 1}`,
        projectId: project.id,
        title: index === 0 ? `${project.title} ${title.toLowerCase()}` : title,
        status,
        updatedAt: new Date(Date.now() - index * 7 * HOUR).toISOString(),
      }),
    )
    t3.addThread({ id: `${project.id}-subagent`, projectId: project.id, title: 'Subagent', delegated: true })
  }
  // The board shows each message as "sending" for this time.
  t3.behave({ send: { beforeMs: 1500 } })
  return t3
}

async function openApp(): Promise<App> {
  const settings = {
    localPort: DEV_PORT,
    tailnetPort: DEV_PORT + 1,
    t3Command: join(fake.folder, 't3'),
    t3Database: fake.t3Database,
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
    t3: new T3Cli(config, join(home, 'run')),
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

function comment(key: string, actor: Actor, body: string, mediaIds: string[] = []): Comment {
  return addComment(app, actor, key, { clientId: null, body, mediaIds })
}

/** The first chat of a project is its orchestrator chat. All its subagents use its thread id. */
function chatOf(projectId: string): Actor {
  return agent(`${projectId}-chat-1`)
}

/** Replaces the work of the outbox. */
function setDelivery(delivery: Delivery | null, state: 'sent' | 'failed' | 'uncertain', error: string | null = null) {
  app.db.run(
    `UPDATE messages SET state = ?, error = ?, attempts = 1, first_attempt_at = created_at, attempt_at = created_at,
       thread_id = COALESCE((SELECT thread_id FROM questions WHERE number = question_number),
         (SELECT orchestrator_thread_id FROM projects WHERE id = project_id))
     WHERE id = ?`,
    state,
    error,
    delivery!.id,
  )
}

/** A ticket of the user in Todo whose message has this state. */
function todo(projectId: string, title: string, state: 'sent' | 'failed' | 'uncertain', fields: Partial<NewTicket> = {}) {
  const key = ticket(projectId, title, { ...fields, status: 'todo' })
  const { delivery } = getTicket(app, HUMAN, key)
  const error = { sent: null, failed: GONE, uncertain: UNCERTAIN }[state]
  setDelivery(delivery, state, error)
  if (error !== null) {
    const about = { messageId: delivery!.id, retries: 0, projectId, ticketId: ticketByKey(app, key).id }
    notifyNotDelivered(app, { ...about, title: `${key} ${title}`, error })
  }
  return key
}

function ask(actor: Actor, projectId: string, question: string, options: string[], fields: Partial<NewQuestion> = {}) {
  const empty = { context: '', recommended: null, ticketKey: null, blocking: false, mediaIds: [] }
  return askQuestion(app, actor, projectById(app, projectId), { question, options, ...empty, ...fields }).key
}

function age(key: string, hours: number): void {
  const { id } = ticketByKey(app, key)
  const time = new Date(Date.now() - hours * HOUR).toISOString()
  app.db.run('UPDATE tickets SET created_at = :time, updated_at = :time WHERE id = :id', { time, id })
}

function commit(key: string, actor: Actor, subject: string, files: string[], hoursAgo: number): void {
  const hash = createHash('sha1').update(subject).digest('hex')
  const committedAt = new Date(Date.now() - hoursAgo * HOUR).toISOString()
  addCommits(app, actor, key, [{ hash, patchId: null, subject, committedAt, files }])
}

/** A question that the user answered, with the answer in the chat. */
function answered(actor: Actor, projectId: string, ticketKey: string, question: string, options: string[], answer: string) {
  const key = ask(actor, projectId, question, options, { ticketKey })
  const option = options.indexOf(answer)
  setDelivery(answerQuestion(app, HUMAN, key, option < 0 ? { text: answer } : { option }).delivery, 'sent')
}

/** Has an orchestrator chat that works. */
async function seedDemoShop(): Promise<void> {
  const project = 'demo-shop'
  await setOrchestrator(app, HUMAN, project, `${project}-chat-1`)
  const chat = chatOf(project)
  const checkout = todo(project, 'Checkout button jumps on small phones', 'sent', {
    description:
      'The button moves when the price loads.\n\n**Steps**\n\n1. Open the cart on a small phone\n2. Change the quantity\n\nThe video shows it. The code is in `cart/summary.tsx`.',
    tags: ['checkout', 'mobile'],
    mediaIds: [await upload(PHOTO, 'cart.jpg'), await upload(CLIP, 'jumping-button.mp4')],
  })
  claimTicket(app, chat, checkout, false)
  comment(checkout, chat, 'The price has no fixed height. I reserve the space and add a test for 320 px.')
  setDelivery(comment(checkout, HUMAN, 'Also check the gift card row please.').delivery, 'sent')
  comment(checkout, chat, 'Gift card row fixed too. This is the new state.', [await upload(PHOTO, 'after.jpg')])
  const doc = addDoc(app, chat, checkout, { title: 'Price display', body: '# Price display\n\nFirst idea: a skeleton.\n' })
  updateDoc(app, chat, doc.key, { body: '# Price display\n\nThe skeleton flickers. The row now reserves the space.\n' })
  updateDoc(app, chat, doc.key, { title: 'Price display in the cart', body: readFileSync(DESIGN_DOC, 'utf8') })
  addDoc(app, chat, checkout, { title: 'Test plan', body: '- [x] 320 px\n- [x] 390 px\n- [ ] Landscape\n' })
  commit(checkout, chat, 'fix: reserve the height of the price row', ['cart/summary.tsx', 'cart/summary.css'], 6)
  commit(checkout, chat, 'test: check the cart at 320 px', ['cart/summary.test.tsx'], 5)
  answered(chat, project, checkout, 'Where should the discount show?', ['Below the total', 'In each row'], 'Below the total')
  answered(chat, project, checkout, 'May the row grow for long names?', ['Yes', 'No'], 'Only up to two lines, then cut the name.')
  age(checkout, 5)

  const payment = todo(project, 'Add a second payment provider', 'sent', { tags: ['checkout', 'backend'] })
  claimTicket(app, agent(`${project}-chat-2`), payment, false)
  const lost = comment(payment, HUMAN, 'Start with the sandbox account.')
  setDelivery(lost.delivery, 'failed', GONE)
  age(payment, 3)

  todo(project, 'Show delivery dates in the cart', 'sent', { tags: ['checkout'] })
  todo(project, 'Compress the product photos', 'failed', { tags: ['performance'] })
  todo(project, 'Search finds plural forms', 'uncertain', { tags: ['search'] })

  const review = ticket(project, 'Order mail in dark mode', { status: 'backlog', tags: ['mail'] }, chat)
  claimTicket(app, chat, review, false)
  moveTicket(app, chat, review, {
    status: 'review',
    comment: {
      body: '## Result\n\n- Colors follow the system setting\n- Tested in three mail apps\n\nThe old template is still in `mail/legacy`.',
      mediaIds: [await upload(PHOTO, 'mail-dark.jpg')],
    },
  })
  ask(chat, project, 'Which date format do you want in the cart?', ['Tue, 5 January', '05.01.', 'In 2 days'], {
    context: 'The cart has space for about 14 characters on a small phone. The order mail uses the long format.',
    recommended: 0,
    ticketKey: checkout,
  })
}

/** Has no orchestrator chat, so its tickets and comments wait. */
async function seedGardenPlanner(): Promise<void> {
  const project = 'garden-planner'
  const planner = agent(`${project}-chat-2`)
  const waiting = ticket(project, 'Import plants from a table', { status: 'todo', tags: ['import'] })
  comment(waiting, HUMAN, 'The first row has the column names.')
  age(waiting, 8)
  ticket(project, 'Frost warning for the next night', { status: 'todo', tags: ['weather'] })

  const calendar = ticket(project, 'Calendar for sowing and harvest', { tags: ['calendar', 'design'] })
  claimTicket(app, planner, calendar, false)
  ask(planner, project, 'How should the calendar show a month?', ['Grid with 7 columns', 'List of weeks', 'Timeline'], {
    context: 'A grid has no space for plant names at phone width. A list needs more scrolling.',
    recommended: 1,
    ticketKey: calendar,
    blocking: true,
    mediaIds: [await upload(PHOTO, 'calendar-drafts.jpg')],
  })

  const beds = ask(planner, project, 'Do you want to keep the old beds?', ['Yes', 'No'], { ticketKey: calendar })
  const answer = { text: 'Yes, but hide them in the overview.' }
  setDelivery(answerQuestion(app, HUMAN, beds, answer).delivery, 'uncertain', UNCERTAIN)
  const soil = ask(planner, project, 'Which soil types do you need?', ['Three basic types', 'All types'])
  const { delivery } = answerQuestion(app, HUMAN, soil, { option: 0 })
  setDelivery(delivery, 'failed', GONE)
  const about = { messageId: delivery!.id, retries: 0, projectId: project, questionNumber: Number(soil.slice(2)) }
  notifyNotDelivered(app, { ...about, title: `${soil} Which soil types do you need?`, error: GONE })
}

/** Its orchestrator chat has an open T3 request, so the board waits with new messages. */
async function seedRecipeBox(): Promise<void> {
  const project = 'recipe-box'
  await setOrchestrator(app, HUMAN, project, `${project}-chat-1`)
  fake.setPending(`${project}-chat-1`, true)
  const chat = chatOf(project)
  const claimed = ticket(project, 'Scale amounts for the number of guests', { tags: ['recipes'] }, chat)
  claimTicket(app, chat, claimed, false)

  const done = ask(chat, project, 'Round amounts to whole grams?', ['Yes', 'Only above 10 g'], { recommended: 1 })
  setDelivery(answerQuestion(app, HUMAN, done, { option: 1 }).delivery, 'sent')
  const withdrawn = ask(chat, project, 'Which unit for liquids?', ['ml', 'cups'])
  await withdrawQuestion(app, chat, withdrawn, 'The settings already have a unit.')
  readNotifications(app, HUMAN, 'all')
  ask(chat, project, 'Can I delete the empty test recipes?', ['Delete them', 'Keep them'], { blocking: true })

  const finished = ticket(project, 'Print view for one recipe', { tags: ['print'] }, chat)
  moveTicket(app, chat, finished, { status: 'review' })
  moveTicket(app, HUMAN, finished, { status: 'done' })
  ticket(project, 'Photos in the shopping list', { status: 'todo', tags: ['design'] })
}

/** T3 Code cannot show its orchestrator chat any more, so each try fails. */
async function seedWeatherStation(): Promise<void> {
  const project = 'weather-station'
  await setOrchestrator(app, HUMAN, project, `${project}-chat-1`)
  fake.removeThread(`${project}-chat-1`)
  todo(project, 'Warn when a sensor is silent', 'failed', { tags: ['sensors'] })
  ticket(project, 'Show the rain of the last 24 hours', { status: 'todo', tags: ['charts'] })
}

/** Finished work with its rationale, and many small tickets below it. */
function seedArchive(): void {
  const project = 'recipe-box'
  const chat = chatOf(project)
  const topics = ['Rename a recipe', 'Sort by season', 'Smaller photos', 'Keep the screen on', 'Share a recipe']
  for (let index = ARCHIVED_TICKETS; index > 0; index--) {
    const { id } = PROJECTS[index % PROJECTS.length]!
    const key = ticket(id, `${topics[index % topics.length]} ${index}`, { status: 'done', tags: ['small'] }, chatOf(id))
    archive(key, 24 * (10 + index))
  }
  const units = ticket(project, 'Convert units without rounding errors', {
    status: 'done',
    tags: ['recipes'],
    description: 'Half a cup of milk became **118.294 ml**.',
  }, chat)
  addDoc(app, chat, units, {
    title: 'Why amounts are fractions',
    body: '# Why amounts are fractions\n\nA fraction keeps `1/3` exact. The display rounds it, the data does not.\n',
  })
  commit(units, chat, 'feat: store amounts as fractions', ['recipes/amount.ts', 'recipes/units.ts'], 24 * 9)
  answered(chat, project, units, 'How many digits do you want?', ['None above 10 g', 'Always one'], 'None above 10 g')
  comment(units, chat, 'All old recipes are converted.')
  archive(units, 24 * 8)
  const parked = ticket(project, 'Read recipes aloud', { tags: ['ideas'], description: 'Later, maybe.' })
  archive(parked, 24 * 2)
}

function archive(key: string, hoursAgo: number): void {
  archiveTicket(app, HUMAN, key)
  const time = new Date(Date.now() - hoursAgo * HOUR).toISOString()
  app.db.run('UPDATE tickets SET archived_at = ? WHERE id = ?', time, ticketByKey(app, key).id)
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

function finish(): void {
  for (const { id: projectId } of PROJECTS) {
    for (const { thread_id: id, title } of fake.threads(projectId)) {
      app.db.run(
        'INSERT OR IGNORE INTO threads (thread_id, project_id, link, title, seen_at) VALUES (?, ?, ?, ?, ?)',
        id,
        projectId,
        `https://app.example.com/threads/${id}`,
        title,
        new Date().toISOString(),
      )
    }
  }
}
