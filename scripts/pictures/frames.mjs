// Puts screens into a window or a phone, on a transparent background.
import sharp from 'sharp'

const asUrl = (png) => `data:image/png;base64,${png.toString('base64')}`

/** Pixels of the pictures for each CSS pixel. */
export const SCALE = 2

/** The part above the web app on a phone. */
export const STATUS_BAR = 50
export const PHONE = { width: 390, height: 844 - STATUS_BAR }

const CSS = `
  * { box-sizing: border-box; margin: 0 }
  body { position: relative; background: transparent; font: 600 16px -apple-system, system-ui, sans-serif }
  .item { position: absolute; transform-origin: 0 0 }
  .item img { display: block }
  .window { border-radius: 14px; overflow: hidden; border: 1px solid var(--edge); background: var(--bar);
    box-shadow: 0 2px 6px rgb(0 0 0 / .1), 0 18px 44px rgb(0 0 0 / var(--shadow)) }
  .window header { display: flex; gap: 9px; padding: 13px 16px; border-bottom: 1px solid var(--edge) }
  .window i { width: 13px; height: 13px; border-radius: 50%; background: var(--dot) }
  .phone { border-radius: 62px; padding: 11px; background: #17181b;
    box-shadow: inset 0 0 0 2px #4a4c52, 0 2px 6px rgb(0 0 0 / .14), 0 18px 44px rgb(0 0 0 / var(--shadow)) }
  .phone main { border-radius: 51px; overflow: hidden; background: var(--bg) }
  .phone header { height: ${STATUS_BAR}px; padding: 17px 34px 0 44px; display: flex; justify-content: space-between;
    align-items: start; color: var(--text); position: relative }
  .phone header::before { content: ''; position: absolute; left: 50%; top: 11px; width: 116px; height: 33px;
    margin-left: -58px; border-radius: 20px; background: #000 }
  .phone svg { margin-top: 2px }
  .card { border-radius: 18px; overflow: hidden; border: 1px solid var(--edge) }
  .half { position: absolute; inset: 0; clip-path: polygon(100% 0, 100% 100%, 0 100%) }
`

const STATUS = `<svg width="52" height="16" viewBox="0 0 52 16" fill="currentColor"><rect y="9" width="3.5" height="6" rx="1"/>
  <rect x="5.5" y="6" width="3.5" height="9" rx="1"/><rect x="11" y="3" width="3.5" height="12" rx="1"/>
  <rect x="24.7" y="2.7" width="23" height="11.6" rx="3.6" fill="none" stroke="currentColor" stroke-width="1.4" opacity=".5"/>
  <rect x="26.6" y="4.6" width="19.2" height="7.8" rx="2"/><rect x="49" y="6.4" width="1.8" height="4.4" rx=".9" opacity=".5"/></svg>`

const FRAMES = {
  window: (image) => `<div class="window"><header><i></i><i></i><i></i></header>${image}</div>`,
  phone: (image) => `<div class="phone"><main><header><span>9:41</span>${STATUS}</header>${image}</main></div>`,
  card: (image) => `<div class="card">${image}</div>`,
}

/**
 * Items have a frame, a screen, its width in CSS pixels, and x, y and scale in the picture. An item with a second
 * screen shows it in the lower right half.
 */
export async function compose(browser, { width, height, colors, items }) {
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: SCALE })
  const page = await context.newPage()
  const isDark = colors.appearance === 'dark'
  const variables = {
    '--bg': colors.bg,
    '--text': colors.text,
    '--bar': colors.paper,
    '--edge': isDark ? 'rgb(255 255 255 / .16)' : 'rgb(0 0 0 / .13)',
    '--dot': isDark ? 'rgb(255 255 255 / .24)' : 'rgb(0 0 0 / .16)',
    '--shadow': isDark ? '.5' : '.17',
  }
  const style = Object.entries(variables).map(([name, value]) => `${name}:${value}`)
  const html = items.map(({ frame, screen, second, screenWidth, x, y, scale = 1 }) => {
    const image = `<img src="${asUrl(screen)}" width="${screenWidth}">`
    const half = second ? `<div class="half"><img src="${asUrl(second)}" width="${screenWidth}"></div>` : ''
    return `<div class="item" style="left:${x}px;top:${y}px;transform:scale(${scale})">${FRAMES[frame](image + half)}</div>`
  })
  await page.setContent(`<style>${CSS}</style><body style="${style.join(';')}">${html.join('')}</body>`)
  await page.evaluate(() => Promise.all([...document.images].map((image) => image.decode())))
  const picture = await page.screenshot({ omitBackground: true, type: 'png' })
  await context.close()
  return picture
}

/** WebP keeps the transparent background. Without withMetadata, sharp writes no metadata. */
export async function savePicture(png, file) {
  await sharp(png).webp({ quality: 82, alphaQuality: 90, effort: 4, smartSubsample: true }).toFile(file)
}
