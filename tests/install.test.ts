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
  statSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { createFakeT3, DEMO, freePorts, REPO, temporaryFolder, waitFor } from './harness.ts'

const TAILSCALE_STATUS = {
  Self: { DNSName: 'my-mac.example.ts.net.', UserID: 1 },
  User: { 1: { LoginName: 'you@example.com' } },
}

/** A service that is loaded and never stops. */
const STUCK_LAUNCHCTL = '#!/bin/sh\nexit 0\n'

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
    ...extra,
  }
  const run = (script: string, ...args: string[]) =>
    spawnSync('/bin/bash', [join(repo, script), ...args], { env, encoding: 'utf8' })
  return { folder, repo, tools, home, bin, agents, run }
}

const readConfig = (home: string) => JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'))

test('install twice, use the installed command, uninstall', async (t) => {
  const { folder, home, bin, agents, run } = setUp(t)
  const first = run('install.sh')
  assert.equal(first.status, 0, first.stderr)
  assert.equal(statSync(home).mode & 0o777, 0o700)
  assert.equal(statSync(join(home, 'config.json')).mode & 0o777, 0o600)
  assert.equal(readConfig(home).publicUrl, 'https://my-mac.example.ts.net:8443')
  assert.deepEqual(readConfig(home).allowedLogins, [])
  assert.match(first.stdout, /Open on this Mac: http:\/\/127\.0\.0\.1:4170/)
  assert.match(first.stdout, /1\. Allow your Tailscale login:\n {3}\.\/install\.sh --allow-login you@example\.com\n2\. Share/)
  assert.match(first.stdout, /tailscale serve --bg --https=8443 http:\/\/127\.0\.0\.1:4171\n3\. Open https:/)

  const plist = join(agents, 'io.github.t3-kanban.plist')
  execFileSync('/usr/bin/plutil', ['-lint', plist])
  const program = JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', plist], { encoding: 'utf8' }))
  assert.equal(program.ProgramArguments[0], join(home, 'runtime/node'))
  assert.equal(program.EnvironmentVariables.KANBAN_HOME, home)

  const { command, t3 } = createFakeT3(join(folder, 'fake-t3'), [{ id: DEMO, title: 'Demo', root: '/tmp/demo' }])
  const [localPort, tailnetPort] = await freePorts(2)
  const config = { ...readConfig(home), localPort, tailnetPort, t3Command: command, t3Database: t3.t3Database, own: 1 }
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
  ])
  assert.ok(!existsSync(plist))
  assert.throws(() => lstatSync(join(bin, 'kanban')))
})

test('a new version that does not start is replaced by the old one', async (t) => {
  const { folder, repo, home, bin, run } = setUp(t, { FAKE_BOOTOUT_EXIT: '1' })
  const { command, t3 } = createFakeT3(join(folder, 'fake-t3'), [{ id: DEMO, title: 'Demo', root: '/tmp/demo' }])
  const [localPort, tailnetPort] = await freePorts(2)
  const config = { localPort, tailnetPort, t3Command: command, t3Database: t3.t3Database }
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
    assert.ok(!readdirSync(home).some((name) => /\.(new|old)$/.test(name)))
  } finally {
    assert.equal(run('uninstall.sh').status, 0)
  }
})

test('a server that does not stop: the update and the uninstall change nothing', (t) => {
  const { tools, home, agents, run } = setUp(t, {})
  writeFileSync(join(tools, 'launchctl'), STUCK_LAUNCHCTL)
  mkdirSync(join(home, 'app'), { recursive: true })
  mkdirSync(agents)
  const plist = join(agents, 'io.github.t3-kanban.plist')
  writeFileSync(join(home, 'app/installed'), 'old version')
  writeFileSync(join(home, 'config.json'), '{"localPort":4175}')
  writeFileSync(plist, 'old plist')
  const isUnchanged = () => {
    assert.equal(readFileSync(join(home, 'app/installed'), 'utf8'), 'old version')
    assert.equal(readFileSync(join(home, 'config.json'), 'utf8'), '{"localPort":4175}')
    assert.equal(readFileSync(plist, 'utf8'), 'old plist')
    assert.ok(!readdirSync(home).some((name) => name.endsWith('.old')))
  }
  const update = run('install.sh')
  assert.equal(update.status, 1)
  assert.match(update.stderr, /The running kanban server does not stop\. The installed version did not change\.\n$/)
  isUnchanged()
  const removal = run('uninstall.sh')
  assert.equal(removal.status, 1)
  assert.match(removal.stderr, /The kanban server does not stop\. Nothing was removed\.\n$/)
  isUnchanged()
})

test('an install after an interrupted update keeps the settings', (t) => {
  const { home, run } = setUp(t)
  mkdirSync(join(home, 'app.old'), { recursive: true })
  writeFileSync(join(home, 'app.old/installed'), 'old version')
  writeFileSync(join(home, 'config.json.old'), '{"localPort":4175,"own":1}')
  const result = run('install.sh')
  assert.equal(result.status, 0, result.stderr)
  assert.equal(readConfig(home).localPort, 4175)
  assert.equal(readConfig(home).own, 1)
  assert.ok(!existsSync(join(home, 'app/installed')))
  assert.ok(!readdirSync(home).some((name) => /\.(new|old)$/.test(name)))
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
