import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { NODE, REPO } from './harness.ts'

export interface CliResult {
  code: number
  stdout: string
  stderr: string
}

/** Runs the kanban command as an agent does. */
export function runCli(
  home: string,
  args: string[],
  options: { thread?: string; input?: string; cwd?: string } = {},
): Promise<CliResult> {
  const env: NodeJS.ProcessEnv = { ...process.env, KANBAN_HOME: home }
  delete env.T3CODE_THREAD_ID
  if (options.thread) env.T3CODE_THREAD_ID = options.thread
  return new Promise((resolve, reject) => {
    const child = spawn(NODE[0], [NODE[1], join(REPO, 'src/cli/main.ts'), ...args], { env, cwd: options.cwd ?? home })
    const result = { stdout: '', stderr: '' }
    child.stdout.on('data', (chunk: Buffer) => (result.stdout += chunk.toString()))
    child.stderr.on('data', (chunk: Buffer) => (result.stderr += chunk.toString()))
    child.on('error', reject)
    child.on('close', (code) => resolve({ code: code ?? -1, ...result }))
    child.stdin.end(options.input ?? '')
  })
}
