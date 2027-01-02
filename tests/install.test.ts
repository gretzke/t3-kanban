import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { createFakeT3, DEMO, freePorts, REPO, temporaryFolder, waitFor } from './harness.ts'
import { FakeShop } from './fake-shop.ts'

const TAILSCALE_STATUS = {
  Self: { DNSName: 'my-mac.example.ts.net.', UserID: 1 },
  User: { 1: { LoginName: 'you@example.com' } },
}

/** A service that is loaded and never stops. */
const STUCK_LAUNCHCTL = '#!/bin/sh\nexit 0\n'

/** No service is loaded, and none starts. */
const FAILING_LAUNCHCTL = '#!/bin/sh\nexit 1\n'

/** No service is loaded. The new one changes the database and does not start. */
const MIGRATING_LAUNCHCTL = `#!/bin/sh
[ "$1" != bootstrap ] || /usr/bin/sqlite3 "$KANBAN_HOME/kanban.db" 'PRAGMA user_version=2'
exit 1
`

/** No service is loaded. The new one does not start, and then it does not stop. */
const STUCK_START_LAUNCHCTL = `#!/bin/sh
loaded="$KANBAN_HOME/run/loaded"
case "$1" in
  print) [ -f "$loaded" ] ;;
  bootstrap) touch "$loaded"; exit 1 ;;
esac
`

/** Ends the script with SIGKILL between two replacements of an update. */
const KILLING_MV = '#!/bin/sh\ncase "$1" in */runtime.new) kill -9 $PPID; exit 1 ;; esac\nexec /bin/mv "$@"\n'

/** Runs the installed server without launchd. The process id stands for the loaded service. */
const FAKE_LAUNCHCTL = `#!/bin/sh
pid_file="$KANBAN_HOME/run/fake-launchctl.pid"
case "$1" in
  print) [ -f "$pid_file" ] ;;
  bootout)
    pid="$(cat "$pid_file")"
    kill "$pid"
    while kill -0 "$pid" 2>/dev/null; do sleep 0.1; done
    rm "$pid_file"
    exit "\${FAKE_BOOTOUT_EXIT:-0}"
    ;;
  bootstrap)
    "$KANBAN_HOME/runtime/node" "$KANBAN_HOME/app/dist/server.mjs" >>"$KANBAN_HOME/logs/launchd.log" 2>&1 </dev/null &
    echo $! >"$pid_file"
    ;;
esac
`

function setUp(t: TestContext, extra: NodeJS.ProcessEnv = { KANBAN_SKIP_LAUNCHCTL: '1' }) {
  const folder = temporaryFolder(t)
  const repo = join(folder, 'repo')
  const files = execFileSync('git', ['-C', REPO, 'ls-files', '-co', '--exclude-standard'], { encoding: 'utf8' })
  for (const file of files.trim().split('\n')) {
    if (existsSync(join(REPO, file))) cpSync(join(REPO, file), join(repo, file))
  }
  const tools = join(folder, 'tools')
  mkdirSync(tools)
  writeFileSync(join(tools, 'tailscale'), `#!/bin/sh\ncat <<'JSON'\n${JSON.stringify(TAILSCALE_STATUS)}\nJSON\n`)
  writeFileSync(join(tools, 'launchctl'), FAKE_LAUNCHCTL)
  for (const tool of ['tailscale', 'launchctl']) chmodSync(join(tools, tool), 0o755)

  const home = join(folder, "it's home")
  const bin = join(folder, 'bin')
  const agents = join(folder, 'agents')
  const env = {
    ...process.env,
    PATH: `${tools}:${process.env.PATH}`,
    KANBAN_HOME: home,
    KANBAN_BIN_DIR: bin,
    KANBAN_LAUNCH_AGENTS_DIR: agents,
    KANBAN_STOP_WAIT: '1',
    ...extra,
  }
  const run = (script: string, ...args: string[]) =>
    spawnSync('/bin/bash', [join(repo, script), ...args], { env, encoding: 'utf8' })
  return { folder, repo, tools, home, bin, agents, run }
}

function installOldVersion(home: string): void {
  for (const folder of ['app', 'runtime']) {
    mkdirSync(join(home, folder), { recursive: true })
    writeFileSync(join(home, folder, 'installed'), 'old version')
  }
  writeFileSync(join(home, 'config.json'), OLD_CONFIG)
}

function checkOldVersion(home: string): void {
  for (const folder of ['app', 'runtime']) {
    assert.equal(readFileSync(join(home, folder, 'installed'), 'utf8'), 'old version')
  }
  assert.equal(readFileSync(join(home, 'config.json'), 'utf8'), OLD_CONFIG)
  assert.ok(!hasLeftovers(home))
}

const OLD_CONFIG = '{"localPort":4175}'
const MARKER = 'update-running'
const hasLeftovers = (home: string) => readdirSync(home).some((name) => name === MARKER || name.endsWith('.old'))
/** The server of a test never reads the storage of the user. */
const storageIn = (folder: string) => ({
  t3DesktopStorage: join(folder, 't3-desktop'),
  macPreferences: join(folder, 'mac.plist'),
})
const readConfig = (home: string) => JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'))

test('install twice, use the installed command, uninstall', async (t) => {
  const { folder, home, bin, agents, run } = setUp(t)
  const first = run('install.sh')
  assert.equal(first.status, 0, first.stderr)
  assert.equal(statSync(home).mode & 0o777, 0o700)
  assert.equal(statSync(join(home, 'config.json')).mode & 0o777, 0o600)
  assert.equal(readConfig(home).publicUrl, 'https://my-mac.example.ts.net:8443')
  assert.deepEqual(readConfig(home).allowedLogins, [])
  assert.equal(readConfig(home).t3Caches, '~/.t3/caches')
  assert.match(first.stdout, /Open on this Mac: http:\/\/127\.0\.0\.1:4170/)
  assert.match(first.stdout, /1\. Allow your Tailscale login:\n {3}\.\/install\.sh --allow-login you@example\.com\n2\. Share/)
  assert.match(first.stdout, /tailscale serve --bg --https=8443 http:\/\/127\.0\.0\.1:4171\n3\. Open https:/)

  assert.match(readFileSync(join(home, 'app/dist/licenses/t3code.txt'), 'utf8'), /^MIT License/)

  const plist = join(agents, 'io.github.t3-kanban.plist')
  execFileSync('/usr/bin/plutil', ['-lint', plist])
  const program = JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', plist], { encoding: 'utf8' }))
  assert.equal(program.ProgramArguments[0], join(home, 'runtime/node'))
  assert.equal(program.EnvironmentVariables.KANBAN_HOME, home)

  const shop = new FakeShop(join(folder, 'shop'))
  shop.comment(shop.open(), 'Hello')
  const installed = [join(home, 'runtime/node'), join(home, 'app/dist/prs.mjs')] as const
  assert.deepEqual((await shop.check({}, shop.path, installed)).lines.map(({ pr }) => pr), ['acme/shop#1'])

  const { command, t3 } = createFakeT3(join(folder, 'fake-t3'), [{ id: DEMO, title: 'Demo', root: '/tmp/demo' }])
  const [localPort, tailnetPort] = await freePorts(2)
  const t3Files = { t3Command: command, t3Database: t3.t3Database, t3Caches: join(folder, 'caches'), ...storageIn(folder) }
  const config = { ...readConfig(home), localPort, tailnetPort, ...t3Files, own: 1 }
  writeFileSync(join(home, 'config.json'), JSON.stringify(config))
  writeFileSync(join(home, 'media/data'), 'stays')

  const second = run('install.sh', '--allow-login', 'You@example.com', '--allow-login', 'you@example.com')
  assert.equal(second.status, 0, second.stderr)
  assert.deepEqual(readConfig(home), { ...config, allowedLogins: ['you@example.com'] })
  assert.equal(readFileSync(join(home, 'media/data'), 'utf8'), 'stays')
  assert.doesNotMatch(second.stdout, /Allow your Tailscale login/)
  assert.ok(!readdirSync(home).some((name) => /\.(new|old)$/.test(name)))
  assert.equal(readlinkSync(join(bin, 'kanban')), join(home, 'bin/kanban'))

  const server = spawn(program.ProgramArguments[0], program.ProgramArguments.slice(1), {
    env: { HOME: process.env.HOME, KANBAN_HOME: home },
  })
  try {
    const kanban = (...args: string[]) =>
      spawnSync(
        '/usr/bin/env',
        ['-i', `HOME=${process.env.HOME}`, 'PATH=/usr/bin:/bin', join(bin, 'kanban'), ...args],
        { encoding: 'utf8', cwd: '/' },
      )
    await waitFor('installed server', () => kanban('projects').status === 0)
    assert.equal(kanban('projects').stdout, 'DEMO  Demo  /tmp/demo\n')
    assert.equal(kanban('create', 'Installed', '--project', 'DEMO').stdout, 'DEMO-1  todo  Installed\n')
    const page = await fetch(`http://127.0.0.1:${localPort}/`)
    assert.match(await page.text(), /<title>/)
  } finally {
    server.kill()
  }

  assert.equal(run('uninstall.sh').status, 0)
  assert.deepEqual(readdirSync(home).sort(), [
    'backups',
    'config.json',
    'kanban.db',
    ...['kanban.db-shm', 'kanban.db-wal'].filter((name) => existsSync(join(home, name))),
    'logs',
    'media',
    'previews',
    'push-key.json',
  ])
  assert.ok(!existsSync(plist))
  assert.throws(() => lstatSync(join(bin, 'kanban')))
})

test('a new version that does not start is replaced by the old one', async (t) => {
  const { folder, repo, home, bin, run } = setUp(t, { FAKE_BOOTOUT_EXIT: '1' })
  const { command, t3 } = createFakeT3(join(folder, 'fake-t3'), [{ id: DEMO, title: 'Demo', root: '/tmp/demo' }])
  const [localPort, tailnetPort] = await freePorts(2)
  const config = { localPort, tailnetPort, t3Command: command, t3Database: t3.t3Database, t3Caches: join(folder, 'caches'), ...storageIn(folder) }
  mkdirSync(home)
  writeFileSync(join(home, 'config.json'), JSON.stringify(config))
  const projects = () => spawnSync(join(bin, 'kanban'), ['projects'], { encoding: 'utf8', cwd: '/' }).stdout
  try {
    const first = run('install.sh')
    assert.equal(first.status, 0, first.stderr)
    assert.equal(projects(), 'DEMO  Demo  /tmp/demo\n')
    const installed = readFileSync(join(home, 'app/dist/server.mjs'), 'utf8')

    const main = join(repo, 'src/server/main.ts')
    writeFileSync(main, `${readFileSync(main, 'utf8')}\nif (process.argv.length === 2) process.exit(7)\n`)
    const failed = run('install.sh', '--allow-login', 'you@example.com')
    assert.equal(failed.status, 1)
    assert.match(failed.stderr, /The kanban server did not start\.\nThe update failed\. The old version runs again\.\n$/)
    assert.equal(projects(), 'DEMO  Demo  /tmp/demo\n')
    assert.equal(readFileSync(join(home, 'app/dist/server.mjs'), 'utf8'), installed)
    assert.deepEqual(readConfig(home).allowedLogins ?? [], [])
    assert.ok(!readdirSync(home).some((name) => name === MARKER || /\.(new|old)$/.test(name)))
  } finally {
    assert.equal(run('uninstall.sh').status, 0)
  }
})

test('a failed update that changed the database prints the command that copies the backup back', (t) => {
  const { tools, home, run } = setUp(t, {})
  installOldVersion(home)
  const database = join(home, 'kanban.db')
  const sqlite = (file: string, sql: string) => execFileSync('/usr/bin/sqlite3', [file, sql], { encoding: 'utf8' }).trim()
  sqlite(database, 'PRAGMA user_version=1')
  mkdirSync(join(home, 'backups'))
  for (const day of ['01', '03', '02']) sqlite(join(home, `backups/kanban-v1-2026-01-${day}.db`), 'PRAGMA user_version=1')
  writeFileSync(join(tools, 'launchctl'), FAILING_LAUNCHCTL)
  const unchanged = run('install.sh')
  assert.equal(unchanged.status, 1)
  assert.match(unchanged.stderr, /the old version did not start\.\n$/)

  writeFileSync(join(tools, 'launchctl'), MIGRATING_LAUNCHCTL)
  const failed = run('install.sh')
  assert.equal(failed.status, 1)
  assert.ok(failed.stderr.includes(`The newest backup is ${join(home, 'backups/kanban-v1-2026-01-03.db')}.`), failed.stderr)
  checkOldVersion(home)
  assert.equal(sqlite(database, 'PRAGMA user_version'), '2')
  writeFileSync(`${database}-wal`, '')
  execFileSync('/bin/bash', ['-c', failed.stderr.trim().split('\n').at(-1)!])
  assert.equal(sqlite(database, 'PRAGMA user_version'), '1')
  assert.ok(!existsSync(`${database}-wal`))
})

test('a server that does not stop: the update and the uninstall change nothing', (t) => {
  const { tools, home, agents, run } = setUp(t, {})
  writeFileSync(join(tools, 'launchctl'), STUCK_LAUNCHCTL)
  installOldVersion(home)
  mkdirSync(agents)
  const plist = join(agents, 'io.github.t3-kanban.plist')
  writeFileSync(plist, 'old plist')
  const again = /The server can be off now\. Run \.\/install\.sh again to start it\.\n$/

  const update = run('install.sh')
  assert.equal(update.status, 1)
  assert.match(update.stderr, /did not stop in time\. The installed version did not change\./)
  assert.match(update.stderr, again)
  const removal = run('uninstall.sh')
  assert.equal(removal.status, 1)
  assert.match(removal.stderr, /did not stop in time\. Nothing was removed\./)
  assert.match(removal.stderr, again)
  checkOldVersion(home)
  assert.equal(readFileSync(plist, 'utf8'), 'old plist')
})

test('the old version survives an interrupted update and a failed one after it', (t) => {
  const { tools, home, run } = setUp(t, {})
  writeFileSync(join(tools, 'launchctl'), FAILING_LAUNCHCTL)
  writeFileSync(join(tools, 'mv'), KILLING_MV)
  chmodSync(join(tools, 'mv'), 0o755)
  installOldVersion(home)
  assert.equal(run('install.sh').signal, 'SIGKILL')
  assert.ok(existsSync(join(home, MARKER)))
  assert.ok(existsSync(join(home, 'app/dist')))
  assert.ok(!existsSync(join(home, 'runtime')))

  writeFileSync(join(tools, 'mv'), '#!/bin/sh\nexec /bin/mv "$@"\n')
  const failed = run('install.sh')
  assert.equal(failed.status, 1)
  assert.match(failed.stderr, /The update failed, and the old version did not start\.\n$/)
  checkOldVersion(home)
})

test('a new server that does not stop keeps both versions, and the next run repairs it', (t) => {
  const { tools, home, run } = setUp(t, {})
  writeFileSync(join(tools, 'launchctl'), STUCK_START_LAUNCHCTL)
  installOldVersion(home)
  const stuck = run('install.sh')
  assert.equal(stuck.status, 1)
  assert.match(stuck.stderr, /the old version could not be put back\. Run \.\/install\.sh again to repair the installation\.\n$/)
  const checkBoth = () => {
    assert.ok(existsSync(join(home, 'app/dist')))
    assert.equal(readFileSync(join(home, 'app.old/installed'), 'utf8'), 'old version')
    assert.ok(existsSync(join(home, MARKER)))
  }
  checkBoth()
  assert.equal(run('install.sh').status, 1)
  checkBoth()

  writeFileSync(join(tools, 'launchctl'), FAILING_LAUNCHCTL)
  assert.equal(run('install.sh').status, 1)
  checkOldVersion(home)
})

test('an install after an interrupted update keeps the settings', (t) => {
  const { home, run } = setUp(t)
  installOldVersion(home)
  renameSync(join(home, 'config.json'), join(home, 'config.json.old'))
  writeFileSync(join(home, MARKER), '')
  const result = run('install.sh')
  assert.equal(result.status, 0, result.stderr)
  assert.equal(readConfig(home).localPort, 4175)
  assert.ok(!hasLeftovers(home))
})

test('old files of a finished update are only removed', (t) => {
  const { home, run } = setUp(t)
  installOldVersion(home)
  writeFileSync(join(home, 'config.json.old'), '{"localPort":4999}')
  const result = run('install.sh')
  assert.equal(result.status, 0, result.stderr)
  assert.equal(readConfig(home).localPort, 4175)
  assert.ok(!hasLeftovers(home))
})

test('a foreign kanban file stops the installation before any change', (t) => {
  const { home, bin, run } = setUp(t)
  mkdirSync(bin)
  writeFileSync(join(bin, 'kanban'), 'foreign')
  const result = run('install.sh')
  assert.equal(result.status, 1)
  assert.match(result.stderr, /kanban exists and does not belong to this installation/)
  assert.equal(readFileSync(join(bin, 'kanban'), 'utf8'), 'foreign')
  assert.ok(!existsSync(home))
})

test('a wrong config stops the installation and keeps the installed version', (t) => {
  const { home, run } = setUp(t)
  mkdirSync(join(home, 'app'), { recursive: true })
  writeFileSync(join(home, 'app/installed'), 'old version')
  writeFileSync(join(home, 'config.json'), '{"localPort":"x"}')
  const result = run('install.sh')
  assert.equal(result.status, 1)
  assert.match(result.stderr, /"localPort" must be a whole number/)
  assert.equal(readFileSync(join(home, 'app/installed'), 'utf8'), 'old version')
  assert.equal(run('install.sh', '--nope').status, 1)
})

/** A node that is too old, with the npm next to it. */
const OLD_NODE = '#!/bin/sh\ncase "$1" in --version) echo v20.1.0 ;; *) exit 1 ;; esac\n'

test('all missing requirements show together, and nothing changes', (t) => {
  const { folder, repo, tools, home, bin, run } = setUp(t)
  mkdirSync(bin)
  writeFileSync(join(bin, 'kanban'), 'foreign')
  const closed = join(folder, 'closed')
  mkdirSync(closed, { mode: 0o500 })
  const install = (env: NodeJS.ProcessEnv) =>
    spawnSync('/bin/bash', [join(repo, 'install.sh')], {
      env: { ...process.env, HOME: folder, KANBAN_BIN_DIR: bin, KANBAN_LAUNCH_AGENTS_DIR: closed, ...env },
      encoding: 'utf8',
    })
  const missing = install({ KANBAN_HOME: home, PATH: '/usr/bin:/bin' })
  assert.equal(missing.status, 1)
  assert.match(missing.stderr, /^Warning: The t3 command is not in .*\/\.t3\/bin\/t3\./)
  const problems = missing.stderr.split('\n').filter((line) => line.startsWith('- '))
  assert.equal(problems.length, 4, missing.stderr)
  assert.match(problems[0]!, /^- Node\.js 22\.18 or newer: node is not on the PATH\. Install it from/)
  assert.match(problems[1]!, /^- npm: it is not on the PATH/)
  assert.match(problems[2]!, /^- The kanban command: .* does not belong to this installation/)
  assert.match(problems[3]!, /^- Write access to .*closed: you cannot write to .*closed\. Make it your folder/)

  writeFileSync(join(tools, 'node'), OLD_NODE)
  chmodSync(join(tools, 'node'), 0o755)
  const old = install({ KANBAN_HOME: 'relative', PATH: `${tools}:/usr/bin:/bin` })
  assert.equal(old.status, 1)
  assert.match(old.stderr, /\n- Node\.js 22\.18 or newer: this is v20\.1\.0\. Install it/)
  assert.match(old.stderr, /\n- KANBAN_HOME: set it to an absolute path\. It is relative\.\n/)
  assert.ok(!existsSync(home))
  assert.ok(!existsSync(join(repo, 'node_modules')))
  assert.equal(run('install.sh').status, 1)
})

test('relative folders and files with the name of a needed folder stop both scripts before any change', (t) => {
  const folders = { KANBAN_HOME: 'a', KANBAN_BIN_DIR: 'b', KANBAN_LAUNCH_AGENTS_DIR: 'c' }
  const relative = setUp(t, { ...folders, KANBAN_SKIP_LAUNCHCTL: '1' })
  const refused = relative.run('install.sh')
  assert.equal(refused.status, 1)
  for (const [name, value] of Object.entries(folders)) {
    assert.ok(refused.stderr.includes(`\n- ${name}: set it to an absolute path. It is ${value}.\n`), refused.stderr)
  }
  for (const [name, value] of Object.entries(folders)) {
    const { home, run } = setUp(t, { [name]: value, KANBAN_SKIP_LAUNCHCTL: '1' })
    installOldVersion(home)
    const removal = run('uninstall.sh')
    assert.equal(removal.status, 1, name)
    assert.match(removal.stderr, /must be absolute paths\. Nothing was removed\. This one is relative: [abc]\n$/)
    checkOldVersion(home)
  }

  const { home, repo, run } = setUp(t)
  mkdirSync(home)
  const names = ['app', 'runtime', 'backups', 'bin', 'logs', 'media', 'previews', 'run', 'standing']
  for (const name of names) writeFileSync(join(home, name), 'x')
  const blocked = run('install.sh')
  assert.equal(blocked.status, 1)
  for (const name of names) assert.ok(blocked.stderr.includes(`/${name} is not a folder. Move it to another place.\n`), name)
  assert.deepEqual(readdirSync(home).sort(), names.sort())
  assert.ok(!existsSync(join(repo, 'node_modules')))
})

test('install without an input, from another folder, with a space in the home folder', (t) => {
  const { folder, repo, tools, bin } = setUp(t)
  const userHome = join(folder, 'my home')
  mkdirSync(join(userHome, '.t3/bin'), { recursive: true })
  writeFileSync(join(userHome, '.t3/bin/t3'), '#!/bin/sh\n', { mode: 0o755 })
  const cache = execFileSync('npm', ['config', 'get', 'cache'], { encoding: 'utf8' }).trim()
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${tools}:${process.env.PATH}`,
    HOME: userHome,
    npm_config_cache: cache,
    KANBAN_SKIP_LAUNCHCTL: '1',
  }
  delete env.KANBAN_HOME
  // The default could be a real folder of this Mac.
  env.KANBAN_BIN_DIR = join(userHome, 'my bin')
  const result = spawnSync('/bin/bash', [join(repo, 'install.sh')], {
    env,
    cwd: '/',
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  assert.equal(result.status, 0, result.stderr)
  assert.doesNotMatch(result.stderr, /Warning: The t3 command/)
  assert.ok(!existsSync(bin))
  assert.ok(existsSync(join(userHome, 'Library/LaunchAgents/io.github.t3-kanban.plist')))
  const command = join(userHome, 'my bin/kanban')
  assert.equal(readlinkSync(command), join(userHome, '.kanban/bin/kanban'))
  assert.match(spawnSync(command, ['--help'], { encoding: 'utf8' }).stdout, /kanban lookup PATH/)
})
