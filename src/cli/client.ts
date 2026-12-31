import { execFileSync } from 'node:child_process'
import { createReadStream, realpathSync, statSync } from 'node:fs'
import { request, type IncomingMessage } from 'node:http'
import { basename, dirname, join, relative } from 'node:path'
import { tooLargeText } from '../server/input.ts'
import { LIMITS, type ApiError, type ErrorCode, type Media } from '../shared/types.ts'

const EXIT_CODES: Record<ErrorCode, number> = {
  bad_request: 2,
  too_large: 2,
  conflict: 3,
  draft_conflict: 3,
  not_found: 4,
  forbidden: 1,
  internal: 1,
  unavailable: 5,
}

export class CliError extends Error {
  readonly code: ErrorCode
  readonly hint: string | undefined

  constructor(code: ErrorCode, message: string, hint?: string) {
    super(message)
    this.code = code
    this.hint = hint
  }

  get exitCode(): number {
    return EXIT_CODES[this.code]
  }

  toJson(): ApiError {
    const error: ApiError['error'] = { code: this.code, message: this.message }
    if (this.hint) error.hint = this.hint
    return { error }
  }
}

export function usageError(message: string, hint?: string): CliError {
  return new CliError('bad_request', message, hint)
}

/** Talks to the agent socket of the kanban server. */
export class Client {
  readonly #socketPath: string
  readonly #headers: Record<string, string>

  constructor(home: string, options: { project: string | undefined; thread: string | undefined }) {
    this.#socketPath = join(home, 'run', 'agent.sock')
    this.#headers = { 'X-Kanban-Paths': encodeURIComponent(JSON.stringify(currentPaths())) }
    if (options.project) this.#headers['X-Kanban-Project'] = encodeURIComponent(options.project)
    if (options.thread) this.#headers['X-Kanban-Thread'] = options.thread
  }

  get<T>(path: string): Promise<T> {
    return this.#send('GET', path, {})
  }

  async send<T>(
    method: 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    path: string,
    body: object = {},
    maxBytes: number = LIMITS.jsonBytes,
  ): Promise<T> {
    const json = JSON.stringify(body)
    // The server stops reading at the limit, so its answer does not always arrive.
    if (Buffer.byteLength(json) > maxBytes) throw new CliError('too_large', tooLargeText(maxBytes))
    // Node adds no length to the body of a DELETE.
    const headers = { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(json)) }
    return this.#send(method, path, headers, json)
  }

  /** Uploads the files and returns their media ids. The server never reads the files of the caller. */
  async upload(files: string[]): Promise<string[]> {
    const sizes = files.map(sizeOfFile)
    const ids: string[] = []
    for (const [index, file] of files.entries()) {
      const headers = { 'X-File-Name': encodeURIComponent(basename(file)), 'Content-Length': String(sizes[index]) }
      const media = await this.#send<Media>('POST', '/agent/media', headers, createReadStream(file))
      ids.push(media.id)
    }
    return ids
  }

  #send<T>(
    method: string,
    path: string,
    headers: Record<string, string>,
    body?: string | NodeJS.ReadableStream,
  ): Promise<T> {
    return new Promise((resolve, reject) => {
      const call = request(
        { socketPath: this.#socketPath, method, path, headers: { ...this.#headers, ...headers } },
        (response) => readResponse<T>(response).then(resolve, reject),
      )
      call.on('error', (error: NodeJS.ErrnoException) => reject(this.#connectionError(error)))
      if (body === undefined || typeof body === 'string') call.end(body)
      else body.on('error', (error) => call.destroy(error)).pipe(call)
    })
  }

  #connectionError(error: NodeJS.ErrnoException): CliError {
    if (error.code === 'EPERM' || error.code === 'EACCES') {
      return new CliError(
        'unavailable',
        `The sandbox of this agent blocks the kanban socket ${this.#socketPath}.`,
        'Run the command outside the sandbox.',
      )
    }
    if (error.code === 'ENOENT' || error.code === 'ECONNREFUSED') {
      return new CliError(
        'unavailable',
        'The kanban server is not running.',
        'Start it with: launchctl kickstart -k gui/$(id -u)/io.github.t3-kanban',
      )
    }
    return new CliError('internal', `The connection to the kanban server failed: ${error.message}`)
  }
}

async function readResponse<T>(response: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = []
  for await (const chunk of response as AsyncIterable<Buffer>) chunks.push(chunk)
  const text = Buffer.concat(chunks).toString('utf8')
  const body = text === '' ? null : (JSON.parse(text) as unknown)
  if (response.statusCode! < 400) return body as T
  const { error } = body as ApiError
  throw new CliError(error.code, error.message, error.hint)
}

function sizeOfFile(file: string): number {
  const info = statSync(file, { throwIfNoEntry: false })
  if (!info?.isFile()) throw usageError(`${file} is not a file`)
  return info.size
}

/** The current folder, and in a git worktree also the same folder in the main checkout. */
function currentPaths(): string[] {
  const folder = realpathSync(process.cwd())
  try {
    const output = execFileSync(
      'git',
      ['rev-parse', '--path-format=absolute', '--git-common-dir', '--show-toplevel'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    )
    const [commonFolder, worktree] = output.trim().split('\n')
    return [folder, join(dirname(commonFolder!), relative(realpathSync(worktree!), folder))]
  } catch {
    return [folder]
  }
}
