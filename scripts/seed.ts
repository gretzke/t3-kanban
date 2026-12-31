// Fills a data folder with invented demo data and a fake T3 Code.
import { createReadStream, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import type { IncomingMessage } from 'node:http'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { HUMAN, type Actor, type App } from '../src/server/app.ts'
import { archiveTicket } from '../src/server/archive.ts'
import { addCommits } from '../src/server/commits.ts'
import { addDoc, updateDoc } from '../src/server/docs.ts'
import { defaultHome, loadConfig } from '../src/server/config.ts'
import { registerDispatcher } from '../src/server/dispatcher.ts'
import { saveDraft } from '../src/server/drafts.ts'
import { createConnection } from '../src/server/connection.ts'
import { openDatabase } from '../src/server/db.ts'
import { takeLock } from '../src/server/lock.ts'
import { createLog } from '../src/server/log.ts'
import { saveLoss } from '../src/server/losses.ts'
import { uploadMedia } from '../src/server/media.ts'
import { notifyStandingFailed, notifyNotDelivered, readNotifications } from '../src/server/notifications.ts'
import { setOrchestrator } from '../src/server/orchestrator.ts'
import { projectById, refreshProjects } from '../src/server/projects.ts'
import {
  answerQuestion,
  askStandingQuestion,
  askQuestion,
  withdrawQuestion,
  type NewQuestion,
} from '../src/server/questions.ts'
import {
  createStanding,
  editStanding,
  endStanding,
  pause,
  pauseStanding,
  startStanding,
} from '../src/server/standing.ts'
import { newWatchState } from '../src/server/stalls.ts'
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
import type { Comment, Delivery, SaveDraftBody, StandingCheck } from '../src/shared/types.ts'
import { FakeShop } from '../tests/fake-shop.ts'
import type { FakeT3 } from '../tests/fake-t3-store.ts'
import { createFakeT3 } from '../tests/harness.ts'
import { DEV_PORT, devHome } from './dev-home.ts'

const REPO = fileURLToPath(new URL('..', import.meta.url))
const PHOTO = join(REPO, 'scripts/demo/photo.jpg')
const CLIP = join(REPO, 'scripts/demo/clip.mp4')
const HOUR = 3_600_000
const GONE = 'Thread is no longer available'
const UNCERTAIN = 'The T3 Code database cannot be read, so it is not known whether the message arrived'

const PROJECTS = [
  { id: 'sideband', title: 'Sideband', icon: 'audio-lines', color: 'violet' },
  { id: 'tidal', title: 'Tidal Atlas', icon: 'waves', color: 'blue' },
  { id: 'kiln', title: 'Kiln Log', icon: 'flame', color: 'orange' },
  { id: 'switchpath', title: 'Switchpath', icon: 'route', color: 'green' },
  { id: 'leaf', title: 'Leaf Index', icon: 'sprout', color: 'pink' },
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
await seedSideband()
await seedTides()
const curve = await seedKiln()
await seedRoutes()
seedLibrary()
seedStanding()
await seedDrafts(curve)
seedMany(Number(process.env.KANBAN_SEED_TICKETS ?? 0))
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
  t3.allowStart()
  return t3
}

async function openApp(): Promise<App> {
  const settings = {
    localPort: DEV_PORT,
    tailnetPort: DEV_PORT + 1,
    t3Command: join(fake.folder, 't3'),
    t3Database: fake.t3Database,
    t3DesktopStorage: join(home, 't3-desktop'),
    macPreferences: join(home, 'mac.plist'),
    connectionChecks: [],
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
    connection: createConnection(config, log),
    agentWatch: newWatchState(),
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

/** A buffer and a dispatcher below the orchestrator chat. */
function addDispatcher(projectId: string): string {
  const [buffer, dispatcher] = [`${projectId}-buffer`, `${projectId}-dispatcher`]
  fake.agents.add({ id: buffer, parent: `${projectId}-chat-1`, title: 'Buffer' })
  fake.addAgentThread({ id: dispatcher, parent: buffer, projectId, title: 'Dispatcher' })
  registerDispatcher(app, agent(dispatcher), projectById(app, projectId), false)
  return dispatcher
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
function todo(
  projectId: string,
  title: string,
  state: 'sent' | 'failed' | 'uncertain',
  fields: Partial<NewTicket> = {},
) {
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
  app.db.run(
    `UPDATE tickets SET created_at = :time, updated_at = :time, status_changed_at = :time,
     claimed_at = CASE WHEN claimed_at IS NOT NULL THEN :time END WHERE id = :id`,
    { time, id },
  )
}

function finish(): void {
  // Space out the demo conversations and the inbox.
  for (const table of ['comments', 'notifications']) {
    app.db.run(
      `UPDATE ${table} SET created_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now',
       printf('-%d minutes', 3 + 13 * ((SELECT MAX(id) FROM ${table}) - id)))`,
    )
  }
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

async function seedSideband() {
  const id = 'sideband'
  const chat = chatOf(id)
  await setOrchestrator(app, HUMAN, id, id + '-chat-1')
  addDispatcher(id)
  const loop = todo(id, 'Snap loop handles to zero crossings', 'sent', {
    description:
      'Dragging the end of a loop can leave a click at the seam. Snap to the closest crossing on release. Keep the playhead moving while I adjust the range.',
    tags: ['editor', 'audio'],
    priority: 'urgent',
    mediaIds: [await upload(PHOTO, 'loop-editor.jpg'), await upload(CLIP, 'loop-playback.mp4')],
  })
  claimTicket(app, chat, loop, false)
  comment(
    loop,
    chat,
    'I can reproduce the click with the pier recording. The right channel crosses zero 14 samples later.',
  )
  setDelivery(comment(loop, HUMAN, 'Keep the two channels in sync. A short fade is fine.').delivery, 'sent')
  comment(loop, chat, 'Both handles now move in stereo pairs. I’m checking the fade on very short loops.')
  const snap = ask(chat, id, 'Should holding Shift bypass snapping?', ['Bypass snapping', 'Keep snapping'], {
    ticketKey: loop,
  })
  setDelivery(answerQuestion(app, HUMAN, snap, { option: 0 }).delivery, 'sent')
  const doc = addDoc(app, chat, loop, {
    title: 'Finding a clean loop boundary',
    body: 'Search five milliseconds on either side of the handle for the closest zero crossing.',
  })
  updateDoc(app, chat, doc.key, {
    body: `A loop clicks when the last sample and the first sample have different amplitudes. Moving the boundary a few samples can remove that step without changing the rhythm.

## When the handle moves

During a drag, draw the selection at the pointer. On release, search **five milliseconds** in each direction. Holding Shift keeps the exact position.

| Sample rate | Search radius |
| --- | ---: |
| 44.1 kHz | 221 samples |
| 48 kHz | 240 samples |
| 96 kHz | 480 samples |

## Stereo recordings

Score both channels at the same sample index. Pick the smallest combined discontinuity. If two candidates tie, use the closer one.

\`\`\`ts
const radius = Math.round(sampleRate * 0.005)
const cost = Math.abs(left[i]) + Math.abs(right[i])
\`\`\`

If neither channel crosses zero, fade the seam over two milliseconds. Never shift one channel on its own.

## Listening test

1. Loop the first swell in the pier recording.
2. Drag the right handle into the next transient.
3. Listen for a click through three repeats.`,
  })
  addDoc(app, chat, loop, {
    title: 'Touch and keyboard controls',
    body: 'Use the arrow keys to move a handle by one sample. On touch screens, expand the hit area to 44 points and keep the waveform visible above the finger.',
  })
  addCommits(app, chat, loop, [
    {
      hash: '7c314fa7b15053683cb76e094daea42decc14152',
      subject: 'Score stereo samples at a shared loop boundary',
      patchId: null,
      files: ['audio/boundary.ts', 'audio/boundary.test.ts'],
      committedAt: new Date(Date.now() - 2 * HOUR).toISOString(),
    },
    {
      hash: 'a12f8ba7694c6649b7daf3e5103fe811a1d3224a',
      subject: 'Snap on pointer release and respect Shift',
      patchId: null,
      files: ['editor/handles.ts'],
      committedAt: new Date(Date.now() - HOUR).toISOString(),
    },
  ])
  age(loop, 3)
  const peaks = todo(id, 'Cache waveform peaks on import', 'sent', { tags: ['audio', 'import'] })
  claimTicket(app, agent(id + '-chat-2'), peaks, false)
  age(peaks, 17 / 60)
  setDelivery(comment(peaks, HUMAN, 'Check memory use with a two-hour recording.').delivery, 'failed', GONE)
  const flac = todo(id, 'Export selection as FLAC', 'sent', { tags: ['export'], priority: 'high' })
  todo(id, 'Keep markers when trimming a clip', 'uncertain', { tags: ['editor'] })
  todo(id, 'Recover the take after a crash', 'sent', { tags: ['audio'], priority: 'urgent' })
  // The board sends no message about a ticket of an agent.
  ticket(id, 'Tidy up the names of the export presets', { status: 'todo', tags: ['export'], priority: 'low' }, chat)
  const review = ticket(id, 'Keyboard shortcuts for scrubbing', { tags: ['editor'] }, chat)
  moveTicket(app, chat, review, {
    status: 'review',
    comment: { body: 'J, K and L now shuttle, stop and play. Text fields keep their native keys.', mediaIds: [] },
  })
  ticket(id, 'Show clip gain in decibels', { tags: ['editor'] })
  const device = ticket(id, 'Remember the last input device', { status: 'done', tags: ['audio'] })
  ticket(id, 'Save the device identifier', { parentKey: device, status: 'done' }, chat)
  ticket(id, 'Fall back to the system input', { parentKey: device, status: 'done' }, chat)
  todo(id, 'Write cue points to the exported file', 'failed', { parentKey: flac, tags: ['metadata'] })
  ask(chat, id, 'Which fade should join the loop?', ['Equal power', 'Linear', 'No fade'], {
    context:
      'Equal power keeps the level steady on ambient recordings. A linear fade works better when the two ends are nearly identical.',
    ticketKey: loop,
    recommended: 0,
  })
}

// No orchestrator. Human messages wait until a chat is chosen.
async function seedTides() {
  const id = 'tidal'
  const chat = agent(id + '-chat-2')
  const waiting = ticket(id, 'Refresh tide tables overnight', { status: 'todo', tags: ['sync'] })
  comment(waiting, HUMAN, 'Skip the refresh on a metered connection.')
  const chart = ticket(id, 'Plot tomorrow’s tide across midnight', { tags: ['charts', 'mobile'], claim: true }, chat)
  age(chart, 1.5)
  const source = ask(chat, id, 'Keep stations with gaps in the feed?', ['Keep', 'Hide'], { ticketKey: chart })
  setDelivery(
    answerQuestion(app, HUMAN, source, { text: 'Keep them and break the line at each gap.' }).delivery,
    'uncertain',
    UNCERTAIN,
  )
  const view = ticket(
    id,
    'Add a high tide marker',
    { tags: ['charts'], mediaIds: [await upload(join(REPO, 'scripts/demo/tides.jpg'))] },
    chat,
  )
  moveTicket(app, chat, view, {
    status: 'review',
    comment: {
      body: 'The marker follows the local time at the station. I checked the day the clocks change.',
      mediaIds: [],
    },
  })
  ticket(id, 'Pin favorite harbors to the map', { tags: ['map'], priority: 'high' })
  readNotifications(app, HUMAN, 'all')
  ask(chat, id, 'Which time zone should the chart use?', ['Station time', 'Device time', 'UTC'], {
    ticketKey: chart,
    context:
      'Travelers may still be in another time zone when they check the next high tide. The printed tables use station time.',
    recommended: 0,
    blocking: true,
    mediaIds: [await upload(join(REPO, 'scripts/demo/tides.jpg'), 'station-time.jpg')],
  })
}

async function seedKiln() {
  const id = 'kiln'
  await setOrchestrator(app, HUMAN, id, id + '-chat-1')
  fake.setPending(id + '-chat-1', true)
  const chat = chatOf(id)
  const curve = ticket(
    id,
    'Compare firing curves side by side',
    {
      description:
        'Overlay two firings on one chart so I can compare the heating ramps and the time each kiln held its peak.',
      tags: ['charts'],
      claim: true,
      mediaIds: [await upload(join(REPO, 'scripts/demo/firing.jpg'))],
    },
    chat,
  )
  age(curve, 2.25)
  comment(curve, chat, 'The new view aligns the first heating ramp in each firing.')
  const retired = ask(chat, id, 'Does the old probe report Fahrenheit?', ['Yes', 'No'], { ticketKey: curve })
  await withdrawQuestion(app, chat, retired, 'The export includes the unit in the header.')
  ticket(id, 'Import probe readings from CSV', { status: 'todo', tags: ['import'] })
  ticket(id, 'Record glaze batch numbers', { status: 'done', tags: ['journal'] })
  ticket(id, 'Print labels for test tiles', { tags: ['print'] })
  ticket(id, 'Pick a second firing', { parentKey: curve, status: 'done' }, chat)
  ticket(id, 'Convert both probes to Celsius', { parentKey: curve, status: 'done' }, chat)
  const align = ticket(
    id,
    'Line up the heating ramps',
    {
      parentKey: curve,
      claim: true,
      tags: ['timing'],
      description:
        'Match the start of each ramp even when the kilns started at different times. Keep the original timestamps in the export.',
    },
    chat,
  )
  comment(align, chat, 'The first probe starts recording six minutes before the burner turns on.')
  ticket(id, 'Mark the peak of each curve', { parentKey: curve, status: 'review' }, chat)
  ticket(id, 'Export both curves as one image', { parentKey: curve, status: 'todo' }, chat)
  ask(chat, id, 'How should I align two firings?', ['Start of heating', 'Peak temperature'], {
    ticketKey: align,
    context: 'The two kilns spend different amounts of time cooling down.',
    recommended: 0,
  })
  return curve
}

async function seedRoutes() {
  const id = 'switchpath'
  await setOrchestrator(app, HUMAN, id, id + '-chat-1')
  fake.removeThread(id + '-chat-1')
  todo(id, 'Rebuild offline map tiles', 'failed', { tags: ['map'] })
  const route = ticket(id, 'Avoid gravel on commuter routes', { tags: ['routing'], claim: true }, agent(id + '-chat-2'))
  age(route, 47 / 60)
  ticket(id, 'Mark water stops along a route', { tags: ['map'], priority: 'low' })
  ticket(id, 'Fix elevation gain on round trips', { status: 'done', tags: ['routing'] })
  const dispatcher = addDispatcher(id)
  ticket(id, 'Show the wind along a route', { status: 'todo', tags: ['map'] })
  fake.endThread(dispatcher, 'archived_at')
  saveLoss(app, dispatcher, { reason: 'gone', since: new Date().toISOString(), runId: null })
}

function seedLibrary() {
  ticket('leaf', 'Scan the index of a field guide', { tags: ['import'] })
  const chat = chatOf('leaf')
  const cart = ticket(
    'leaf',
    'Keep the cart still while guide prices load',
    { status: 'done', tags: ['checkout'] },
    chat,
  )
  const doc = addDoc(app, chat, cart, { title: 'Price display', body: 'Reserve a row for each guide.' })
  updateDoc(app, chat, doc.key, { body: 'Keep a fixed space for the total, including gift cards.' })
  updateDoc(app, chat, doc.key, {
    title: 'Price display in the cart',
    body: readFileSync(join(REPO, 'scripts/demo/price-display.md'), 'utf8'),
  })
  addCommits(app, chat, cart, [
    {
      hash: '1049fa22a80383e7b2104660b72ae2ac04da19ab',
      patchId: null,
      subject: 'Reserve the height of the price row',
      files: ['cart/summary.css'],
      committedAt: new Date(Date.now() - 12 * 24 * HOUR).toISOString(),
    },
  ])
  comment(cart, chat, 'The total stays in place on a narrow phone.')
  const discount = ask(chat, 'leaf', 'Where should the discount show?', ['Below the total', 'In each row'], {
    ticketKey: cart,
  })
  setDelivery(answerQuestion(app, HUMAN, discount, { option: 0 }).delivery, 'sent')
  const parked = ticket('leaf', 'Read plant names aloud', { tags: ['ideas'] })
  for (const key of [cart, parked]) {
    age(key, 14 * 24)
    archiveTicket(app, HUMAN, key)
    app.db.run(
      'UPDATE tickets SET archived_at = ? WHERE id = ?',
      new Date(Date.now() - 11 * 24 * HOUR).toISOString(),
      ticketByKey(app, key).id,
    )
  }
  const history = [
    ['tidal', 'Correct spring tide dates', 'charts'],
    ['kiln', 'Restore the last firing after a power cut', 'journal'],
    ['sideband', 'Preserve artwork in exported files', 'export'],
    ['leaf', 'Index botanical names with accents', 'search'],
    ['switchpath', 'Deduplicate tracks from GPX imports', 'import'],
    ['sideband', 'Normalize mono voice notes', 'audio'],
  ]
  // Enough older imports to exercise the archive cursor.
  for (const format of ['WAV', 'FLAC', 'AIFF', 'MP3', 'AAC', 'Opus', 'Vorbis', 'ALAC']) {
    for (const task of [
      'Read artwork',
      'Read cue points',
      'Validate duration',
      'Detect silence',
      'Check channel order',
      'Keep track titles',
      'Read sample rate',
    ]) {
      history.unshift(['sideband', task + ' on ' + format + ' import', 'import'])
    }
  }
  for (const [i, [id, title, tag]] of history.entries()) {
    const key = ticket(id, title, { status: 'done', tags: [tag] }, chatOf(id))
    if (title === 'Normalize mono voice notes') {
      ticket(id, 'Measure loudness before export', { parentKey: key, status: 'done' }, chatOf(id))
      ticket(id, 'Limit the output gain', { parentKey: key, status: 'done' }, chatOf(id))
    }
    age(key, (history.length + 10 - i) * 24)
    archiveTicket(app, HUMAN, key)
    app.db.run('UPDATE tickets SET archived_at = :time WHERE id = :id OR parent_id = :id', {
      time: new Date(Date.now() - (history.length + 4 - i) * 24 * HOUR).toISOString(),
      id: ticketByKey(app, key).id,
    })
  }
}

// Optional scroll fixture for the active board.
async function seedDrafts(parentKey: string) {
  function draft(fields: Partial<SaveDraftBody>, minutes: number) {
    const id = crypto.randomUUID()
    saveDraft(app, HUMAN, id, {
      title: '',
      description: '',
      projectId: '',
      parentKey: null,
      status: 'todo',
      priority: 'medium',
      startInput: '',
      tags: [],
      tagInput: '',
      baseVersion: 0,
      seq: 1,
      writer: crypto.randomUUID(),
      mediaIds: [],
      ...fields,
    })
    app.db.run('UPDATE drafts SET updated_at = ? WHERE id = ?', new Date(Date.now() - minutes * 60_000).toISOString(), id)
  }
  draft({ projectId: 'tidal', description: 'The legend covers the last hour of the chart on a small phone.\nMove it below?' }, 55)
  draft({ projectId: 'kiln', parentKey, title: 'Show the time difference at the peak', priority: 'high' }, 190)
  draft(
    {
      projectId: 'sideband',
      title: 'Show the loop length in beats',
      description: 'Seconds are not useful when I match the loop to a song.',
      tags: ['editor'],
      status: 'backlog',
      mediaIds: [await upload(PHOTO, 'loop-length.jpg')],
    },
    1500,
  )
}

function seedMany(count: number) {
  const formats = ['WAV', 'FLAC', 'AIFF', 'MP3', 'AAC', 'Opus', 'Vorbis', 'ALAC']
  const actions = [
    'Keep markers',
    'Read artwork',
    'Skip silence',
    'Check channel order',
    'Restore tags',
    'Detect clipping',
    'Check duration',
    'Match sample rate',
  ]
  const inputs = [
    'field recordings',
    'interviews',
    'drum loops',
    'voice notes',
    'stems',
    'mixes',
    'live sets',
    'mono tracks',
  ]
  for (let i = 0; i < count; i++) {
    const format = formats[i % formats.length]
    const action = actions[Math.floor(i / formats.length) % actions.length]
    const input = inputs[Math.floor(i / (formats.length * actions.length)) % inputs.length]
    ticket('sideband', action + ' on ' + format + ' import of ' + input, { tags: ['import'] }, chatOf('sideband'))
  }
}

// The demo workers only print invented data.
function seedStanding() {
  const at = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString()
  const shop = new FakeShop(join(home, 'fake-shop'))
  shop.comment(shop.open({ author: shop.settings.login }), 'Add a test for a cancelled order.')
  shop.save()
  function task(
    project: string,
    name: string,
    instructions: string,
    permissions: string[] = [],
    check: StandingCheck = { kind: 'script', script: "#!/bin/sh\necho 'New sample report'" },
  ) {
    const item = createStanding(app, chatOf(project), project, {
      name,
      instructions,
      permissions,
      check,
      workerCommand: ['/usr/bin/printf', '%s', JSON.stringify({ result: 'done', log: 'Checked the sample report.' })],
      env: { PATH: check.kind === 'prs' ? shop.path : '/bin:/usr/bin' },
      model: 'demo',
    })
    return { id: Number(item.key.slice(2)), project_id: project, name, key: item.key }
  }
  task(
    'sideband',
    'Watch pull requests',
    'Review new changes. Merge only when **all checks pass** and two people approve.',
    ['Bash(review list --project sideband)', 'Bash(review merge * --project sideband)'],
  )
  const changed = task('kiln', 'Review firing logs', 'Read each firing log.\nReport missing temperatures.', [
    'Read(logs/*)',
  ])
  startStanding(app, HUMAN, changed.key, 1)
  editStanding(app, chatOf('kiln'), changed.key, {
    permissions: ['Read(logs/*)', 'Read(sensors/*)'],
    intervalMinutes: 30,
    instructions: 'Read each firing log.\nReport missing temperatures and sensor errors.',
  })

  const active = task('tidal', 'Check tide reports', 'Check each port for missing data. Ask about late readings.', [
    'Read(reports/*)',
  ])
  startStanding(app, HUMAN, active.key, 1)
  const key = ticket(
    'tidal',
    'Replace the missing tide chart for West Pier',
    {
      standing: { id: active.id, version: 1 },
      status: 'todo',
      description: 'The morning report has no chart for West Pier.',
    },
    { type: 'agent', threadId: null },
  )
  const question = askStandingQuestion(app, active, {
    question: 'Include readings that arrive after noon?',
    context: 'The last two reports from West Pier arrived at 12:15.',
    options: ['Include all readings', 'Keep the noon limit'],
    recommended: 0,
    ticketKey: null,
    blocking: false,
    mediaIds: [],
  })
  app.db.run('UPDATE standing_tasks SET last_check_at=?,next_check_at=? WHERE id=?', at(-6), at(9), active.id)
  app.db.run(
    `INSERT INTO standing_runs(standing_id,version,kind,started_at,ended_at,outcome,log,ticket_id,question_number,input_tokens,cached_tokens,output_tokens)
    VALUES(?,1,'worker',?,?,'ticket','Found a missing tide chart.',?,NULL,1650,320,99),
          (?,1,'worker',?,?,'question','Asked about late readings.',NULL,?,1520,260,116)`,
    active.id,
    at(-21),
    at(-21),
    ticketByKey(app, key).id,
    active.id,
    at(-6),
    at(-6),
    question,
  )

  const failed = task('switchpath', 'Read route updates', 'Report route changes for the weekend.')
  startStanding(app, HUMAN, failed.key, 1)
  const error = 'The route feed did not respond.'
  app.db.tx(() => {
    pause(app, failed.id, 'board', 'failures')
    app.db.run('UPDATE standing_tasks SET failures=3,error=? WHERE id=?', error, failed.id)
    for (const minute of [-41, -36, -6]) {
      const run = app.db.insert(
        `INSERT INTO standing_runs(standing_id,version,kind,started_at,ended_at,outcome,error)
        VALUES(?,1,'check',?,?,'failed',?)`,
        failed.id,
        at(minute),
        at(minute),
        error,
      )
      if (minute === -6) notifyStandingFailed(app, failed, run, 3)
    }
  })
  const paused = task('leaf', 'Check new entries', 'Report entries without a species name.')
  startStanding(app, HUMAN, paused.key, 1)
  pauseStanding(app, HUMAN, paused.key, undefined)
  const ended = task('sideband', 'Check the beta release', 'Report errors in the beta release.')
  startStanding(app, HUMAN, ended.key, 1)
  endStanding(app, ended.key)
  task(
    'switchpath',
    'Watch shop reviews',
    'Report new reviews and failed checks. Ask before you merge a change.',
    ['Bash(gh pr view * --repo acme/shop)'],
    { kind: 'prs', repos: ['acme/shop'], author: '@me', events: ['approval', 'comments', 'checks'], withBots: false },
  )
}
