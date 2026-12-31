// Draws the cover pictures of the demo tickets into scripts/demo. All of them are code, so nothing needs a license.
import { join } from 'node:path'
import sharp from 'sharp'

const FOLDER = join(import.meta.dirname, '../demo')
const WIDTH = 1200
const HEIGHT = 660

/** The same numbers in each run. */
function randomFrom(seed) {
  let state = seed
  return () => {
    state = (state * 1664525 + 1013904223) % 4294967296
    return state / 4294967296
  }
}

const range = (count) => Array.from({ length: count }, (_, index) => index)
const svg = (...parts) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 ${WIDTH} ${HEIGHT}">${parts.flat(3).join('')}</svg>`
const rect = (x, y, width, height, fill, more = '') =>
  `<rect x="${x}" y="${y}" width="${width}" height="${height}" fill="${fill}" ${more}/>`
const path = (d, more) => `<path d="${d}" ${more}/>`

/** Bird calls over a dark sea of noise. */
function spectrum() {
  const random = randomFrom(7)
  const stops = [
    [13, 8, 35],
    [66, 20, 104],
    [158, 42, 99],
    [231, 93, 56],
    [252, 187, 60],
    [252, 250, 180],
  ]
  const color = (value) => {
    const at = Math.min(0.999, Math.max(0, value)) * (stops.length - 1)
    const [low, high] = [stops[Math.floor(at)], stops[Math.floor(at) + 1]]
    return `rgb(${low.map((part, index) => Math.round(part + (high[index] - part) * (at % 1))).join()})`
  }
  const cell = 12
  const columns = WIDTH / cell
  const rows = HEIGHT / cell
  return svg(
    range(columns).map((x) =>
      range(rows).map((y) => {
        const height = 1 - y / rows
        const phrase = Math.sin(x / 5.2) > -0.35 ? 1 : 0.12
        const call = 0.5 + 0.2 * Math.sin(x / 2.6) + 0.1 * Math.sin(x / 13)
        const tone = (center, width) => Math.exp(-(((height - center) / width) ** 2))
        const value =
          0.42 * (1 - height) ** 3 +
          phrase * (0.95 * tone(call, 0.045) + 0.5 * tone(call * 1.42, 0.035) + 0.3 * tone(call * 0.52, 0.04)) +
          random() * 0.13
        return rect(x * cell, y * cell, cell + 0.5, cell + 0.5, color(value))
      }),
    ),
  )
}

/** A harbor from above, with lines of the same depth. */
function harbor() {
  const shore = 'M0 0H1200V190Q1010 150 930 250T700 330Q560 330 520 220T300 170Q150 160 0 270Z'
  const shades = ['#a9dfe0', '#7cc9d3', '#4fadc4', '#2f8db2', '#1f6d9a', '#174f7c']
  return svg(
    rect(0, 0, WIDTH, HEIGHT, shades[0]),
    shades.slice(1).map((shade, index) =>
      path(
        `M0 ${330 + index * 66}Q160 ${230 + index * 62} 330 ${262 + index * 64}T560 ${392 + index * 52}Q700 ${430 + index * 50} 860 ${372 + index * 58}T1200 ${270 + index * 74}V660H0Z`,
        `fill="${shade}" stroke="#ffffff" stroke-opacity=".55" stroke-width="3"`,
      ),
    ),
    path(shore, 'fill="#f3e3bd"'),
    path('M0 0H1200V130Q1000 90 890 180T690 250Q600 250 560 150T300 100Q140 90 0 190Z', 'fill="#9cc48a"'),
    path('M690 300L770 470M930 230L1010 420L960 470', 'fill="none" stroke="#6d5b48" stroke-width="20" stroke-linecap="round" stroke-linejoin="round"'),
    [
      [850, 420, -20],
      [905, 350, 15],
      [600, 520, 40],
      [240, 400, -30],
    ].map(([x, y, turn]) =>
      path('M0 -34Q20 -8 14 30H-14Q-20 -8 0 -34Z', `fill="#fffdf7" stroke="#2b4a5e" stroke-width="5" transform="translate(${x} ${y}) rotate(${turn})"`),
    ),
    `<circle cx="420" cy="500" r="30" fill="#e8503a" stroke="#fff" stroke-width="9"/>`,
  )
}

/** Test tiles from light to dark. */
function glazes() {
  const random = randomFrom(23)
  const rows = [
    ['#f4e6cf', '#eccb95', '#d99c55', '#b96a34', '#7d3f22'],
    ['#dcecd9', '#a7cfb0', '#64a487', '#2f7566', '#17443f'],
    ['#dceaf2', '#a3c8dd', '#5d97c0', '#2e6296', '#1b365f'],
  ]
  return svg(
    rect(0, 0, WIDTH, HEIGHT, '#ece4da'),
    rows.map((row, y) =>
      row.map((color, x) => {
        const left = 50 + x * 224
        const top = 40 + y * 200
        return [
          rect(left + 5, top + 9, 204, 180, '#8d7c6a', 'rx="20" opacity=".35"'),
          rect(left, top, 204, 180, color, 'rx="20"'),
          path(`M${left + 22} ${top + 34}Q${left + 90} ${top + 12} ${left + 176} ${top + 30}`, 'fill="none" stroke="#fff" stroke-opacity=".55" stroke-width="12" stroke-linecap="round"'),
          range(16).map(
            () =>
              `<circle cx="${left + 16 + random() * 172}" cy="${top + 52 + random() * 112}" r="${2 + random() * 5}" fill="${random() > 0.5 ? '#fff' : '#3b2a1c'}" opacity=".28"/>`,
          ),
        ]
      }),
    ),
  )
}

/** A city map with the way to work. */
function route() {
  const streets = [
    'M-20 160L1220 90',
    'M-20 360L1220 300',
    'M-20 560L1220 540',
    'M180 -20L230 680',
    'M420 -20L440 680',
    'M690 -20L660 680',
    'M930 -20L960 680',
  ]
  const way = 'M110 575L436 552L428 340L945 306L1082 302'
  return svg(
    rect(0, 0, WIDTH, HEIGHT, '#eceff0'),
    path('M700 330L950 316L955 545L664 555Z', 'fill="#b9dcae"'),
    path('M236 150L418 140L424 340L234 352Z', 'fill="#b9dcae"'),
    path('M-20 470Q220 400 520 470T1220 420V500Q820 560 520 535T-20 560Z', 'fill="#9ccbe8"'),
    streets.map((street) => path(street, 'stroke="#cfd6d9" stroke-width="34"')),
    streets.map((street) => path(street, 'stroke="#ffffff" stroke-width="26"')),
    path(way, 'fill="none" stroke="#ffffff" stroke-width="40" stroke-linecap="round" stroke-linejoin="round"'),
    path(way, 'fill="none" stroke="#e0457b" stroke-width="24" stroke-linecap="round" stroke-linejoin="round"'),
    '<circle cx="110" cy="575" r="30" fill="#fff" stroke="#e0457b" stroke-width="14"/>',
    path('M1082 300Q1002 200 1002 150A80 80 0 0 1 1162 150Q1162 200 1082 300Z', 'fill="#8c1f4b"'),
    '<circle cx="1082" cy="148" r="30" fill="#fff"/>',
  )
}

/** The page with the bread of the week. */
function loaf() {
  const bread = (x, y, scale, crust, light) =>
    `<g transform="translate(${x} ${y}) scale(${scale})">
      <ellipse cx="0" cy="104" rx="210" ry="24" fill="#7a4a24" opacity=".22"/>
      <path d="M-220 40Q-220 -110 0 -110T220 40Q220 104 150 104H-150Q-220 104 -220 40Z" fill="${crust}"/>
      <path d="M-196 20Q-180 -86 0 -88T196 20Q120 -40 0 -40T-196 20Z" fill="${light}" opacity=".55"/>
      ${[-120, -30, 60].map((left) => `<path d="M${left} 26Q${left + 20} -50 ${left + 78} -74" fill="none" stroke="#fbeccb" stroke-width="20" stroke-linecap="round"/>`).join('')}
    </g>`
  return svg(
    rect(0, 0, WIDTH, HEIGHT, '#ffd36b'),
    '<circle cx="600" cy="350" r="290" fill="#ffe3a1"/>',
    bread(300, 420, 0.85, '#a8632c', '#d99a55'),
    bread(910, 420, 0.85, '#6e3d20', '#a36a3f'),
    bread(605, 350, 1.25, '#c47a35', '#eeb269'),
  )
}

/** A page of a field guide. */
function leaf() {
  const veins = range(7).map((index) => {
    const y = 130 + index * 58
    const reach = 150 * Math.sin(((index + 1.3) / 8.6) * Math.PI)
    return `M600 ${y + 46}Q${600 - reach * 0.5} ${y + 20} ${600 - reach} ${y - 26}M600 ${y + 46}Q${600 + reach * 0.5} ${y + 20} ${600 + reach} ${y - 26}`
  })
  const blade = 'M600 60Q790 190 772 350T600 560Q446 490 428 350T600 60Z'
  const small = (x, y, turn, color) =>
    `<g transform="translate(${x} ${y}) rotate(${turn}) scale(.5) translate(-600 -330)">
      <path d="${blade}" fill="${color}"/><path d="M600 60V640" stroke="#f6f0df" stroke-width="10" fill="none"/></g>`
  return svg(
    rect(0, 0, WIDTH, HEIGHT, '#f6f0df'),
    small(240, 330, -28, '#a8b86a'),
    small(960, 330, 26, '#d08a3c'),
    path(blade, 'fill="#3f8a55"'),
    path('M600 60Q790 190 772 350T600 560Z', 'fill="#2f7446"'),
    path('M600 540V640', 'stroke="#2f7446" stroke-width="14" stroke-linecap="round"'),
    path(`M600 60V560${veins.join('')}`, 'fill="none" stroke="#dff0cf" stroke-width="8" stroke-linecap="round"'),
  )
}

/** A stairway in the evening, where the route must not go. */
function stairs() {
  const steps = range(9).map((index) => {
    const top = 292 + index * 41
    const half = 170 + index * 46
    return [
      rect(600 - half, top, half * 2, 17, '#f7d9b0'),
      rect(600 - half, top + 17, half * 2, 24, index % 2 ? '#b77b5f' : '#ad7258'),
    ]
  })
  const house = (x, width, top, color) => [
    rect(x, top, width, HEIGHT - top, color),
    range(6).map((index) =>
      rect(x + 34 + (index % 2) * (width / 2 - 8), top + 50 + Math.floor(index / 2) * 120, 58, 76, index % 3 ? '#ffd98a' : '#5b3b5e', 'rx="6"'),
    ),
  ]
  const wheel = (x) => `<circle cx="${x}" cy="250" r="50" fill="none" stroke="#2a1d3a" stroke-width="11"/>`
  return svg(
    '<defs><linearGradient id="sky" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#6b4a86"/><stop offset=".55" stop-color="#ef8f6b"/></linearGradient></defs>',
    rect(0, 0, WIDTH, HEIGHT, 'url(#sky)'),
    '<circle cx="640" cy="196" r="92" fill="#ffd98a"/>',
    house(0, 260, 40, '#46305a'),
    house(940, 260, 80, '#46305a'),
    path('M260 290L420 292L190 660H0V290ZM940 290L780 292L1010 660H1200V290Z', 'fill="#6d4660"'),
    steps,
    path('M432 292L196 660M768 292L1004 660', 'stroke="#2a1d3a" stroke-width="14" stroke-linecap="round"'),
    path('M432 292V214M768 292V214M314 476V372M886 476V372M432 214L236 520M768 214L964 520', 'stroke="#2a1d3a" stroke-width="12" stroke-linecap="round" fill="none"'),
    wheel(520),
    wheel(690),
    path('M520 250L560 166H652L690 250M560 166L604 250L652 166M604 250H520M652 166L640 134H668M560 166L552 142M534 142H572', 'fill="none" stroke="#2a1d3a" stroke-width="11" stroke-linecap="round" stroke-linejoin="round"'),
  )
}

for (const [name, draw] of Object.entries({ stairs, spectrum, harbor, glazes, route, loaf, leaf })) {
  await sharp(Buffer.from(draw())).jpeg({ quality: 84, mozjpeg: true }).toFile(join(FOLDER, `${name}.jpg`))
}
