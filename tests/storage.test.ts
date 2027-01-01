import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { readdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { loadConfig } from '../src/server/config.ts'
import { MIGRATIONS, openDatabase } from '../src/server/db.ts'
import { isSimilar, normalizeTag } from '../src/server/tags.ts'
import { Board, DEMO, freePorts, NODE, REPO, temporaryFolder, waitFor } from './harness.ts'

function startServer(home: string, ...args: string[]) {
  return spawnSync(NODE[0], [NODE[1], join(REPO, 'src/server/main.ts'), ...args], {
    env: { ...process.env, KANBAN_HOME: home },
    encoding: 'utf8',
    timeout: 60_000,
  })
}

test('a migration makes a backup first and keeps the newest 5', async (t) => {
  const home = temporaryFolder(t)
  const first = await openDatabase(home)
  first.run("INSERT INTO threads (thread_id, seen_at) VALUES ('kept', 'now')")
  first.close()
  assert.throws(() => readdirSync(join(home, 'backups')))

  const migrations = [...MIGRATIONS]
  const released = MIGRATIONS.length
  for (let version = released + 1; version <= released + 5; version++) {
    migrations.push(`CREATE TABLE extra_${version} (id INTEGER)`)
    ;(await openDatabase(home, migrations)).close()
  }
  const versionOf = (name: string) => Number(/^kanban-v(\d+)-/.exec(name)![1])
  const backups = readdirSync(join(home, 'backups')).sort((a, b) => versionOf(a) - versionOf(b))
  assert.deepEqual(
    backups.map(versionOf),
    [0, 1, 2, 3, 4].map((index) => released + index),
  )
  const backup = new DatabaseSync(join(home, 'backups', backups[0]!), { readOnly: true })
  assert.equal(backup.prepare('PRAGMA user_version').get()!.user_version, released)
  assert.equal(backup.prepare('SELECT thread_id FROM threads').get()!.thread_id, 'kept')
  assert.throws(() => backup.prepare(`SELECT * FROM extra_${released + 1}`))
  backup.close()
  await assert.rejects(openDatabase(home), /too old for it/)
})

test('a database of version 1 gets the indexes and keeps its data', async (t) => {
  const home = temporaryFolder(t)
  const old = await openDatabase(home, MIGRATIONS.slice(0, 1))
  old.run("INSERT INTO projects (id, title, root, prefix, updated_at) VALUES ('demo', 'Demo', '/tmp/demo', 'DEMO', '')")
  old.run(
    `INSERT INTO tickets (id, project_id, number, title, status, position, created_by, created_at, updated_at, status_changed_at)
     VALUES (1, 'demo', 1, 'Kept', 'todo', 0, 'human', '', '', '')`,
  )
  old.run("INSERT INTO docs (ticket_id, created_at) VALUES (1, '')")
  old.run("INSERT INTO commits (id, ticket_id, hash, subject, committed_at, created_at) VALUES (1, 1, 'a', 'Kept', '', '')")
  old.run("INSERT INTO commit_files VALUES (1, 'a.ts')")
  old.close()

  const db = await openDatabase(home)
  assert.equal(db.get<{ user_version: number }>('PRAGMA user_version')!.user_version, MIGRATIONS.length)
  const kept = db.get<{ title: string; docs: number; path: string }>(
    `SELECT title, (SELECT COUNT(*) FROM docs WHERE ticket_id = tickets.id) AS docs, path
     FROM tickets JOIN commits ON ticket_id = tickets.id JOIN commit_files ON commit_id = commits.id`,
  )
  assert.deepEqual({ ...kept }, { title: 'Kept', docs: 1, path: 'a.ts' })
  const indexes = db.all<{ name: string }>("SELECT name FROM sqlite_schema WHERE name IN ('commit_files_commit', 'docs_ticket')")
  assert.equal(indexes.length, 2)
  db.close()
  assert.match(readdirSync(join(home, 'backups')).join(), /^kanban-v1-[^,]+\.db$/)
})

test('a second server on the same folder ends with 1', async (t) => {
  const board = await Board.create(t)
  const second = startServer(board.home)
  assert.equal(second.status, 1)
  assert.equal(second.stderr.trim(), `Another kanban server uses ${board.home}`)
  assert.equal((await board.webRaw('GET', '/api/state')).status, 200)
})

test('a busy port ends the server with the config key', async (t) => {
  const board = await Board.create(t)
  const home = temporaryFolder(t)
  const [free] = await freePorts(1)
  writeFileSync(join(home, 'config.json'), JSON.stringify({
    localPort: free,
    tailnetPort: board.tailnetPort,
    t3DesktopStorage: join(home, 't3-desktop'),
    macPreferences: join(home, 'mac.plist'),
  }))
  const { status, stderr } = startServer(home)
  assert.equal(status, 1)
  assert.equal(
    stderr.trim(),
    `Port ${board.tailnetPort} is already in use. Change "tailnetPort" in config.json.`,
  )
})

test('the data folder and the socket are private', async (t) => {
  const board = await Board.create(t)
  const mode = (path: string) => statSync(join(board.home, path)).mode & 0o777
  assert.equal(mode('.'), 0o700)
  assert.equal(mode('run'), 0o700)
  assert.equal(mode('run/agent.sock'), 0o600)
  const listeners = execFileSync('/usr/sbin/lsof', ['-a', '-p', String(board.pid), '-iTCP', '-sTCP:LISTEN', '-nP'], {
    encoding: 'utf8',
  })
  const addresses = [...listeners.matchAll(/TCP (\S+) \(LISTEN\)/g)].map((match) => match[1])
  assert.deepEqual(addresses.sort(), [`127.0.0.1:${board.port}`, `127.0.0.1:${board.tailnetPort}`].sort())
})

test('the log has no text of tickets and comments', async (t) => {
  const board = await Board.create(t)
  const { key } = await board.createTicket('Secret title', { description: 'Secret description' })
  board.t3.addThread({ id: 'chat', projectId: DEMO, title: 'Secret chat' })
  await board.agent('chat', 'POST', '/agent/orchestrator', { userAsked: true })
  await board.comment(key, 'Secret comment')
  await waitFor('message', () => board.t3.messages('chat').length === 1)
  await board.kill('SIGTERM')
  const log = execFileSync('/bin/cat', [join(board.home, 'logs/server.log')], { encoding: 'utf8' })
  assert.match(log, /message\.sent id=1 kind="board"/)
  assert.match(log, /server\.stopped/)
  assert.doesNotMatch(log, /secret/i)
})

test('wrong values in config.json', (t) => {
  const home = temporaryFolder(t)
  const check = (content: string) => {
    writeFileSync(join(home, 'config.json'), content)
    return startServer(home, '--check-config')
  }
  const wrong: [string, RegExp][] = [
    ['{', /config\.json is not valid JSON/],
    ['[]', /must contain a JSON object/],
    ['{"localPort":"4170"}', /"localPort" must be a whole number/],
    ['{"localPort":4171}', /"tailnetPort" must be different/],
    ['{"publicUrl":"http://my-mac.example.ts.net"}', /"publicUrl" must start with https/],
    ['{"publicUrl":"https://my-mac.example.ts.net/board"}', /"publicUrl" must not contain a path/],
    ['{"publicUrl":"https://a:b@my-mac.example.ts.net"}', /"publicUrl" must not contain credentials/],
    ['{"allowedLogins":"you@example.com"}', /"allowedLogins" must be a list/],
    ['{"allowedLogins":[" "]}', /"allowedLogins" must not contain an empty login/],
    ['{"pushHoldMinutes":-1}', /"pushHoldMinutes" must be a whole number from 0 to 720/],
    ['{"pushHoldMinutes":1.5}', /"pushHoldMinutes" must be a whole number/],
    ['{"pushHoldMinutes":"5"}', /"pushHoldMinutes" must be a whole number/],
    ['{"pushHoldMinutes":721}', /"pushHoldMinutes" must be a whole number/],
    ['{"allowChildOrchestrator":"yes"}', /"allowChildOrchestrator" must be true or false/],
    ['{"dispatcher":true}', /"dispatcher" must be "off" or "offer"/],
    ['{"dispatcher":"on"}', /"dispatcher" must be "off" or "offer"/],
    ['{"dispatcherMaxTokens":79999}', /"dispatcherMaxTokens" must be a whole number from 80000 to 10000000/],
    ['{"dispatcherMaxTokens":10000001}', /"dispatcherMaxTokens" must be a whole number/],
    ['{"timing":{"nope":1}}', /"timing" has an unknown interval "nope"/],
  ]
  for (const [content, message] of wrong) {
    const { status, stderr } = check(content)
    assert.equal(status, 1, content)
    assert.match(stderr, message)
  }
  const unknown = check('{"colour":"red"}')
  assert.equal(unknown.status, 0)
  assert.match(unknown.stderr, /Unknown key "colour"/)
  writeFileSync(join(home, 'config.json'), '{"publicUrl":"https://My-Mac.example.ts.net:443/"}')
  assert.equal(loadConfig(home).config.publicUrl, 'https://my-mac.example.ts.net')
  assert.equal(loadConfig(temporaryFolder(t)).config.localPort, 4170)
  assert.equal(loadConfig(home).config.pushHoldMinutes, 5)
  for (const pushHoldMinutes of [0, 720]) {
    writeFileSync(join(home, 'config.json'), JSON.stringify({ pushHoldMinutes }))
    assert.equal(loadConfig(home).config.pushHoldMinutes, pushHoldMinutes)
  }
})

test('tags are normalized, and similar names are found', () => {
  assert.equal(normalizeTag('  #Mobile  App '), 'mobile-app')
  assert.throws(() => normalizeTag('#'))
  assert.throws(() => normalizeTag('a\nb'))
  assert.ok(isSimilar('auth', 'auht'))
  assert.ok(isSimilar('auth', 'authentication'))
  assert.ok(!isSimilar('ui-kit', 'backend'))
  assert.ok(!isSimilar('ab', 'abcdef'))
})

test('tickets keep their place, also after many moves between the same neighbors', async (t) => {
  const board = await Board.create(t)
  const keys: string[] = []
  for (const title of ['a', 'b', 'c', 'd']) keys.push((await board.createTicket(title)).key)
  const order = async () => {
    const tickets = (await board.state()).tickets.filter(({ status }) => status === 'todo')
    return tickets.sort((a, b) => a.position - b.position).map(({ title }) => title).join('')
  }
  assert.equal(await order(), 'abcd')
  const [a, b, c, d] = keys as [string, string, string, string]
  await board.move(d, 'todo', { before: a })
  assert.equal(await order(), 'dabc')
  await board.move(d, 'todo', { before: null })
  assert.equal(await order(), 'abcd')
  for (let round = 0; round < 40; round++) {
    await board.move(c, 'todo', { before: b })
    await board.move(d, 'todo', { before: c })
    await board.move(c, 'todo', { before: d })
    await board.move(b, 'todo', { before: c })
    await board.move(b, 'todo', { before: null })
    assert.equal(await order(), 'acdb')
  }
  await board.move(b, 'review')
  assert.equal((await board.webRaw('POST', `/api/tickets/${c}/move`, { status: 'todo', before: b })).status, 409)
})
