import type { TicketDetail } from '../src/shared/types.ts'
import { useState } from 'preact/hooks'
import { AnswerSheet } from './inbox.tsx'
import { dateLabel } from './common.tsx'
import { Icon } from './icons.tsx'

export function TicketQuestions({ item }: { item: TicketDetail }) {
  const [key, setKey] = useState('')
  const active = item.questions.find((q) => q.key === key)
  return (
    <>
      {item.questions
        .filter((q) => q.status === 'open')
        .map((q) => (
          <div class="ticket-question" key={q.key}>
            <a href={'/q/' + q.key}>
              <Icon name="questions" />
              <span>
                {q.blocking && <small>Work blocked</small>}
                {q.question}
              </span>
            </a>
            <button class="answer" onClick={() => setKey(q.key)}>
              Answer
            </button>
          </div>
        ))}
      {active && <AnswerSheet item={active} close={() => setKey('')} />}
    </>
  )
}

export function References({ item }: { item: TicketDetail }) {
  const [allDocs, setAllDocs] = useState(false)
  const { docs, questions } = item
  return (
    <div class="references">
      {questions
        .filter((q) => q.status === 'withdrawn')
        .map((q) => (
          <a key={q.key} class="question-link" href={'/q/' + q.key}>
            <Icon name="questions" />
            {q.question}
            <span>{q.status}</span>
          </a>
        ))}
      {!!docs.length && (
        <section id="docs">
          <h2>Docs</h2>
          {(allDocs ? docs : docs.slice(0, 3)).map((d) => (
            <a key={d.key} class="reference doc-link" href={'/d/' + d.key}>
              <Icon name="document" size={18} />
              <span>{d.title}</span>
              <time dateTime={d.updatedAt}>{dateLabel(d.updatedAt)}</time>
            </a>
          ))}
          {docs.length > 3 && (
            <button class="more" onClick={() => setAllDocs(!allDocs)}>
              {allDocs ? 'Show fewer' : 'Show all ' + docs.length + ' docs'}
            </button>
          )}
        </section>
      )}
    </div>
  )
}

export function History({ item }: { item: TicketDetail }) {
  const [allAnswers, setAllAnswers] = useState(false)
  const { commits, questions } = item
  const answers = questions.filter((q) => q.answer)
  if (!answers.length && !commits.length) return null
  return (
    <div class="references history">
      {!!commits.length && (
        <details id="commits" open={commits.length <= 3}>
          <summary>
            <Icon name="commit" size={19} />
            Commits ({commits.length})<Icon name="down" size={16} />
          </summary>
          {commits.map((c) => (
            <div key={c.hash} class="reference commit">
              <code title={c.hash}>{c.hash.slice(0, 7)}</code>
              {c.subject}
            </div>
          ))}
        </details>
      )}
      {!!answers.length && (
        <section id="answers">
          <h2>Answers</h2>
          {(allAnswers ? answers : answers.slice(0, 2)).map((q) => (
            <a key={q.key} class="response" href={'/q/' + q.key}>
              <strong>{q.question}</strong>
              <span>{q.answer!.text}</span>
            </a>
          ))}
          {answers.length > 2 && (
            <button class="more" onClick={() => setAllAnswers(!allAnswers)}>
              {allAnswers ? 'Show fewer' : 'Show all ' + answers.length + ' answers'}
            </button>
          )}
        </section>
      )}
    </div>
  )
}

export function TicketIndex({ item }: { item: TicketDetail }) {
  const sections = [
    { label: 'Docs', count: item.docs.length },
    { label: 'Commits', count: item.commits.length },
    { label: 'Answers', count: item.questions.filter((q) => q.answer).length },
    { label: 'Comments', count: item.comments.length },
  ].filter((s) => s.count)
  if (sections.length < 2) return null
  function jump(id: string) {
    const target = document.getElementById(id)
    if (target instanceof HTMLDetailsElement) target.open = true
    target?.scrollIntoView()
  }
  return (
    <div class="ticket-index">
      {sections.map((s) => (
        <button onClick={() => jump(s.label.toLowerCase())}>
          {s.label}
          <span>{s.count}</span>
        </button>
      ))}
    </div>
  )
}
