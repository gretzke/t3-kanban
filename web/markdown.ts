import { h, type ComponentChildren } from 'preact'

// Text stays in text nodes. Only explicit web links produce an element with a URL.
function inline(text: string): ComponentChildren[] {
  const parts: ComponentChildren[] = []
  const pattern = /`([^`\n]+)`|\*\*([^*\n]+)\*\*|\*([^*\n]+)\*|\[([^\[\]\n]+)\]\((https?:\/\/[^\s)]+)\)/gi
  let start = 0
  for (const match of text.matchAll(pattern)) {
    parts.push(text.slice(start, match.index))
    const [raw, code, bold, italic, label, url] = match
    if (url) parts.push(h('a', { href: url, target: '_blank', rel: 'noopener noreferrer' }, label))
    else parts.push(h(code ? 'code' : bold ? 'strong' : 'em', null, code || bold || italic))
    start = match.index + raw.length
  }
  parts.push(text.slice(start))
  return parts
}

export function markdown(text: string) {
  const blocks: ComponentChildren[] = []
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  const item = /^\s*([-*+]|\d+\.)\s+(.+)/
  const heading = /^(#{1,6})\s+(.+)/
  let i = 0
  while (i < lines.length) {
    const line = lines[i++]
    if (!line.trim()) continue
    const title = line.match(heading)
    const bullet = line.match(item)
    if (line.startsWith('```')) {
      const start = i
      while (i < lines.length && !lines[i].startsWith('```')) i++
      blocks.push(h('pre', null, h('code', null, lines.slice(start, i++).join('\n'))))
    } else if (title) {
      blocks.push(h('h' + Math.min(6, title[1].length + 1), null, inline(title[2])))
    } else if (bullet) {
      const ordered = bullet[1].endsWith('.')
      const items = [h('li', null, inline(bullet[2]))]
      while (i < lines.length) {
        const next = lines[i].match(item)
        if (!next || next[1].endsWith('.') !== ordered) break
        items.push(h('li', null, inline(next[2])))
        i++
      }
      blocks.push(h(ordered ? 'ol' : 'ul', null, items))
    } else {
      const start = i - 1
      while (
        i < lines.length &&
        lines[i].trim() &&
        !item.test(lines[i]) &&
        !heading.test(lines[i]) &&
        !lines[i].startsWith('```')
      )
        i++
      blocks.push(h('p', null, inline(lines.slice(start, i).join('\n'))))
    }
  }
  return blocks
}
