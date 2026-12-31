// The work of the invented projects, as the pictures of the README show it.
import { HUMAN } from '../../src/server/app.ts'
import { projectById } from '../../src/server/projects.ts'
import { askStandingQuestion } from '../../src/server/questions.ts'
import { createStanding, startStanding } from '../../src/server/standing.ts'
import { createTicket } from '../../src/server/tickets.ts'
import type { StandingCheck } from '../../src/shared/types.ts'
import { DEMO_NOW } from './clock.ts'
import { agent, DAY, HOUR, type Player } from './player.ts'

const STAIRWAY = {
  title: 'The route goes down a stairway',
  description: 'At the station it sends me down 40 steps with the bike. Please fix this first.',
}

export function tellStories(player: Player): void {
  tellSideband(player)
  tellTidalAtlas(player)
  tellLoafLetter(player)
  tellKilnLog(player)
  tellSwitchpath(player)
  tellLeafIndex(player)
  tellArchive(player)
  tellDrafts(player)
}

/** A time of day some days after the present, in the local time zone. */
function later(days: number, hours: number): string {
  const time = new Date(DEMO_NOW)
  time.setDate(time.getDate() + days)
  time.setHours(hours, 0, 0, 0)
  return time.toISOString()
}

function tellSideband(player: Player): void {
  const project = player.project('sideband')

  const loop = project.ticket(200, 'Loops click at the seam', {
    description:
      'When I drag the end of a loop, I hear a click each time it starts again. Move the end to a quiet spot when I let go. The playhead must not stop while I do that.',
    tags: ['editor', 'audio'],
    priority: 'urgent',
    files: ['photo.jpg'],
  })
  loop
    .claim(196)
    .agent(170, 'I can hear it with the pier recording. The right channel crosses zero 14 samples after the left one.')
    .user(158, 'Keep the two channels together. A very short fade is fine.')
    .ask(150, 'Should Shift turn the snapping off?', ['Yes, while I hold it', 'No, always snap'], {
      recommended: 0,
      answer: { ago: 141, option: 0 },
    })
    .doc(135, 'Finding a clean loop boundary', LOOP_DRAFT, LOOP_DOC)
    .commit(96, 'Score both channels at the same sample', ['audio/boundary.ts', 'audio/boundary.test.ts'])
    .commit(38, 'Snap when the pointer goes up, and respect Shift', ['editor/handles.ts', 'editor/handles.test.ts'])
    .agent(24, 'Both handles now move as a pair, and the click is gone. I am checking the fade on loops under 50 ms.')
  loop.part(192, 'Find the nearest quiet spot').move(97, 'done')
  loop.part(192, 'Keep left and right together').move(95, 'done')
  loop.part(191, 'Snap when the drag ends').move(37, 'done')
  loop.part(190, 'Fade very short loops').claim(35, 'sideband-chat-2')
  loop.part(190, 'Try it with ten real recordings')

  project
    .ticket(26 * HOUR, 'Import a two-hour recording without a freeze', {
      tags: ['import'],
      priority: 'high',
      description: 'The window hangs for about 20 seconds with my longest field recording.',
    })
    .claim(52, 'sideband-chat-2')
    .agent(31, 'The waveform is the slow part. I now draw it in pieces while the file still loads.')

  project.ticket(3 * HOUR, 'Export only the selection', { tags: ['export'], priority: 'high' })
  project.ticket(21 * HOUR, 'Keep my markers when I trim a clip', { tags: ['editor'] })
  project.ticket(22 * HOUR, 'Clean up the names of the export presets', {
    tags: ['export'],
    priority: 'low',
    byAgent: true,
  })

  project
    .ticket(2 * DAY, 'Scrub with J, K and L', { tags: ['editor'], priority: 'high' })
    .claim(5 * HOUR)
    .move(
      74,
      'review',
      'Please play a recording and hold **L** for a few seconds. Only you can say if the speed feels right.\n\nJ plays backwards, K stops and L plays forwards. A second press doubles the speed.',
    )

  project.ticket(3 * DAY, 'Show the clip gain in decibels', { tags: ['editor'], status: 'backlog' })
  project.ticket(4 * DAY, 'Remove the old project format', {
    tags: ['cleanup'],
    status: 'backlog',
    startAt: later(1, 7),
    description: 'Wait until version 3 is out for a week. Then nobody needs the old format any more.',
  })

  const spectrum = project.ticket(3 * DAY, 'Show the spectrum of a recording', {
    tags: ['editor'],
    files: ['spectrum.jpg'],
  })
  spectrum
    .claim(2 * DAY)
    .doc(2 * DAY - 90, 'How the spectrum is drawn', SPECTRUM_DOC)
    .commit(20 * HOUR, 'Draw the spectrum on the graphics card', ['editor/spectrum.ts', 'editor/spectrum.wgsl'])
    .move(19 * HOUR, 'done', 'A new button above the waveform shows the spectrum. Bird calls are easy to find now.', ['clip.mp4'])

  const microphone = project.ticket(2 * DAY, 'Remember the last microphone', { tags: ['audio'] })
  microphone.claim(26 * HOUR)
  microphone.part(26 * HOUR, 'Save the device').move(25 * HOUR, 'done')
  microphone.part(26 * HOUR, 'Use the built-in one if it is gone').move(24 * HOUR, 'done')
  microphone.move(23 * HOUR, 'done', 'The app starts with the microphone of the last recording.')

  standing(player, 'sideband', {
    ago: 6 * DAY,
    name: 'Merge approved pull requests',
    instructions:
      'Merge a pull request only if all checks pass and a person approved the newest commit.\n\nIf a review asks for a change, make one ticket with the link, the file and the line.',
    permissions: [
      'Bash(gh pr view * --repo acme/sideband *)',
      'Bash(gh pr merge * --repo acme/sideband --squash --match-head-commit *)',
    ],
    check: {
      kind: 'prs',
      repos: ['acme/sideband'],
      author: '@me',
      events: ['approval', 'comments', 'checks'],
      withBots: false,
    },
    every: 5,
    checkedAgo: 3,
    runs: [
      { ago: 2 * DAY, outcome: 'done', log: 'Merged #212, the crash with an empty clip.' },
      { ago: 27 * HOUR, outcome: 'nothing', log: 'The checks of #214 still ran.' },
      { ago: 25 * HOUR, outcome: 'done', log: 'Merged #214, the new spectrum view.' },
      { ago: 4 * HOUR, outcome: 'done', log: 'Merged #217, faster waveforms.' },
    ],
  })
}

function tellTidalAtlas(player: Player): void {
  const project = player.project('tidal')

  const midnight = project.ticket(7 * HOUR, 'Tomorrow’s tide stops at midnight', {
    description: 'The curve ends at 00:00. I plan my trips in the evening, so I need the next morning too.',
    tags: ['charts'],
    priority: 'high',
    files: ['tides.jpg'],
  })
  midnight
    .claim(88)
    .agent(61, 'The chart asked for one day only. It now loads 36 hours and marks midnight with a thin line.')
    .ask(12, 'Which time should the tide chart use?', ['Harbor time', 'Phone time', 'UTC'], {
      context:
        'People often look at the next harbor while they are still in another time zone. Printed tide tables use the time of the harbor.',
      recommended: 0,
      blocking: true,
      files: ['tides.jpg'],
    })
  midnight.part(86, 'Load 36 hours').move(58, 'done')
  midnight.part(86, 'Mark midnight').move(33, 'done')
  midnight.part(85, 'Show the time zone')

  project.ticket(25 * HOUR, 'Pin my favorite harbors to the map', { tags: ['map'], priority: 'high' })
  project.ticket(26 * HOUR, 'Wait for Wi-Fi before the big download', { tags: ['sync'] })
  project.ticket(5 * DAY, 'Load the tide tables for summer time', {
    tags: ['sync'],
    status: 'backlog',
    startAt: later(16, 6),
  })
  project
    .ticket(3 * DAY, 'Show the depth around the harbor', { tags: ['map'], files: ['harbor.jpg'] })
    .claim(2 * DAY)
    .move(30 * HOUR, 'done', 'The map has a line for each 2 meters. Tap a line to see its depth.')
}

function tellLoafLetter(player: Player): void {
  const project = player.project('loaf')

  const order = project.ticket(8 * HOUR, 'Order bread for Saturday in advance', {
    description: 'Regulars ask for this every week. They choose the bread and a time, and pay at the counter.',
    tags: ['shop'],
    files: ['loaf.jpg'],
  })
  order
    .claim(140, 'loaf-chat-2')
    .agent(66, 'The order page works. Each time slot takes 12 orders, then it closes.')
    .ask(6, 'When do the Saturday orders close?', ['Thu 18:00', 'Fri 12:00', 'Fri 18:00'], {
      context: 'You start the dough on Friday at 14:00. An order after that needs spare dough.',
      recommended: 1,
    })
  order.part(138, 'Page with the bread of the week').move(118, 'done')
  order.part(138, 'Choose a time').move(92, 'done')
  order.part(137, 'Mail with the pick-up number').move(68, 'done')
  order.part(137, 'List for the counter').claim(64, 'loaf-chat-2')

  const letter = project.ticket(20 * HOUR, 'Send the spring letter', {
    description: 'Send it when people have breakfast. The list has 640 readers.',
    tags: ['letter'],
    priority: 'high',
    status: 'backlog',
    startAt: later(3, 7),
  })
  letter.agent(17 * HOUR, 'The letter is ready. I sent a copy to you, so you can read it before Friday.')
  letter.user(16 * HOUR, 'Looks good. Put the rye bread first.')
  letter.agent(15 * HOUR, 'The rye bread is first now. The letter goes out on Friday at 7.')
  letter.part(19 * HOUR, 'Pictures of the new bread').move(18 * HOUR, 'done')
  letter.part(19 * HOUR, 'Version with large text').move(17 * HOUR, 'done')
  project.ticket(28 * HOUR, 'Say which bread has nuts', { tags: ['shop'], priority: 'high' })

  const id = standing(player, 'loaf', {
    ago: 9 * DAY,
    name: 'Look at the shop every morning',
    instructions:
      'Read the report of the shop.\n\n- If a page is slower than 2 seconds, make a ticket with priority: high.\n- If an order looks wrong, ask me.\n- In all other cases there is nothing to do.',
    permissions: ['Read(reports/*)', 'Bash(shop-report --day *)', 'Bash(shop-report --pages *)'],
    check: { kind: 'script', script: '#!/bin/sh\nshop-report --since "$KANBAN_STATE"\n' },
    every: DAY,
    checkedAgo: 161,
    runs: [
      { ago: 7 * DAY + 160, outcome: 'done', log: '14 orders, all pages fast.' },
      { ago: 6 * DAY + 160, outcome: 'done', log: '9 orders, all pages fast.' },
      { ago: 5 * DAY + 160, outcome: 'done', log: '17 orders, all pages fast.' },
      { ago: 4 * DAY + 160, outcome: 'nothing', log: 'The shop was closed.' },
      { ago: 3 * DAY + 160, outcome: 'done', log: '22 orders, all pages fast.' },
    ],
  })
  player.at(DAY + 160, () => {
    const { app } = player
    const { key } = createTicket(app, agent(null), {
      clientId: null,
      projectId: 'loaf',
      title: 'Bread photos take 5 seconds on a phone',
      description: 'The page of the week loads six photos of 4 MB each. The report shows it since Sunday.',
      status: 'todo',
      tags: ['shop'],
      mediaIds: [],
      claim: false,
      priority: 'high',
      standing: { id: id(), version: 1 },
    })
    addRun(player, id(), { outcome: 'ticket', log: 'The page of the week is slow.', ticketKey: key })
  })
  player.at(160, () => {
    const question = askStandingQuestion(
      player.app,
      { id: id(), project_id: projectById(player.app, 'loaf').id },
      {
        question: 'Is an order of 40 rolls real?',
        context: 'The largest order before had 12 rolls. The name and the phone number look normal.',
        options: ['Yes, a regular', 'Call them first'],
        recommended: 1,
        ticketKey: null,
        blocking: false,
        mediaIds: [],
      },
    )
    addRun(player, id(), { outcome: 'question', log: 'One order is much larger than usual.', question })
  })
}

function tellKilnLog(player: Player): void {
  const project = player.project('kiln')

  const compare = project.ticket(30 * HOUR, 'Compare two firings on one chart', {
    description: 'I want to see at a glance why the second batch came out darker.',
    tags: ['charts'],
    files: ['firing.jpg'],
  })
  compare
    .claim(4 * HOUR + 10)
    .doc(4 * HOUR, 'Which numbers explain a dark glaze', KILN_DOC)
    .agent(47, 'The new view puts both curves on one axis. The second kiln held its peak for 22 minutes longer.')
    .ask(29, 'How should two firings line up?', ['Start of the heat', 'Hottest point'], {
      context:
        'The kilns cool down at very different speeds. If they line up at the hottest point, the start of the two curves is hard to compare.',
      recommended: 0,
    })
  compare.part(4 * HOUR, 'Choose a second firing').move(150, 'done')
  compare.part(4 * HOUR, 'Use Celsius for both probes').move(112, 'done')
  compare.part(4 * HOUR, 'Line up the two curves').claim(49)
  compare.part(4 * HOUR, 'Save the chart as a picture')

  project.ticket(31 * HOUR, 'Read the probe files of the new kiln', { tags: ['import'] })
  project
    .ticket(4 * DAY, 'Print labels for test tiles', { tags: ['print'] })
    .claim(9 * HOUR)
    .move(
      3 * HOUR,
      'review',
      'Please print one label on your label printer and stick it on a tile. I cannot reach the printer.\n\nThe label has the glaze, the batch and the date.',
    )
  project
    .ticket(5 * DAY, 'Sort the glaze tiles by color', { tags: ['glazes'], files: ['glazes.jpg'] })
    .claim(3 * DAY)
    .move(2 * DAY, 'done', 'The wall now goes from light to dark. Similar blues are next to each other.')
}

function tellSwitchpath(player: Player): void {
  const project = player.project('switchpath')

  project
    .ticket(31, STAIRWAY.title, {
      description: STAIRWAY.description,
      tags: ['routing'],
      priority: 'urgent',
      files: ['stairs.jpg'],
    })
    .claim(29)
    .agent(9, 'The map data calls these steps a footpath. The route goes around them now.')

  project
    .ticket(27 * HOUR, 'Avoid gravel on the way to work', { tags: ['routing'], files: ['route.jpg'] })
    .claim(6 * HOUR, 'switchpath-chat-2')
    .ask(5 * HOUR, 'Is a detour of 10 minutes fine to avoid gravel?', ['Yes', 'At most 5 minutes', 'No detour'], {
      answer: { ago: 4 * HOUR, text: 'At most 5 minutes in the morning. In the evening 10 is fine.' },
    })
    .agent(3 * HOUR, 'The limit now depends on the time of day. 41 of 50 test routes have no gravel any more.')
  project.ticket(3 * DAY, 'Show places to fill a water bottle', {
    tags: ['map'],
    priority: 'low',
    status: 'backlog',
  })
  project
    .ticket(3 * DAY, 'Count the climb of a round trip once', { tags: ['routing'] })
    .claim(2 * DAY)
    .move(40 * HOUR, 'done', 'A round trip showed twice the climb. It is correct now, also for old trips.')
}

function tellLeafIndex(player: Player): void {
  const project = player.project('leaf')

  project
    .ticket(3 * DAY, 'Name a leaf from a photo', {
      description: 'Three guesses with a picture are better than one wrong answer.',
      tags: ['photos'],
      files: ['leaf.jpg'],
    })
    .claim(21 * HOUR)
    .agent(2 * HOUR, 'It finds 46 of 50 leaves from my test set in its first three guesses. Oaks are still hard.')
  project.ticket(29 * HOUR, 'Find a plant by its everyday name', { tags: ['search'] })
  project.ticket(6 * DAY, 'Read the plant names aloud', { tags: ['ideas'], status: 'backlog', priority: 'low' })
}

function tellArchive(player: Player): void {
  const finished: [string, string, string][] = [
    ['tidal', 'Correct the date of the spring tide', 'charts'],
    ['kiln', 'Go on with a firing after a power cut', 'journal'],
    ['sideband', 'Keep the cover picture in the export', 'export'],
    ['leaf', 'Find names with an accent', 'search'],
    ['switchpath', 'Remove double tracks after an import', 'import'],
    ['loaf', 'Show the opening hours on a holiday', 'shop'],
    ['sideband', 'Make quiet voice notes louder', 'audio'],
    ['tidal', 'Show the tide without a connection', 'sync'],
    ['kiln', 'Warn me when the kiln gets too hot', 'alerts'],
    ['loaf', 'Letter with large text for old mail apps', 'letter'],
    ['switchpath', 'Say the next turn earlier', 'routing'],
    ['leaf', 'Zoom into a drawing', 'photos'],
  ]
  for (const [index, [id, title, tag]] of finished.entries()) {
    const ago = (9 + index * 2) * DAY
    player.project(id).ticket(ago + 3 * DAY, title, { tags: [tag] }).claim(ago + 2 * DAY).move(ago, 'done').archive(ago - 7 * DAY)
  }
}

function tellDrafts(player: Player): void {
  player.draft(55, {
    projectId: 'tidal',
    description: 'The legend covers the last hour of the chart on a small phone.\nMove it below?',
    tags: ['charts'],
  })
  player.draft(
    25 * HOUR,
    {
      projectId: 'sideband',
      title: 'Show the loop length in beats',
      description: 'Seconds are not useful when I match the loop to a song.',
      tags: ['editor'],
      status: 'backlog',
    },
    ['photo.jpg'],
  )
}

/** The form of this ticket, a moment before the user created it. Only the pictures need it. */
export function tellStairwayDraft(player: Player): void {
  player.draft(
    1,
    {
      projectId: 'switchpath',
      title: STAIRWAY.title,
      description: STAIRWAY.description,
      priority: 'urgent',
      tags: ['routing'],
    },
    ['stairs.jpg'],
  )
}

interface StandingStory {
  ago: number
  name: string
  instructions: string
  permissions: string[]
  check: StandingCheck
  /** Minutes between two checks. */
  every: number
  checkedAgo: number
  runs: { ago: number; outcome: 'nothing' | 'done'; log: string }[]
}

/** Returns the way to the number of the task, because the story runs later. */
function standing(player: Player, projectId: string, story: StandingStory): () => number {
  const { app } = player
  let id = 0
  player.at(story.ago, () => {
    const { key } = createStanding(app, player.project(projectId).chat, projectId, {
      name: story.name,
      instructions: story.instructions,
      permissions: story.permissions,
      check: story.check,
      intervalMinutes: story.every,
      workerCommand: ['/usr/bin/printf', '%s', JSON.stringify({ result: 'done', log: 'Nothing special.' })],
      model: 'sonnet',
    })
    id = Number(key.slice(2))
  })
  player.at(story.ago - 5, () => startStanding(app, HUMAN, `S-${id}`, 1))
  for (const { ago, ...run } of story.runs) player.at(ago, () => addRun(player, id, run))
  player.at(story.checkedAgo, () =>
    app.db.run(
      'UPDATE standing_tasks SET last_check_at = ?, next_check_at = ? WHERE id = ?',
      new Date().toISOString(),
      new Date(Date.now() + story.every * 60_000).toISOString(),
      id,
    ),
  )
  return () => id
}

interface Run {
  outcome: 'nothing' | 'done' | 'ticket' | 'question'
  log: string
  ticketKey?: string
  question?: number
}

function addRun({ app }: Player, id: number, { outcome, log, ticketKey, question }: Run): void {
  const time = Date.now()
  app.db.run(
    `INSERT INTO standing_runs (standing_id, version, kind, started_at, ended_at, outcome, log, ticket_id,
       question_number, input_tokens, cached_tokens, output_tokens)
     VALUES (?, 1, 'worker', ?, ?, ?, ?,
       (SELECT t.id FROM tickets t JOIN projects p ON p.id = t.project_id WHERE p.prefix || '-' || t.number = ?),
       ?, ?, ?, ?)`,
    id,
    new Date(time - 48_000).toISOString(),
    new Date(time).toISOString(),
    outcome,
    log,
    ticketKey ?? null,
    question ?? null,
    1900 + log.length * 23,
    14_200,
    180 + log.length * 3,
  )
}

const LOOP_DRAFT = 'Search five milliseconds on either side of the handle for the closest zero crossing.'

const LOOP_DOC = `A loop clicks when its last sample and its first sample have different heights. If the end moves by a few samples, the step is gone and the rhythm stays the same.

## When the handle moves

The selection follows the pointer during a drag. On release, search **five milliseconds** in each direction. With Shift, keep the exact position.

| Sample rate | Search radius |
| --- | ---: |
| 44.1 kHz | 221 samples |
| 48 kHz | 240 samples |
| 96 kHz | 480 samples |

## Stereo recordings

Score both channels at the same sample. Take the smallest step of the two together. If two places are equal, take the closer one.

\`\`\`ts
const radius = Math.round(sampleRate * 0.005)
const step = Math.abs(left[i]) + Math.abs(right[i])
\`\`\`

If no place is quiet enough, fade the seam over two milliseconds. Never move one channel alone.

## What we did not choose

- **A fade for each loop.** It hides the click, but it also softens drums.
- **Snap during the drag.** The handle jumps, and small changes are not possible.

## Listening test

1. Loop the first wave in the pier recording.
2. Drag the right handle into the next loud part.
3. Listen for a click for three rounds.`

const SPECTRUM_DOC = `The spectrum of a long recording has millions of points. The graphics card draws only the part that is on the screen.

## Decision

Calculate the spectrum in blocks of 2048 samples and keep the newest 200 blocks. A jump to another place needs 40 ms.`

const KILN_DOC = `Two things make a glaze darker: a hotter peak, and more time at the peak. The chart shows both.

## Decision

Show the time above 1,200 °C as one number for each firing. It explains the dark batch better than the peak itself.`
