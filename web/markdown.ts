import { h, type ComponentChildren } from 'preact'
import { useMemo } from 'preact/hooks'
import { decodeHTMLStrict } from 'entities'
import { lexer, type Token, type Tokens } from 'marked'

function webLink(href: string, label: ComponentChildren) {
  try {
    const url = new URL(href)
    if (url.protocol === 'https:' || url.protocol === 'http:')
      return h('a', { href: url.href, target: '_blank', rel: 'noopener noreferrer' }, label)
  } catch {
    // Relative and malformed URLs stay text.
  }
  return label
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
      case 'link':
        return inLink ? children(token.tokens) : webLink(token.href, elements(token.tokens ?? [], depth + 1, true))
      case 'image': {
        const alt = decodeHTMLStrict(token.text)
        return inLink ? alt : webLink(token.href, alt || token.href)
      }
      case 'table':
        if (token.header.length * (token.rows.length + 1) > 5000) return h('div', { class: 'plain' }, token.raw)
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

// Bound expensive nesting before the lexer descends into quotes and lists.
function withinLimits(text: string) {
  if (/(?:>[ \t]*){51}/.test(text)) return false
  let items = 0
  for (const [, indent] of text.matchAll(/^([ \t]*)(?:[-+*]|\d{1,9}[.)])(?:[ \t]|$)/gm)) {
    if (++items > 3000 || indent.replace(/\t/g, '    ').length > 40) return false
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
