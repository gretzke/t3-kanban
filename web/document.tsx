import type { Doc } from '../src/shared/types.ts'
import { api } from './api.ts'
import { PageHeader } from './common.tsx'
import { Icon } from './icons.tsx'
import { Markdown } from './markdown.ts'
import { act, back, go, path } from './state.ts'

export function dateLabel(iso: string) {
  return new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })
}

export function DocumentPage({ item }: { item: Doc }) {
  const parent = '/t/' + item.ticketKey
  const current = item.versions.find((v) => v.version === item.shownVersion)!
  function remove() {
    if (!confirm('Delete ' + item.key + ' and all its versions?')) return
    const route = path.value
    void act(
      () => api.deleteDoc(item.key),
      () => {
        if (path.value === route) back(parent)
      },
    )
  }
  const heading = '# ' + item.title
  const body =
    item.body === heading || item.body.startsWith(heading + '\n') || item.body.startsWith(heading + '\r\n')
      ? item.body.slice(heading.length)
      : item.body
  return (
    <article class="page document">
      <PageHeader title={item.key} to={parent}>
        <a class="action" href={parent}>
          {item.ticketKey}
        </a>
        <label class="version">
          <select
            aria-label="Version"
            value={current.version}
            onChange={(e) => {
              const v = Number(e.currentTarget.value)
              go('/d/' + item.key + (v === item.version ? '' : '?version=' + v), true)
            }}
          >
            {item.versions.map((v) => (
              <option key={v.version} value={v.version}>
                Version {v.version}
                {v.version === item.version ? ' (latest)' : ''}
              </option>
            ))}
          </select>
          <Icon name="down" size={16} />
        </label>
        <button aria-label="Delete document" onClick={remove}>
          <Icon name="trash" />
        </button>
      </PageHeader>
      <div class="content">
        <h1>{item.title}</h1>
        <div class="byline">
          {item.author === 'human' ? 'You' : 'Agent'} ·{' '}
          <time dateTime={current.createdAt}>{dateLabel(current.createdAt)}</time>
        </div>
        <Markdown text={body} />
      </div>
    </article>
  )
}
