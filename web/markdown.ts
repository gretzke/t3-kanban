import { h, type ComponentChildren } from 'preact'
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

function elements(tokens: Token[], depth = 0): ComponentChildren {
  if (depth > 50) throw new RangeError('Markdown nesting limit')
  const children = (items: Token[] = []) => elements(items, depth + 1)
  const row = (cells: Tokens.TableCell[], tag: 'th' | 'td') =>
    h(
      'tr',
      null,
      cells.map((cell) => h(tag, null, children(cell.tokens))),
    )

  return tokens.map((token): ComponentChildren => {
    switch (token.type) {
      case 'space':
        return null
      case 'text':
        return token.tokens ? children(token.tokens) : token.text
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
        return h(token.ordered ? 'ol' : 'ul', null, children(token.items))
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
        return webLink(token.href, children(token.tokens))
      case 'image':
        return webLink(token.href, token.text || token.href)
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

export function Markdown({ text }: { text: string }) {
  try {
    // Bound repeated quote markers before the lexer descends into them.
    if (!/(?:>[ \t]*){51}/.test(text)) return h('div', { class: 'markdown' }, elements(lexer(text)))
  } catch {
    // Preserve the entire source if lexing or mapping fails.
  }
  return h('div', { class: 'markdown plain' }, text)
}
