import type { ServerResponse } from 'node:http'
import type { ChangeEvent } from '../shared/types.ts'

const KEEP_ALIVE_MS = 20_000

/** Live channel of the open boards. */
export class Events {
  readonly #clients = new Set<ServerResponse>()

  constructor() {
    setInterval(() => this.#write(': keep-alive\n\n'), KEEP_ALIVE_MS).unref()
  }

  subscribe(response: ServerResponse): void {
    response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' })
    response.write(': connected\n\n')
    this.#clients.add(response)
    response.on('close', () => this.#clients.delete(response))
  }

  send(event: ChangeEvent): void {
    this.#write(`event: change\ndata: ${JSON.stringify(event)}\n\n`)
  }

  close(): void {
    for (const client of this.#clients) client.end()
  }

  #write(message: string): void {
    for (const client of this.#clients) client.write(message)
  }
}
