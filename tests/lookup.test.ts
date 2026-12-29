import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { batchesOf } from '../src/cli/git.ts'
import type { App } from '../src/server/app.ts'
import { openDatabase } from '../src/server/db.ts'
import { lookUp } from '../src/server/lookup.ts'
import type { AddCommitsResult, LookupResult, NewCommit } from '../src/shared/types.ts'
import { runCli } from './cli-runner.ts'
import { GitRepo } from './git-repo.ts'
import { Board, errorOf, GARDEN, temporaryFolder } from './harness.ts'

async function boardWithRepo(t: TestContext) {
  const board = await Board.create(t)
  const repo = new GitRepo(join(board.home, 'work/demo'))
  repo.commit('First', 'README.md')
  await board.createTicket('Cart', { status: 'backlog' })
  await board.createTicket('Mail', { status: 'backlog' })
  const run = (args: string[], cwd = repo.folder) => runCli(board.home, args, { cwd })
  const json = async <T>(args: string[], cwd?: string) => {
    const { code, stdout, stderr } = await run([...args, '--json'], cwd)
    assert.equal(code, 0, `${args.join(' ')}: ${stderr}`)
    return JSON.parse(stdout) as T
  }
  /** How the lookup found something, and the subjects of the commits of each ticket. */
  const lookUp = async (argument: string, options: string[] = [], cwd?: string) => {
    const { match, tickets } = await json<LookupResult>(['lookup', argument, ...options], cwd)
    return [match, ...tickets.map(({ key, commits }) => `${key}: ${commits.map(({ subject }) => subject).join(', ')}`)]
  }
  const add = (...args: string[]) => json<AddCommitsResult>(['commit', 'add', ...args])
  return { board, repo, run, lookUp, add }
}

test('commit add records HEAD, revisions and ranges, and the lookup finds them by path and commit', async (t) => {
  const { board, repo, run, lookUp, add } = await boardWithRepo(t)
  const cart = repo.commit('Fix cart', 'src/cart/summary.ts', 'src/cart/price.ts')
  assert.deepEqual(await add('DEMO-1'), { added: 1, replaced: 0, known: 0 })
  const start = cart
  repo.commit('Mail colors', 'src/mail.ts')
  repo.commit('Mail footer', 'src/mail.ts', 'src/cart.ts')
  assert.deepEqual(await add('DEMO-2', `${start}..HEAD`, 'HEAD~1'), { added: 2, replaced: 0, known: 0 })
  repo.write(`${start}..HEAD`, 'a file with the name of the range')
  assert.deepEqual(await add('DEMO-2', `${start}..HEAD`), { added: 0, replaced: 0, known: 2 })
  const commits = (await board.ticket('DEMO-2')).commits
  assert.deepEqual(commits.map(({ subject, fileCount }) => [subject, fileCount]).sort(), [['Mail colors', 1], ['Mail footer', 2]])

  assert.deepEqual(await lookUp('src/cart/price.ts'), ['path', 'DEMO-1: Fix cart'])
  assert.deepEqual(await lookUp('src/cart'), ['path', 'DEMO-1: Fix cart'])
  assert.deepEqual(await lookUp('src/cart/'), ['path', 'DEMO-1: Fix cart'])
  assert.deepEqual(await lookUp('src/mail.ts'), ['path', 'DEMO-2: Mail footer, Mail colors'])
  assert.equal((await lookUp('.')).length, 3)
  assert.deepEqual(await lookUp('README.md'), ['path'])
  assert.deepEqual(await lookUp(cart), ['commit', 'DEMO-1: Fix cart'])
  assert.deepEqual(await lookUp(cart.slice(0, 7)), ['commit', 'DEMO-1: Fix cart'])
  assert.deepEqual(await lookUp(cart.slice(0, 9).toUpperCase(), ['--project', 'DEMO'], board.home), ['commit', 'DEMO-1: Fix cart'])

  // From a subfolder, from a worktree, and with an absolute path.
  assert.deepEqual(await lookUp('price.ts', [], join(repo.folder, 'src/cart')), ['path', 'DEMO-1: Fix cart'])
  assert.deepEqual(await lookUp('../mail.ts', [], join(repo.folder, 'src/cart')), ['path', 'DEMO-2: Mail footer, Mail colors'])
  assert.deepEqual(await lookUp(join(repo.folder, 'src/cart/price.ts')), ['path', 'DEMO-1: Fix cart'])
  const worktree = join(board.home, 'other/worktree')
  repo.git('worktree', 'add', '-q', worktree, '-b', 'feat/cart', cart)
  assert.deepEqual(await lookUp('cart/price.ts', [], join(worktree, 'src')), ['path', 'DEMO-1: Fix cart'])
  // The name of a branch, and a file with the same name as a branch.
  assert.deepEqual(await lookUp('feat/cart'), ['commit', 'DEMO-1: Fix cart'])
  repo.commit('Same name', 'feat/cart')
  assert.deepEqual(await lookUp('feat/cart'), ['path'])
  assert.deepEqual(await lookUp('feat/cart', ['--commit']), ['commit', 'DEMO-1: Fix cart'])
  assert.deepEqual(await lookUp('main', ['--path']), ['path'])

  const outside = await run(['lookup', '../other.ts'])
  assert.equal(outside.code, 2)
  assert.match(outside.stderr, /^Error: \.\.\/other\.ts is outside of the repository/)
  const noRepo = await run(['lookup', 'x', '--project', 'DEMO'], board.home)
  assert.deepEqual([noRepo.code, /not in a git repository/.test(noRepo.stderr)], [2, true])
})

test('a rebase is found by the patch, a squash by the files, and the path works after both', async (t) => {
  const { repo, run, lookUp, add } = await boardWithRepo(t)
  repo.git('switch', '-q', '-c', 'feature')
  repo.commit('Fix cart', 'cart.ts')
  repo.commit('Fix price', 'price.ts')
  await add('DEMO-1', 'main..feature')
  repo.git('switch', '-q', 'main')
  repo.commit('Other work', 'other.ts')
  await add('DEMO-2')
  repo.git('switch', '-q', 'feature')
  repo.git('rebase', '-q', 'main')
  assert.deepEqual(await lookUp('HEAD'), ['patch', 'DEMO-1: Fix price'])
  assert.deepEqual(await lookUp('cart.ts'), ['path', 'DEMO-1: Fix cart'])

  repo.git('switch', '-q', 'main')
  repo.git('merge', '-q', '--squash', 'feature')
  repo.write('other.ts', 'changed too')
  const squash = repo.commit('All of it')
  assert.deepEqual(await lookUp(squash), ['path', 'DEMO-1: Fix price, Fix cart', 'DEMO-2: Other work'])
  assert.deepEqual(await lookUp('cart.ts'), ['path', 'DEMO-1: Fix cart'])
  const text = (await run(['lookup', squash])).stdout
  assert.match(text, /^Commit [0-9a-f]{7}\nNo ticket has this commit\. .* a hint and not a proof\.\n\nDEMO-1 {2}backlog {2}Cart\nCommits:\n {2}[0-9a-f]{7} {2}Fix price\n/)
  assert.match((await run(['lookup', 'feature'])).stdout, /No ticket has this hash\. .* same change/)
  assert.equal((await run(['lookup', 'nothing.ts'])).stdout, 'Path nothing.ts\nNo ticket found.\n')

  // The same change after the rebase takes the place of the earlier commit.
  assert.deepEqual(await add('DEMO-1', 'feature'), { added: 0, replaced: 1, known: 0 })
  assert.deepEqual(await lookUp('feature'), ['commit', 'DEMO-1: Fix price'])
  assert.deepEqual(await lookUp('price.ts'), ['path', 'DEMO-1: Fix price'])
})

test('a range with an update merge does not record the files of main, a single merge does', async (t) => {
  const { board, repo, lookUp, add } = await boardWithRepo(t)
  repo.git('switch', '-q', '-c', 'feature')
  repo.commit('Mine', 'mine.ts')
  repo.git('switch', '-q', 'main')
  repo.commit('Of another', 'theirs.ts')
  repo.git('switch', '-q', 'feature')
  repo.git('merge', '-q', '-m', 'Update', 'main')
  const base = repo.git('rev-parse', 'main~1')
  await add('DEMO-1', 'main..feature')
  assert.deepEqual(await lookUp('theirs.ts'), ['path'])
  assert.deepEqual((await board.ticket('DEMO-1')).commits.map(({ subject }) => subject), ['Mine'])
  await add('DEMO-2', 'feature', base)
  assert.deepEqual(await lookUp('theirs.ts'), ['path', 'DEMO-2: Update'])
  assert.deepEqual(await lookUp('mine.ts'), ['path', 'DEMO-1: Mine'])
})

test('deleted files and unusual file names', async (t) => {
  const { board, repo, run, lookUp } = await boardWithRepo(t)
  repo.write('LICENSE', 'x')
  repo.commit('Names', 'mit Leerzeichen/größe.ts', 'a\nb.ts')
  const added = await run(['commit', 'add', 'DEMO-1'])
  assert.equal(added.stdout, '1 new, 0 replaced, 0 known\n')
  assert.match(added.stderr, /^Warning: [0-9a-f]{7} without the file "a\\nb\.ts", because the board cannot store its name\n$/)
  assert.deepEqual((await board.ticket('DEMO-1')).commits.map(({ fileCount }) => fileCount), [2])
  assert.deepEqual(await lookUp('mit Leerzeichen/größe.ts'), ['path', 'DEMO-1: Names'])
  assert.deepEqual(await lookUp('mit Leerzeichen/größe.ts'.normalize('NFD')), ['path', 'DEMO-1: Names'])
  rmSync(join(repo.folder, 'LICENSE'))
  repo.commit('Remove the license')
  assert.deepEqual(await lookUp('LICENSE'), ['path', 'DEMO-1: Names'])
})

test('an argument is never an option of git, and only commits count', async (t) => {
  const { board, repo, run } = await boardWithRepo(t)
  const cases: [string[], RegExp][] = [
    [['commit', 'add', 'DEMO-1', '--output=x'], /Unknown option '--output'/],
    [['commit', 'add', 'DEMO-1', '--', '--output=x'], /"--output=x" is not a path, a commit or a range/],
    [['commit', 'add', 'DEMO-1', '--', '--output=x..HEAD'], /is not a path, a commit or a range/],
    [['lookup', '--output=x'], /Unknown option '--output'/],
    [['lookup', '--', '--output=x'], /"--output=x" is not a path, a commit or a range/],
    [['commit', 'add', 'DEMO-1', 'HEAD^{tree}'], /"HEAD\^\{tree\}" is not a commit/],
    [['commit', 'add', 'DEMO-1', '^HEAD'], /"\^HEAD" is not a commit/],
    [['commit', 'add', 'DEMO-1', 'nothing'], /"nothing" is not a commit/],
    [['commit', 'add', 'DEMO-1', 'nothing..HEAD'], /"nothing\.\.HEAD" is not a commit/],
    [['commit', 'add', 'DEMO-1', 'HEAD..HEAD'], /has no commits/],
    [['commit', 'add', 'DEMO-1', 'HEAD^{tree}..HEAD'], /"HEAD\^\{tree\}\.\.HEAD" is not a commit/],
    [['commit', 'add', 'DEMO-1', 'HEAD...HEAD^{tree}'], /is not a commit/],
    [['commit', 'add', 'DEMO-1', 'HEAD..--output=x'], /is not a commit/],
    [['lookup', 'HEAD^{tree}', '--commit'], /is not a commit/],
    [['lookup', 'x', '--commit', '--path'], /only one of/],
  ]
  for (const [args, message] of cases) {
    const result = await run(args)
    assert.equal(result.code, 2, `${args.join(' ')}: ${result.stderr}`)
    assert.match(result.stderr, message)
  }
  assert.ok(!existsSync(join(repo.folder, 'x')))
  assert.equal(repo.git('status', '--porcelain'), '')
  assert.deepEqual((await board.ticket('DEMO-1')).commits, [])
  assert.equal((await run(['commit', 'add', 'DEMO-9'])).code, 4)
  const outside = await runCli(board.home, ['commit', 'add', 'DEMO-1'], { cwd: temporaryFolder(t) })
  assert.equal(outside.code, 2)
  assert.match(outside.stderr, /not in a git repository/)
})

test('ranges with an empty end and with three dots', async (t) => {
  const { board, repo, add } = await boardWithRepo(t)
  repo.git('switch', '-q', '-c', 'feature')
  repo.commit('Mine', 'mine.ts')
  repo.git('switch', '-q', 'main')
  repo.commit('Theirs', 'theirs.ts')
  repo.git('switch', '-q', 'feature')
  const subjects = async (key: string) => (await board.ticket(key)).commits.map(({ subject }) => subject).sort()
  await add('DEMO-1', 'main..')
  assert.deepEqual(await subjects('DEMO-1'), ['Mine'])
  await add('DEMO-2', 'main...feature')
  assert.deepEqual(await subjects('DEMO-2'), ['Mine', 'Theirs'])
})

test('the oldest commit of a shallow clone is refused, and the lookup uses only its hash', async (t) => {
  const { board, repo, add } = await boardWithRepo(t)
  const old = repo.commit('Old', 'old.ts')
  const cut = repo.commit('Cut', 'cut.ts')
  repo.commit('Newest', 'newest.ts')
  const clone = join(board.home, 'clone')
  execFileSync('git', ['clone', '-q', '--depth=2', `file://${repo.folder}`, clone], { stdio: 'pipe' })
  const run = (...args: string[]) => runCli(board.home, [...args, '--project', 'DEMO'], { cwd: clone })
  const refused = await run('commit', 'add', 'DEMO-1', 'HEAD', 'HEAD~1')
  assert.equal(refused.code, 1)
  assert.match(refused.stderr, new RegExp(`^Error: The commit ${cut} is the oldest one in this shallow clone.*\nRun "git fetch --deepen=1"`))
  assert.deepEqual((await board.ticket('DEMO-1')).commits, [])
  assert.equal((await run('commit', 'add', 'DEMO-1', 'HEAD')).stdout, '1 new, 0 replaced, 0 known\n')

  // Its files would lead to this ticket.
  await add('DEMO-2', old)
  assert.match((await run('lookup', 'HEAD~1')).stdout, /^Commit [0-9a-f]{7}\nNo ticket found\.\n$/)
  await add('DEMO-2', cut)
  assert.match((await run('lookup', 'HEAD~1')).stdout, /\n\nDEMO-2 {2}backlog/)
  execFileSync('git', ['-C', clone, 'fetch', '-q', '--deepen=1'], { stdio: 'pipe' })
  assert.equal((await run('commit', 'add', 'DEMO-1', 'HEAD~1')).stdout, '1 new, 0 replaced, 0 known\n')
  assert.deepEqual((await board.ticket('DEMO-1')).commits.map(({ fileCount }) => fileCount), [1, 1])
})

test('a file with the name of a commit does not disturb git', async (t) => {
  const { board, repo, lookUp: find, add } = await boardWithRepo(t)
  const hash = repo.commit('Named', 'named.ts')
  repo.write(hash, 'x')
  await add('DEMO-1', hash)
  assert.deepEqual((await board.ticket('DEMO-1')).commits.map(({ fileCount }) => fileCount), [1])
  assert.deepEqual(await find(hash, ['--commit']), ['commit', 'DEMO-1: Named'])
})

test('the same files in another project do not count', async (t) => {
  const { board, repo, lookUp: find, add } = await boardWithRepo(t)
  await board.createTicket('Beds', { status: 'backlog', projectId: GARDEN })
  repo.commit('One', 'a.ts')
  await add('DEMO-1')
  repo.commit('Two', 'a.ts', 'b.ts')
  await add('DEMO-2')
  await add('GP-1')
  repo.commit('Three', 'a.ts', 'b.ts')
  assert.deepEqual(await find('HEAD'), ['path', 'DEMO-2: Two', 'DEMO-1: One'])
})

test('a lookup of a folder is fast with many commits', async (t) => {
  const db = await openDatabase(temporaryFolder(t))
  db.tx(() => {
    db.run("INSERT INTO projects (id, title, root, prefix, updated_at) VALUES ('demo', 'Demo', '/tmp/demo', 'DEMO', '')")
    for (let id = 1; id <= 3000; id++) {
      db.run(
        `INSERT INTO tickets (id, project_id, number, title, status, position, created_by, created_at, updated_at, status_changed_at)
         VALUES (?, 'demo', ?, 'x', 'done', 0, 'agent', '', '', '')`,
        id,
        id,
      )
    }
    for (let id = 1; id <= 9000; id++) {
      db.run(
        "INSERT INTO commits (id, ticket_id, hash, subject, committed_at, created_at) VALUES (?, ?, ?, 'x', ?, '')",
        id,
        (id % 3000) + 1,
        String(id),
        String(id).padStart(5, '0'),
      )
      for (let file = 0; file < 15; file++) db.run('INSERT INTO commit_files VALUES (?, ?)', id, `src/${id % 500}/${file}.ts`)
    }
  })
  const app = { db } as unknown as App
  const start = performance.now()
  const { tickets } = lookUp(app, { type: 'agent', threadId: null }, 'demo', { path: 'src' })
  const time = performance.now() - start
  assert.equal(tickets.length, 50)
  assert.deepEqual(tickets[0]!.commits.map(({ fileCount }) => fileCount), [15, 15, 15])
  assert.ok(time < 2000, `${time} ms`)
})

const commitOf = (index: number, files: string[] = []): NewCommit => ({
  hash: index.toString(16).padStart(40, '0'),
  patchId: null,
  subject: 'x',
  committedAt: '2030-01-01T00:00:00+02:00',
  files,
})
const names = (count: number, length = 5) => Array.from({ length: count }, (_, index) => String(index).padStart(length, 'f'))

test('many commits go out in several requests, and one that is too large stops before the first', () => {
  const sizes = (commits: NewCommit[]) => batchesOf(commits).map((batch) => batch.length)
  assert.deepEqual(sizes(Array.from({ length: 401 }, (_, index) => commitOf(index))), [200, 200, 1])
  assert.deepEqual(sizes([commitOf(1, names(3000)), commitOf(2, names(2000)), commitOf(3, names(1))]), [2, 1])
  assert.deepEqual(sizes([commitOf(1, names(1500, 900)), commitOf(2, names(1500, 900))]), [1, 1])
  assert.throws(() => batchesOf([commitOf(1), commitOf(2, names(5001))]), /The commit 0{39}2 has too many files/)
  assert.throws(() => batchesOf([commitOf(3, names(3000, 900))]), /The commit 0{39}3 has too many files/)
})

test('the server checks commits and lookups', async (t) => {
  const board = await Board.create(t)
  await board.createTicket('Cart', { status: 'backlog' })
  const add = (commits: unknown) => board.agentRaw('agent-1', 'POST', '/agent/tickets/DEMO-1/commits', { commits })
  const lookUp = (body: object) => board.agentRaw('agent-1', 'POST', '/agent/lookup', body)
  const good = commitOf(1, ['a.ts'])
  const refused: unknown[] = [
    undefined,
    [],
    [{ ...good, hash: 'abc' }],
    [{ ...good, hash: '-'.repeat(40) }],
    [{ ...good, patchId: 'x' }],
    [{ ...good, committedAt: 'yesterday' }],
    [{ ...good, files: ['a\nb'] }],
    [{ ...good, files: ['a\0b'] }],
    [{ ...good, files: [''] }],
    [{ ...good, files: ['x'.repeat(1001)] }],
    [{ ...good, files: names(5001) }],
    Array.from({ length: 201 }, (_, index) => commitOf(index)),
  ]
  for (const [index, commits] of refused.entries()) assert.equal((await add(commits)).status, 400, String(index))
  const targets = [{}, { path: 'a', hash: 'a'.repeat(40) }, { hash: 'abc' }, { path: 'a\nb' }, { hash: 'a'.repeat(40), files: names(2001) }]
  for (const target of targets) assert.equal((await lookUp(target)).status, 400, JSON.stringify(target).slice(0, 80))
  assert.match(errorOf(await add([])).message, /"commits" must be a list/)

  // Three-byte characters make this larger than 1 MB.
  const large = { ...good, subject: '€'.repeat(400_000), files: ['100%_a.ts', 'src/a.ts', 'src0', 'src-b/a.ts'] }
  assert.equal((await add([large])).status, 200)
  const [commit] = (await board.ticket('DEMO-1')).commits
  assert.deepEqual([commit!.subject.length, commit!.committedAt, commit!.fileCount], [500, '2029-12-31T22:00:00.000Z', 4])
  const found = async (path: string) => (JSON.parse((await lookUp({ path })).body.toString()) as LookupResult).tickets.length
  assert.deepEqual(await Promise.all(['src', 'src/a.ts', 'sr', '100__a.ts', '100%_a.ts', ''].map(found)), [1, 1, 0, 0, 1, 1])
})
