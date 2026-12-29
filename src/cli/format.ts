import type {
  AddTagsResult,
  Comment,
  Delivery,
  Media,
  OrchestratorInfo,
  Project,
  Question,
  Tag,
  TicketDetail,
  TicketSummary,
} from '../shared/types.ts'

export function ticketLine(ticket: TicketSummary): string {
  const tags = ticket.tags.map((tag) => `#${tag}`).join(' ')
  return [ticket.key, ticket.status, ticket.title, tags].filter((part) => part !== '').join('  ')
}

export function ticketList(tickets: TicketSummary[]): string {
  return tickets.length === 0 ? 'No tickets.' : tickets.map(ticketLine).join('\n')
}

export function ticketText(ticket: TicketDetail): string {
  const { thread } = ticket
  const sections = [
    [
      ticketLine(ticket),
      `Created by ${authorName(ticket.createdBy)} at ${ticket.createdAt}, updated at ${ticket.updatedAt}`,
      thread && `Claimed by thread: ${thread.link ?? thread.id}`,
    ]
      .filter(Boolean)
      .join('\n'),
    ticket.description,
    ticket.media.length > 0 ? `Media:\n${ticket.media.map(mediaLine).join('\n')}` : '',
    ...ticket.comments.map(commentText),
    ...ticket.questions.map(questionText),
  ]
  return sections.filter((section) => section !== '').join('\n\n')
}

export function commentText(comment: Comment): string {
  return [
    `Comment by ${authorName(comment.author)} at ${comment.createdAt}${deliveryNote(comment.delivery)}:`,
    comment.body,
    ...comment.media.map(mediaLine),
  ]
    .filter((line) => line !== '')
    .join('\n')
}

export function questionLine(question: Question): string {
  const parts = [question.key, question.status, question.question]
  if (question.answer) parts.push(`Answer: ${question.answer.text}`)
  return parts.join('  ')
}

export function questionList(questions: Question[]): string {
  return questions.length === 0 ? 'No questions.' : questions.map(questionLine).join('\n')
}

export function questionText(question: Question): string {
  const { answer } = question
  return [
    `${question.key}  ${question.status}${question.blocking ? '  blocking' : ''}${ticketNote(question)}`,
    `Question: ${question.question}`,
    question.context && `Context: ${question.context}`,
    ...question.options.map(
      (option, index) => `  ${index + 1}. ${option}${index === question.recommended ? ' (recommended)' : ''}`,
    ),
    ...question.media.map(mediaLine),
    answer &&
      `Answer of the user${answer.option === null ? ' (own words)' : ''}: ${answer.text}${deliveryNote(question.delivery)}`,
    question.withdrawReason && `Withdrawn: ${question.withdrawReason}`,
  ]
    .filter(Boolean)
    .join('\n')
}

function ticketNote(question: Question): string {
  return question.ticketKey ? `  ${question.ticketKey}` : ''
}

export function projectList(projects: Project[]): string {
  return projects.map((project) => `${project.prefix}  ${project.label}  ${project.root}`).join('\n')
}

export function orchestratorText({ project, orchestrator, isThisThread }: OrchestratorInfo): string {
  if (!orchestrator) {
    return `${project.label} has no orchestrator chat. Register this chat with: kanban orchestrator register`
  }
  const name = [orchestrator.title, orchestrator.link ?? orchestrator.id].filter(Boolean).join('  ')
  return `Orchestrator chat of ${project.label}: ${name}${isThisThread ? '  (this chat)' : ''}`
}

export function tagList(tags: Tag[]): string {
  return tags.length === 0 ? 'No tags.' : tags.map((tag) => `${tag.name}  ${tag.tickets}`).join('\n')
}

export function addedTags(result: AddTagsResult): string {
  const lines = [ticketLine(result.ticket)]
  for (const tag of result.created) {
    const similar = result.similar[tag]
    lines.push(similar ? `New tag: ${tag}. Similar tags exist: ${similar.join(', ')}` : `New tag: ${tag}`)
  }
  return lines.join('\n')
}

function mediaLine(media: Media): string {
  return `  ${media.path}  ${media.mime}  ${media.size} bytes`
}

function authorName(author: 'human' | 'agent'): string {
  return author === 'human' ? 'the user' : 'an agent'
}

function deliveryNote(delivery: Delivery | null): string {
  return delivery && delivery.state !== 'sent' ? ` (delivery: ${delivery.state})` : ''
}
