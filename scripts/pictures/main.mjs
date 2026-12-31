// Makes all pictures of the README again: npm run pictures
//
//   --out FOLDER   another folder than docs/images
//   --only NAME    only the pictures whose name starts with this, for example hero-dark. More than one is possible
//
// PICTURES_CHROME is the path of a Chromium, if the one of Playwright is not installed.
import { createHash } from 'node:crypto'
import { mkdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { chromium } from 'playwright'
import { NOW, startBoard, TIME_ZONE } from './board.mjs'
import { recordClip } from './clip.mjs'
import { compose, PHONE, savePicture, SCALE } from './frames.mjs'

const { values } = parseArgs({ options: { out: { type: 'string' }, only: { type: 'string', multiple: true } } })
const folder = resolve(values.out ?? join(import.meta.dirname, '../../docs/images'))
const THEMES = ['t3-code', 't3-chat', 'grove', 'ocean', 'ember', 'iris']
const WORKERS = 4
const MAC = { width: 1440, height: 900 }
/** The theme of all pictures, except the one that shows the themes. */
const THEME = 't3-code'

mkdirSync(folder, { recursive: true })
const browser = await chromium.launch({ executablePath: process.env.PICTURES_CHROME })
const boards = []
try {
  const appearances = ['light', 'dark']
  await openBoard()
  const jobs = (await Promise.all(appearances.map(jobsFor))).flat()
  // A clip answers questions, so each one has its own board.
  for (const appearance of appearances.filter((name) => isWanted(`answer-${name}`))) {
    const own = await openBoard()
    jobs.unshift(() => takeClip(own, appearance))
  }
  await Promise.all(Array.from({ length: WORKERS }, () => work(jobs)))
  await takeThemes()
} finally {
  await browser.close()
  await Promise.all(boards.map((board) => board.stop()))
}

/** The first board is the one of all pictures without a board of their own. */
async function openBoard() {
  const board = await startBoard()
  boards.push(board)
  await setTheme(THEME, board)
  return board
}

async function work(jobs) {
  for (let job = jobs.shift(); job; job = jobs.shift()) await job()
}

async function jobsFor(appearance) {
  const colors = await colorsOf(appearance)
  const jobs = []
  const save = (name, makePicture) => {
    if (!isWanted(`${name}-${appearance}`)) return
    jobs.push(async () => {
      const { width, height, items } = await makePicture()
      await finish(`${name}-${appearance}`, await compose(browser, { width, height, colors, items }))
    })
  }
  const mac = (open, size = MAC) => screen({ size, appearance }, open)
  const phone = (open, size = PHONE, isAtTitle = false) => screen({ size, appearance, isPhone: true, isAtTitle }, open)
  const window = (image, place, size = MAC) => ({ frame: 'window', screen: image, screenWidth: size.width, ...place })
  const device = (image, place) => ({ frame: 'phone', screen: image, screenWidth: PHONE.width, ...place })

  save('hero', async () => ({
    width: 1540,
    height: 1030,
    items: [
      window(await mac((page) => page.goto('/')), { x: 20, y: 14 }),
      device(await phone((page) => page.goto('/q/Q-5')), { x: 1148, y: 262, scale: 0.86 }),
    ],
  }))

  save('project', async () => {
    const size = { width: 1440, height: 900 }
    const image = await mac((page) => openProject(page, 'Sideband'), size)
    return { width: 1482, height: 990, items: [window(image, { x: 20, y: 14 }, size)] }
  })

  save('new-ticket', async () => {
    const working = await ticketKey('The route goes down a stairway')
    return {
      width: 900,
      height: 916,
      items: [
        device(await phone(openDraft), { x: 20, y: 14 }),
        device(await phone((page) => page.goto(`/t/${working}`), PHONE, true), { x: 468, y: 14 }),
      ],
    }
  })

  save('ticket', async () => {
    const size = { width: 1280, height: 860 }
    const key = await ticketKey('Loops click at the seam')
    const image = await mac((page) => page.goto(`/t/${key}`), size)
    return { width: 1322, height: 950, items: [window(image, { x: 20, y: 14 }, size)] }
  })

  save('doc', async () => {
    // A doc has a fixed width. Below this width the top bar gets tight.
    const size = { width: 964, height: 790 }
    const { docs } = await api(`/api/tickets/${await ticketKey('Loops click at the seam')}`)
    const image = await mac((page) => page.goto(`/d/${docs[0].key}`), size)
    return { width: 1006, height: 880, items: [window(image, { x: 20, y: 14 }, size)] }
  })

  save('later', async () => {
    const letter = await ticketKey('Send the spring letter')
    const screens = [
      await phone((page) => page.goto('/s/S-1')),
      await phone((page) => page.goto(`/t/${letter}`)),
      await phone(openNotifications),
    ]
    return { width: 1348, height: 916, items: screens.map((image, index) => device(image, { x: 20 + index * 448, y: 14 })) }
  })
  return jobs
}

/** Each theme in light and dark, so this picture is the same for both. */
async function takeThemes() {
  if (!isWanted('themes')) return
  // Below 961 pixels the top bar gets tight.
  const size = { width: 964, height: 596 }
  const items = []
  for (const [index, theme] of THEMES.entries()) {
    await setTheme(theme)
    const [light, dark] = [
      await screen({ size, appearance: 'light' }, (page) => page.goto('/')),
      await screen({ size, appearance: 'dark' }, (page) => page.goto('/')),
    ]
    const place = { x: 1 + (index % 3) * 500, y: 1 + Math.floor(index / 3) * 318, scale: 0.4967 }
    items.push({ frame: 'card', screen: light, second: dark, screenWidth: size.width, ...place })
  }
  await setTheme(THEME)
  const colors = await colorsOf('light')
  await finish('themes', await compose(browser, { width: 1482, height: 618, colors, items }))
}

async function takeClip(board, appearance) {
  const colors = await colorsOf(appearance)
  const context = await newContext({ size: PHONE, appearance, isPhone: true, board })
  const files = { clip: join(folder, `answer-${appearance}.webp`), still: join(folder, `answer-still-${appearance}.webp`) }
  await recordClip({ browser, context, colors, files, now: NOW })
  await context.close()
  report(files.clip)
  report(files.still)
}

async function newContext({ size, appearance, isPhone = false, board = boards[0] }) {
  const context = await browser.newContext({
    baseURL: board.url,
    viewport: size,
    isMobile: isPhone,
    hasTouch: isPhone,
    deviceScaleFactor: SCALE,
    colorScheme: appearance,
    timezoneId: TIME_ZONE,
    locale: 'en-GB',
    permissions: ['notifications'],
  })
  context.setDefaultTimeout(10_000)
  return context
}

async function screen(options, open) {
  const context = await newContext(options)
  const page = await context.newPage()
  await page.clock.setFixedTime(NOW)
  await open(page)
  await settle(page)
  if (options.isAtTitle) {
    await page.evaluate(() => {
      // A short page ends before its title is below the bar.
      document.querySelector('main').style.paddingBottom = '60px'
      const bar = document.querySelector('.page-head').getBoundingClientRect().bottom
      scrollBy({ top: document.querySelector('h1').getBoundingClientRect().top - bar - 8, behavior: 'instant' })
    })
  }
  // A card under the mouse looks different.
  if (!options.isPhone) await page.mouse.move(0, 0)
  const image = await page.screenshot({ animations: 'disabled', caret: 'hide' })
  await context.close()
  return image
}

/** The page has its data, its fonts and its pictures. A lazy picture that is not visible never loads. */
async function settle(page) {
  await page.waitForFunction(() => {
    const isVisible = (image) => {
      const { width, top } = image.getBoundingClientRect()
      return width > 0 && top < innerHeight
    }
    const isLoaded = [...document.images].filter(isVisible).every((image) => image.complete)
    return isLoaded && document.fonts.status === 'loaded' && !!document.querySelector('main > :not(.loading-page)')
  })
}

async function openProject(page, name) {
  await page.goto('/')
  await page.getByRole('button', { name: 'Board', exact: true }).click()
  const projects = page.getByRole('dialog', { name: 'Projects' })
  await projects.locator('.project-choice', { hasText: name }).click()
  await projects.waitFor({ state: 'detached' })
}

/** A browser without a window has no push, so the page gets the answers of a phone with push. */
async function openNotifications(page) {
  const endpoint = 'https://push.example.com/phone'
  const endpointHash = createHash('sha256').update(endpoint).digest('hex')
  const device = { endpointHash, label: 'iPhone', createdAt: NOW, lastSuccessAt: NOW, lastError: null }
  await page.addInitScript((address) => {
    Object.defineProperty(Notification, 'permission', { get: () => 'granted' })
    PushManager.prototype.getSubscription = async () => ({ endpoint: address, options: {}, unsubscribe: async () => true })
  }, endpoint)
  await page.route('**/api/push', (route) => route.fulfill({ json: { available: true, publicKey: 'demo', subscriptions: [device] } }))
  await page.goto('/n')
  await page.locator('.push').getByRole('switch', { checked: true }).waitFor()
}

/** The demo has the draft of a ticket that is already on the board, so this picture writes nothing. */
async function openDraft(page) {
  const title = 'The route goes down a stairway'
  const drafts = await api('/api/drafts')
  await page.goto(`/new?draft=${drafts.find((draft) => draft.title === title).id}`)
  await page.locator('form.editor img').first().waitFor()
  await page.evaluate(() => {
    document.activeElement.blur()
    scrollTo(0, 0)
  })
}

async function ticketKey(title) {
  const { tickets } = await api('/api/state')
  return tickets.find((ticket) => ticket.title === title).key
}

async function colorsOf(appearance) {
  const { theme } = await api('/api/state')
  return { appearance, ...theme[appearance].colors }
}

async function setTheme(theme, board) {
  await api('/api/settings', { method: 'PUT', body: JSON.stringify({ theme, appearance: 'system' }) }, board)
}

async function api(path, options = {}, board = boards[0]) {
  const headers = { 'content-type': 'application/json', 'x-kanban': '1', origin: board.url }
  const response = await fetch(board.url + path, { headers, ...options })
  if (!response.ok) throw new Error(`${path}: ${response.status} ${await response.text()}`)
  return response.json()
}

function isWanted(name) {
  return !values.only || values.only.some((start) => name.startsWith(start))
}

async function finish(name, png) {
  const file = join(folder, `${name}.webp`)
  await savePicture(png, file)
  report(file)
}

function report(file) {
  console.log(`${file}  ${Math.round(statSync(file).size / 1024)} KB`)
}
