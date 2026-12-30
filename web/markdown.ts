import { h, type ComponentChildren } from 'preact'
import { useMemo } from 'preact/hooks'
import { decodeHTMLStrict } from 'entities'
import { lexer, type Token, type Tokens } from 'marked'
import { outsideLink } from './links.ts'

/** Null for relative, malformed and other URLs. Their label stays text. */
function webUrl(href: string) {
  try {
    const url = new URL(href)
    return /^https?:$/.test(url.protocol) ? url.href : null
  } catch {
    return null
  }
}

function webLink(href: string | null, label: ComponentChildren) {
  return href ? h('a', outsideLink(href), label) : label
}

function elements(tokens: Token[], depth = 0, inLink = false): ComponentChildren {
  if (depth > 50) throw new RangeError('Markdown nesting limit')
  const children = (items: Token[] = []) => elements(items, depth + 1, inLink)
  const row = (cells: Tokens.TableCell[], tag: 'th' | 'td') =>
    h(
      'tr',
      null,
      cells.map((cell) => h(tag, null, children(cell.tokens))),
    )

  return tokens.map((token): ComponentChildren => {
    switch (token.type) {
      case 'def':
      case 'space':
        return null
      case 'text':
        // Marked can escape bare ampersands and decode numeric references in the same token.
        return token.tokens ? children(token.tokens) : decodeHTMLStrict(token.raw)
      case 'escape':
        return token.text
      case 'paragraph':
        return h('p', null, children(token.tokens))
      case 'heading':
        return h('h' + Math.min(token.depth + 1, 6), null, children(token.tokens))
      case 'strong':
      case 'em':
      case 'del':
      case 'blockquote':
        return h(token.type, null, children(token.tokens))
      case 'br':
      case 'hr':
        return h(token.type, null)
      case 'list':
        return token.ordered
          ? h('ol', token.start === 1 ? null : { start: token.start }, children(token.items))
          : h('ul', null, children(token.items))
      case 'list_item':
        return h('li', null, children(token.tokens))
      case 'checkbox':
        return h('input', { type: 'checkbox', disabled: true, checked: !!token.checked })
      case 'codespan':
        return h('code', null, token.text)
      case 'code': {
        const language = /^[a-z0-9-]+$/.test(token.lang ?? '') ? 'language-' + token.lang : undefined
        return h('pre', null, h('code', { class: language }, token.text))
      }
      case 'link': {
        const href = inLink ? null : webUrl(token.href)
        return webLink(href, elements(token.tokens ?? [], depth + 1, inLink || !!href))
      }
      case 'image': {
        const alt = decodeHTMLStrict(token.text)
        return inLink ? alt : webLink(webUrl(token.href), alt || token.href)
      }
      case 'table':
        return h(
          'div',
          { class: 'table-scroll' },
          h(
            'table',
            null,
            h('thead', null, row(token.header, 'th')),
            h(
              'tbody',
              null,
              token.rows.map((cells: Tokens.TableCell[]) => row(cells, 'td')),
            ),
          ),
        )
      default:
        return token.raw
    }
  })
}

// After raw HTML, a link definition or a fence in the line of a list marker, a later fence can be text.
const HIDES_FENCE = /^(?:[ \t>]|(?:[-+*]|\d{1,9}[.)])[ \t])*(?:<|\[(?![ xX]\] +[^ `~<])|```|~~~)/

/** Leaves out the lines in a code fence, but only while it is certain that Marked sees the same fence. */
function* linesOutsideFences(text: string) {
  let fence: { lead: string; mark: string } | null = null
  let isCertain = true
  for (const line of text.split(/\r\n?|\n/)) {
    const [, lead, mark, info] = line.match(/^([ \t>]*)(?:(`{3,}(?=[^`]*$)|~{3,})(.*))?/)!
    if (fence) {
      const isInside = line.startsWith(fence.lead) || line.trimEnd() === fence.lead.trimEnd()
      const isEnd = mark?.startsWith(fence.mark) && !info.trim()
      if (isInside && !isEnd) continue
      isCertain = isInside && lead === fence.lead
      fence = null
      if (isCertain) continue
    } else if (isCertain && mark) {
      fence = { lead, mark }
      continue
    }
    if (HIDES_FENCE.test(line)) isCertain = false
    yield line
  }
}

const count = (text: string, pattern: RegExp) => text.match(pattern)?.length ?? 0

// Bound nesting, lists and tables before the lexer. It fills short table rows with empty cells.
function withinLimits(text: string) {
  let items = 0
  let columns = 0
  let cells = 0
  for (const line of linesOutsideFences(text)) {
    const [markers] = line.match(/^(?:[ \t]*(?:>|(?:[-+*]|\d{1,9}[.)])(?=[ \t]|$)))*/)!
    const lists = count(markers, /[-+*.)]/g)
    items += lists
    // A list nests two elements, the list and its item.
    if (items > 3000 || 2 * lists + count(markers, />/g) > 50) return false
    if (/ {41}/.test(markers.replace(/\t/g, '    '))) return false
    const row = line.replace(/^[ \t>]+/, '')
    if (!row) columns = cells = 0
    else if (/^[ \t|:-]+$/.test(row) && row.includes('|')) columns = Math.max(columns, count(row, /-+/g))
    else cells += columns
    if (cells > 5000) return false
  }
  return true
}

function renderMarkdown(text: string) {
  try {
    if (withinLimits(text)) return h('div', { class: 'markdown' }, elements(lexer(text)))
  } catch {
    // Preserve the entire source if lexing or mapping fails.
  }
  return h('div', { class: 'markdown plain' }, text)
}

export function Markdown({ text }: { text: string }) {
  return useMemo(() => renderMarkdown(text), [text])
}
