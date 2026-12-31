// The animated picture: two answers from the phone. The next question opens by itself.
import sharp from 'sharp'
import { compose, PHONE, savePicture } from './frames.mjs'

const STEP_MS = 50
const WIDTH = 452
const HEIGHT = 916
/** Pixels of the clip for each CSS pixel. The README shows it smaller. */
const CLIP_WIDTH = 640

export async function recordClip({ browser, context, colors, files, now }) {
  const page = await context.newPage()
  await page.clock.install({ time: new Date(now) })
  await page.goto('/')
  await page.locator('.slip h3').waitFor()
  await page.evaluate(() => document.fonts.ready)
  await page.clock.pauseAt(new Date(Date.parse(now) + 2000))
  await addFinger(page)

  const frames = []
  const add = async (ms) => {
    const screen = await page.screenshot({ caret: 'hide' })
    const last = frames.at(-1)
    if (last && last.screen.equals(screen)) last.ms += ms
    else frames.push({ screen, ms })
  }
  /** Timers follow the clock of Playwright, and animations follow this loop. So each run gives the same frames. */
  const play = async (ms) => {
    for (let time = 0; time < ms; time += STEP_MS) {
      await page.clock.runFor(STEP_MS)
      await page.evaluate((step) => {
        for (const animation of document.getAnimations()) {
          animation.pause()
          const end = animation.effect.getComputedTiming().endTime
          const next = Number(animation.currentTime ?? 0) + step
          if (next >= end) animation.finish()
          else animation.currentTime = next
        }
      }, STEP_MS)
      await add(STEP_MS)
    }
  }
  const tap = async (target) => {
    const box = await target.boundingBox()
    await moveFinger(page, box.x + box.width / 2, box.y + box.height / 2)
    await add(260)
    await target.tap()
    await play(250)
    await hideFinger(page)
  }
  const answer = async (option) => {
    const question = await page.locator('.slip:not(.leaving) h3').first().innerText()
    await tap(page.locator('.slip:not(.leaving)').getByRole('button', { name: option }))
    await add(350)
    const isAnswered = page.waitForResponse((response) => response.url().endsWith('/answer'))
    await tap(page.getByRole('button', { name: 'Send answer' }))
    await isAnswered
    // The receipt stays for a moment, then the next question comes.
    for (let step = 0; step < 100; step++) {
      await play(STEP_MS)
      const shown = await page.locator('.slip:not(.leaving) h3').first().innerText()
      if (shown !== question) break
    }
    await play(400)
  }

  await add(1100)
  const [still] = frames
  await answer('Harbor time')
  await add(900)
  await answer('Fri 12:00')
  await add(1800)

  const pictures = []
  for (const { screen } of frames) {
    const items = [{ frame: 'phone', screen, screenWidth: PHONE.width, x: 20, y: 14 }]
    pictures.push(await compose(browser, { width: WIDTH, height: HEIGHT, colors, items }))
  }
  await savePicture(pictures[frames.indexOf(still)], files.still)
  const small = await Promise.all(pictures.map((png) => sharp(png).resize({ width: CLIP_WIDTH }).png().toBuffer()))
  await sharp(small, { join: { animated: true } })
    .webp({ quality: 74, alphaQuality: 80, effort: 5, loop: 0, delay: frames.map(({ ms }) => ms) })
    .toFile(files.clip)
}

/** A dot that shows where the finger is. */
async function addFinger(page) {
  await page.evaluate(() => {
    const finger = document.createElement('div')
    finger.id = 'finger'
    finger.style.cssText =
      'position:fixed;z-index:9999;width:46px;height:46px;margin:-23px 0 0 -23px;border-radius:50%;pointer-events:none;' +
      'background:rgb(120 120 130/.42);border:2px solid rgb(255 255 255/.8);box-shadow:0 2px 8px rgb(0 0 0/.3);display:none'
    document.body.append(finger)
  })
}

async function moveFinger(page, x, y) {
  await page.evaluate(
    ([left, top]) =>
      Object.assign(document.getElementById('finger').style, { left: `${left}px`, top: `${top}px`, display: 'block' }),
    [x, y],
  )
}

async function hideFinger(page) {
  await page.evaluate(() => (document.getElementById('finger').style.display = 'none'))
}
