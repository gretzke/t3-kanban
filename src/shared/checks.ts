import type { PrCheck } from './types.ts'

/** The definition in words, for the command and the web app. */
export function prCheckLines({ repos, author, events, withBots }: PrCheck): string[] {
  return [
    `Repositories: ${repos.length === 0 ? 'all' : repos.join(', ')}`,
    `Author: ${author ?? 'all'}`,
    `Events: ${events.join(', ')}`,
    `Bots: ${withBots ? 'count' : 'do not count'}`,
  ]
}
