/** All texts that go to a thread. No titles, because an agent can edit a title. */

export function startMessage(cmd: string, key: string): string {
  const lines = [
    `Work on ticket ${key} from the user's kanban board.`,
    '',
    `1. Run \`${cmd} claim ${key}\`. Then run \`${cmd} show ${key}\` to read the ticket, its comments and the paths of its media.`,
    `2. Run \`${cmd} tags\`. Add tags that fit with \`${cmd} tag add ${key} <tag>\`. Use existing tags if they fit.`,
    `3. Do the work. Record important decisions with \`${cmd} comment ${key} "<text>"\`.`,
    `4. If you need a decision from the user, use \`${cmd} question ask\`. Continue with all work that does not depend on the answer. Do not wait or poll. The answer arrives in this thread.`,
    `5. When the work is ready for the user, run \`${cmd} move ${key} review --comment "<result>"\`. Use \`done\` only if the user has nothing left to check.`,
    '',
    `The kanban skill has the full rules. \`${cmd} --help\` lists all commands.`,
  ]
  if (cmd === 'kanban') lines.push('If the shell does not find kanban, use ~/.kanban/bin/kanban.')
  return lines.join('\n')
}

export function resumeMessage(cmd: string, key: string, ref: string): string {
  return `The user wants you to continue the work on ticket ${key} from the kanban board.

Run \`${cmd} claim ${key}\`. Then run \`${cmd} show ${key}\` to read the new comments. When the work is ready, run \`${cmd} move ${key} review --comment "<result>"\`.

Reference: ${ref}`
}

export function commentMessage(cmd: string, key: string, body: string, paths: string[], ref: string): string {
  const parts = [`The user commented on ticket ${key} on the kanban board:`]
  if (body) parts.push(body)
  if (paths.length > 0) parts.push(['Attached files:', ...paths.map((path) => `- ${path}`)].join('\n'))
  parts.push(
    `This is a message from the user, sent by the kanban board. \`${cmd} show ${key}\` shows the same comment.\nReference: ${ref}`,
  )
  return parts.join('\n\n')
}

export function answerMessage(
  cmd: string,
  key: string,
  question: string,
  answer: { text: string; ownWords: boolean },
  ref: string,
): string {
  const label = answer.ownWords ? "Answer (the user's own words)" : 'Answer'
  return `The user answered question ${key} on the kanban board.

Question: ${question}
${label}: ${answer.text}

This is the user's answer, sent by the kanban board. \`${cmd} question show ${key}\` shows the same answer.
Reference: ${ref}`
}
