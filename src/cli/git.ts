import { spawn, type ChildProcess } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { isAbsolute, relative, resolve } from 'node:path'
import { LIMITS, type NewCommit } from '../shared/types.ts'
import { CliError, usageError } from './client.ts'

/** Reads commits and paths from the git repo of the current folder. It never writes to the repo. */

const MAX_REQUEST_BYTES = 2 * 1024 * 1024

/** The hash is the only text that goes back into a git call. */
const FULL_HASH = /^([0-9a-f]{40}|[0-9a-f]{64})$/

function start(args: string[], stdin: 'ignore' | 'pipe' = 'ignore'): ChildProcess {
  return spawn('git', args, { stdio: [stdin, 'pipe', 'pipe'], env: { ...process.env, LC_ALL: 'C' } })
}

function exitCode(child: ChildProcess): Promise<number> {
  return new Promise((resolve, reject) => {
    child.on('error', (error: NodeJS.ErrnoException) =>
      reject(error.code === 'ENOENT' ? new CliError('internal', 'git is not installed, or it is not on the PATH.') : error),
    )
    child.on('close', (code) => resolve(code ?? -1))
  })
}

async function run(args: string[]): Promise<{ code: number; output: string; error: string }> {
  const child = start(args)
  const output: Buffer[] = []
  const error: Buffer[] = []
  child.stdout!.on('data', (chunk: Buffer) => output.push(chunk))
  child.stderr!.on('data', (chunk: Buffer) => error.push(chunk))
  const code = await exitCode(child)
  return { code, output: Buffer.concat(output).toString('utf8'), error: Buffer.concat(error).toString('utf8') }
}

async function git(...args: string[]): Promise<string> {
  const { code, output, error } = await run(args)
  if (code === 0) return output
  if (error.includes('not a git repository')) {
    throw usageError('This folder is not in a git repository.', 'Run the command in the folder of the repository.')
  }
  throw new CliError('internal', `git ${args[0]} failed: ${error.trim() || `exit code ${code}`}`)
}

/** Null if git does not know the commit, or if there is no repo. */
export async function resolveCommit(revision: string): Promise<string | null> {
  const { code, output } = await run(['rev-parse', '--verify', '--quiet', '--end-of-options', `${revision}^{commit}`])
  const hash = output.trim()
  return code === 0 && FULL_HASH.test(hash) ? hash : null
}

/** The hashes of revisions and ranges, without duplicates and with the oldest commit of a range first. */
export async function hashesOf(revisions: string[]): Promise<string[]> {
  revisions.forEach(checkNoOption)
  await git('rev-parse', '--git-dir')
  const hashes = new Set<string>()
  for (const revision of revisions) {
    const found = revision.includes('..') ? await hashesOfRange(revision) : [await resolveCommit(revision)]
    for (const hash of found) {
      if (hash === null) throw usageError(`"${revision}" is not a commit in this repository`)
      hashes.add(hash)
    }
  }
  return [...hashes]
}

/** The oldest commits of a shallow clone. Git shows such a commit as if it had added all files of the repo. */
export async function borderCommits(): Promise<Set<string>> {
  if ((await git('rev-parse', '--is-shallow-repository')).trim() !== 'true') return new Set()
  const file = (await git('rev-parse', '--git-path', 'shallow')).replace(/\n$/, '')
  return new Set((await readFile(file, 'utf8')).split('\n').filter((line) => line !== ''))
}

/** Without merge commits, because they would list all files of the other branch. */
async function hashesOfRange(range: string): Promise<(string | null)[]> {
  // An empty end means HEAD. With a tree as an end, git would list the whole history.
  const ends = range.split(range.includes('...') ? '...' : '..').filter((end) => end !== '')
  for (const end of ends) if ((await resolveCommit(end)) === null) return [null]
  const { code, output } = await run(['rev-list', '--no-merges', '--end-of-options', range, '--'])
  if (code !== 0) return [null]
  const hashes = output.split('\n').filter((line) => FULL_HASH.test(line))
  if (hashes.length === 0) throw usageError(`The range "${range}" has no commits`)
  return hashes.reverse()
}

/** Git and the command would read it as an option. */
export function checkNoOption(argument: string): void {
  if (argument === '' || argument.startsWith('-')) {
    throw usageError(`"${argument}" is not a path, a commit or a range`)
  }
}

/** The commit, and its files whose names the board cannot store. */
export async function readCommit(hash: string): Promise<{ commit: NewCommit; skipped: string[] }> {
  const [info, names, patchId] = await Promise.all([
    git('show', '-s', '--no-show-signature', '--format=%H%x00%s%x00%cI', hash, '--'),
    // For a merge only the files that it brought into its branch. With -m, diff-tree lists those of both sides.
    git('diff-tree', '--no-commit-id', '--name-only', '-r', '-z', '--root', '--diff-merges=first-parent', hash, '--'),
    patchIdOf(hash),
  ])
  const [, subject, committedAt] = info.trimEnd().split('\0') as [string, string, string]
  const paths = names.split('\0').filter((path) => path !== '')
  const isStorable = (path: string) => !/[\r\n]/.test(path) && path.length <= LIMITS.commitPath
  return {
    commit: { hash, patchId, subject, committedAt, files: paths.filter(isStorable) },
    skipped: paths.filter((path) => !isStorable(path)),
  }
}

/** The same for the same change with another parent. Null for a merge or an empty commit. */
async function patchIdOf(hash: string): Promise<string | null> {
  const diff = start(['diff-tree', '-p', '--root', hash, '--'])
  const patch = start(['patch-id', '--stable'], 'pipe')
  diff.stderr!.resume()
  patch.stderr!.resume()
  // It can end before it read everything. Its exit code then says so.
  patch.stdin!.on('error', () => diff.stdout!.resume())
  diff.stdout!.pipe(patch.stdin!)
  let output = ''
  patch.stdout!.on('data', (chunk: Buffer) => (output += chunk.toString()))
  const codes = await Promise.all([exitCode(diff), exitCode(patch)])
  const id = output.split(' ')[0]!
  return codes.every((code) => code === 0) && FULL_HASH.test(id) ? id : null
}

/** As many requests as the limits of the server make necessary. */
export function batchesOf(commits: NewCommit[]): NewCommit[][] {
  const batches: NewCommit[][] = []
  let files = 0
  let bytes = 0
  for (const commit of commits) {
    const size = Buffer.byteLength(JSON.stringify(commit))
    if (commit.files.length > LIMITS.filesPerRequest || size > MAX_REQUEST_BYTES) {
      throw new CliError('internal', `The commit ${commit.hash} has too many files for the board`)
    }
    files += commit.files.length
    bytes += size
    const batch = batches.at(-1)
    if (batch && batch.length < LIMITS.commitsPerRequest && files <= LIMITS.filesPerRequest && bytes <= MAX_REQUEST_BYTES) {
      batch.push(commit)
    } else {
      batches.push([commit])
      files = commit.files.length
      bytes = size
    }
  }
  return batches
}

/** The path from the top folder of the repo, also for a file that does not exist. */
export async function pathInRepo(path: string): Promise<string> {
  const top = (await git('rev-parse', '--show-toplevel')).replace(/\n$/, '')
  const inRepo = relative(top, resolve(realpathSync(process.cwd()), path))
  if (inRepo === '..' || inRepo.startsWith('../') || isAbsolute(inRepo)) {
    throw usageError(`${path} is outside of the repository ${top}`)
  }
  return inRepo
}
