import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { boardColors } from '../src/server/board-colors.ts'
import { PALETTES } from '../src/server/t3-palettes.ts'
import { COLOR_VARIABLES, themeHead, themeStyle, type BoardTheme } from '../src/shared/theme.ts'
import { applyTheme } from '../web/theme.ts'
import { REPO } from './harness.ts'

const iris = { light: boardColors(PALETTES.iris.light), dark: boardColors(PALETTES.iris.dark) }
const dark: BoardTheme = { light: iris.dark, dark: iris.dark }

test('the head of the page has the colors of both looks', () => {
  const head = themeHead(iris)
  const { light } = iris
  assert.ok(head.startsWith(
    `<meta name="theme-color" media="(prefers-color-scheme: light)" data-theme content="${light.colors.bg}">` +
      `<meta name="theme-color" media="(prefers-color-scheme: dark)" data-theme content="${iris.dark.colors.bg}"><style data-theme>`,
  ))
  const style = themeStyle(iris)
  assert.ok(style.startsWith(`:root{color-scheme:light;-webkit-font-smoothing:auto;--bg:${light.colors.bg};--paper:`))
  assert.match(style, /@media \(prefers-color-scheme:dark\)\{:root\{color-scheme:dark;-webkit-font-smoothing:antialiased;[^{}]+\}\}$/)
  assert.ok(style.includes(`--on-primary:${light.colors.onPrimary};`))
  assert.doesNotMatch(themeStyle(dark), /@media/)
  assert.match(themeStyle(dark), /^:root\{color-scheme:dark;[^{}]+\}$/)
})

test('the stylesheet does not set the colors of the theme', () => {
  const css = readFileSync(join(REPO, 'web/style.css'), 'utf8')
  for (const name of Object.values(COLOR_VARIABLES)) assert.ok(!css.includes(`${name}:`), name)
  assert.doesNotMatch(css, /color-scheme/)
})

/** The part of the DOM that applyTheme uses. */
class FakeHead {
  elements: { tag: string; content: string | null; textContent: string }[] = []
  readonly log: string[] = []

  querySelectorAll(selector: string) {
    assert.equal(selector, '[data-theme]')
    return this.elements.map((element) => ({
      textContent: element.textContent,
      matches: (tag: string) => tag === element.tag,
      getAttribute: () => element.content,
      remove: () => {
        this.log.push('remove')
        this.elements.splice(this.elements.indexOf(element), 1)
      },
    }))
  }

  insertAdjacentHTML(place: string, html: string) {
    assert.equal(place, 'beforeend')
    this.log.push('insert')
    for (const [, tag, content, textContent] of html.matchAll(/<(meta|style)(?:[^>]* content="([^"]*)")?[^>]*>([^<]*)/g)) {
      this.elements.push({ tag: tag!, content: content ?? null, textContent: textContent! })
    }
  }
}

test('applyTheme changes the head only for another theme, and is never without colors', () => {
  const head = new FakeHead()
  const apply = (theme: BoardTheme) => applyTheme(theme, head as unknown as HTMLElement)
  apply(iris)
  assert.deepEqual(head.elements.map(({ tag, content }) => [tag, content]), [
    ['meta', iris.light.colors.bg],
    ['meta', iris.dark.colors.bg],
    ['style', null],
  ])
  assert.equal(head.elements[2]!.textContent, themeStyle(iris))
  apply(structuredClone(iris))
  assert.deepEqual(head.log, ['insert'])
  apply(dark)
  assert.deepEqual(head.log, ['insert', 'insert', 'remove', 'remove', 'remove'])
  assert.deepEqual(head.elements.map(({ textContent }) => textContent), ['', '', themeStyle(dark)])
  head.elements[0]!.content = '#123456'
  apply(dark)
  assert.equal(head.elements[0]!.content, iris.dark.colors.bg)
})
