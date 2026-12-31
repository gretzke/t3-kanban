import type { ErrorCode } from '../shared/types.ts'

export class AppError extends Error {
  readonly code: ErrorCode
  readonly hint: string | undefined

  constructor(code: ErrorCode, message: string, hint?: string) {
    super(message)
    this.code = code
    this.hint = hint
  }
}

export const badRequest = (message: string, hint?: string) => new AppError('bad_request', message, hint)
export const notFound = (message: string, hint?: string) => new AppError('not_found', message, hint)
export const conflict = (message: string, hint?: string) => new AppError('conflict', message, hint)

/** For somebody who asked the board for something that needs the state of a thread. */
export const UNREADABLE_THREADS = 'The board cannot read the threads of T3 Code'

/** A reason to stop the server before it starts. It is printed without a stack. */
export class StartupError extends Error {}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
