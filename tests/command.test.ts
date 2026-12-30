import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { endLeftCommand, newRunReference, runCommand, type CommandInput, type CommandResult } from '../src/server/command.ts'
import { listProcesses, sendSignal } from '../src/server/processes.ts'
import { NODE, REPO, temporaryFolder, waitFor } from './harness.ts'

const PATH = '/usr/bin:/bin'

const groups = new Set<number>()

/** No process that has the folder in its command line, or is in the group of a command, outlives the test. */
function commandFolder(t: TestContext): string {
  const folder = temporaryFolder(t, async () => {
    for (const { pid, group, command } of await listProcesses()) {
      if (command.includes(folder) || groups.has(group)) sendSignal(pid, 'SIGKILL')
    }
  })
  return folder
}

function start(folder: string, argv: string[], fields: Partial<CommandInput> = {}) {
  const input = { ref: newRunReference(), argv, env: { PATH }, folder, input: null, limitMs: 30_000, maxOutputBytes: 1000 }
  const command = runCommand({ ...input, ...fields })
  if (command.group !== null) groups.add(command.group)
  return command
}

/** The folder stands in the command line of each process, so that the test finds it. */
const shell = (folder: string, script: string) => ['/bin/sh', '-c', script, folder]

/** A Perl program that starts a process outside of the group of the command and ends or waits. */
const LEAVE_GROUP = 'my $pid = fork; if (!$pid) { setpgrp(0, 0); $SIG{TERM} = "IGNORE"; sleep 60; exit } '

function ended(result: CommandResult): Extract<CommandResult, { kind: 'ended' }> {
  assert.ok(result.kind === 'ended', JSON.stringify(result))
  return result
}

async function assertGone(folder: string): Promise<void> {
  const left = (await listProcesses()).filter(({ command }) => command.includes(folder))
  assert.deepEqual(left, [])
}

const waitForFile = (file: string) => waitFor(file, () => existsSync(file))

test('exit code, output, error text and input', async (t) => {
  const folder = commandFolder(t)
  const good = ended(await start(folder, ['/bin/cat'], { input: 'Grüße\n' }).result)
  assert.deepEqual([good.code, good.output.toString(), good.errorText], [0, 'Grüße\n', ''])
  assert.equal(existsSync(join(folder, 'input')), false)

  const bad = ended(await start(folder, shell(folder, 'echo out; echo first >&2; echo >&2; echo "the reason" >&2; exit 7')).result)
  assert.deepEqual([bad.code, bad.output.toString(), bad.errorText], [7, 'out\n', 'the reason'])
  const long = ended(await start(folder, shell(folder, 'printf "%0900d" 1 >&2; exit 1')).result)
  assert.equal(long.errorText.length, 500)

  const missing = ended(await start(folder, ['no-such-program']).result)
  assert.equal(missing.code, 127)
  assert.match(missing.errorText, /no-such-program: command not found$/)
  assert.doesNotMatch(missing.errorText, /kanban-run/)
  const nowhere = start(join(folder, 'missing'), ['/bin/echo'])
  assert.equal(nowhere.group, null)
  assert.equal((await nowhere.result).kind, 'not_started')
  assert.equal((await start(join(folder, 'missing'), ['/bin/cat'], { input: 'x' }).result).kind, 'not_started')
  // Without an input the standard input is empty.
  assert.equal(ended(await start(folder, ['/bin/cat']).result).output.length, 0)
})

test('arguments arrive unchanged, and no shell reads them', async (t) => {
  const folder = commandFolder(t)
  const hostile = ['a "b" \'c\'', '$(touch gone)', '`touch gone`', 'two\nlines', '; touch gone', '$HOME', '*', '', '-n']
  const print = 'process.stdout.write(JSON.stringify(process.argv.slice(1)))'
  const { output } = ended(await start(folder, [NODE[0], '-e', print, '--', ...hostile]).result)
  assert.deepEqual(JSON.parse(output.toString()), hostile)
  assert.equal(existsSync(join(folder, 'gone')), false)
})

test('the environment has only the given variables and five of the server', async (t) => {
  const folder = commandFolder(t)
  process.env.KANBAN_TEST_SECRET = 'secret'
  t.after(() => delete process.env.KANBAN_TEST_SECRET)
  const { output } = ended(await start(folder, ['/usr/bin/env'], { env: { PATH, TOKEN: 'a b' } }).result)
  const names = output.toString().trim().split('\n').map((line) => line.split('=')[0]!)
  const allowed = ['HOME', 'USER', 'LOGNAME', 'TMPDIR', 'LANG', 'PATH', 'TOKEN']
  // The shell itself sets these.
  const ofShell = ['PWD', 'OLDPWD', 'SHLVL', '_', '__CF_USER_TEXT_ENCODING']
  assert.deepEqual(names.filter((name) => ![...allowed, ...ofShell].includes(name)), [])
  assert.match(output.toString(), /^TOKEN=a b$/m)
})

test('the time limit, a stop and too much output end all processes', async (t) => {
  const folder = commandFolder(t)
  const script = 'sleep 60 & sleep 60'
  assert.deepEqual(await start(folder, shell(folder, script), { limitMs: 200 }).result, { kind: 'time_limit' })
  const stopped = start(folder, shell(folder, `touch ready; ${script}`))
  await waitForFile(join(folder, 'ready'))
  stopped.stop()
  stopped.stop()
  assert.deepEqual(await stopped.result, { kind: 'stopped' })
  assert.deepEqual(await start(folder, shell(folder, 'yes')).result, { kind: 'too_large' })
  assert.deepEqual(await start(folder, shell(folder, 'printf "%01001d" 1; sleep 0.1')).result, { kind: 'too_large' })
  await assertGone(folder)
})

test('a grandchild that ignores SIGTERM and keeps the output open does not hold back the result', async (t) => {
  const folder = commandFolder(t)
  const child = `/bin/sh -c 'trap "" TERM; touch ready; while :; do sleep 0.1; done' ${folder} &`
  const wait = 'while [ ! -e ready ]; do sleep 0.02; done;'
  const started = performance.now()
  const result = ended(await start(folder, shell(folder, `${child} ${wait} echo done`)).result)
  assert.equal(result.output.toString(), 'done\n')
  assert.ok(performance.now() - started < 10_000)
  await waitFor('end of the grandchild', async () => (await listProcesses()).every(({ command }) => !command.includes(folder)))

  const stopped = start(folder, shell(folder, `rm ready; ${child} ${wait} touch second; sleep 60`))
  await waitForFile(join(folder, 'second'))
  stopped.stop()
  assert.deepEqual(await stopped.result, { kind: 'stopped' })
  await assertGone(folder)
})

test('a stop also ends a process in a group of its own', async (t) => {
  const folder = commandFolder(t)
  const program = `${LEAVE_GROUP} open(my $file, ">", "ready"); sleep 60`
  const command = start(folder, ['/usr/bin/perl', '-e', program, folder])
  await waitForFile(join(folder, 'ready'))
  await waitFor('the other group', async () => {
    const own = (await listProcesses()).filter(({ command: line }) => line.includes(folder))
    return new Set(own.map(({ group }) => group)).size === 2
  })
  command.stop()
  assert.deepEqual(await command.result, { kind: 'stopped' })
  await assertGone(folder)
})

test('a program has time to clean up after SIGTERM', async (t) => {
  const folder = commandFolder(t)
  const command = start(folder, shell(folder, 'trap "sleep 1; touch clean; exit" TERM; touch ready; while :; do sleep 0.1; done'))
  await waitForFile(join(folder, 'ready'))
  command.stop()
  await command.result
  assert.ok(existsSync(join(folder, 'clean')))
  await assertGone(folder)
})

test('a stop after the end does not change the result', async (t) => {
  const folder = commandFolder(t)
  const command = start(folder, ['/bin/echo', 'done'])
  await command.result
  command.stop()
  assert.equal(ended(await command.result).output.toString(), 'done\n')
})

/** Starts a command in another process and kills that process. */
async function leaveCommand(folder: string, script: string): Promise<{ ref: string; group: number; startedAt: string }> {
  const ref = newRunReference()
  const input = { ref, argv: shell(folder, script), env: { PATH }, folder, input: null, limitMs: 60_000, maxOutputBytes: 1000 }
  const file = join(folder, 'parent.mjs')
  writeFileSync(
    file,
    `import { renameSync, writeFileSync } from 'node:fs'
     import { runCommand } from ${JSON.stringify(join(REPO, 'src/server/command.ts'))}
     const { group } = runCommand(${JSON.stringify(input)})
     writeFileSync('group.new', String(group))
     renameSync('group.new', 'group')`,
  )
  const startedAt = new Date().toISOString()
  const parent = spawn(NODE[0], [NODE[1], file], { cwd: folder, stdio: 'ignore' })
  await waitForFile(join(folder, 'ready'))
  // The command can be ready before its parent saved the group.
  await waitForFile(join(folder, 'group'))
  const group = Number(readFileSync(join(folder, 'group'), 'utf8'))
  groups.add(group)
  const ended = new Promise((resolve) => parent.once('exit', resolve))
  parent.kill('SIGKILL')
  await ended
  writeFileSync(join(folder, 'killed'), '')
  return { ref, group, startedAt }
}

test('a command of a killed server is found by its reference and ended', async (t) => {
  const folder = commandFolder(t)
  const other = start(folder, ['/bin/sleep', '60'])
  const { ref, startedAt } = await leaveCommand(folder, 'sleep 60 & touch ready; sleep 60')
  assert.ok((await listProcesses()).some(({ command }) => command.includes(ref)))
  // The reference in the line of another program is not the shell of the command.
  const reader = start(folder, ['/bin/sh', '-c', 'sleep 60; :', ref])
  await endLeftCommand({ ref: ref.slice(0, -1), group: null, startedAt })
  assert.ok((await listProcesses()).some(({ command }) => command.endsWith(folder)))
  await endLeftCommand({ ref, group: null, startedAt })
  const processes = await listProcesses()
  assert.equal(processes.filter(({ command }) => command.endsWith(folder)).length, 0)
  for (const { group } of [other, reader]) assert.ok(processes.some(({ pid }) => pid === group))
  other.stop()
  reader.stop()
  await Promise.all([other.result, reader.result])
})

test('a child that lives on after its command is ended by the saved group', async (t) => {
  const folder = commandFolder(t)
  const left = await leaveCommand(folder, '(sleep 60; :) & touch ready; while [ ! -e killed ]; do sleep 0.02; done')
  await waitFor('end of the shell', async () => (await listProcesses()).every(({ pid }) => pid !== left.group))
  const members = async () => (await listProcesses()).filter(({ group }) => group === left.group).length
  assert.ok((await members()) > 0)
  // Without a group, or if the Mac started later, nobody knows whose processes these are.
  await endLeftCommand({ ...left, group: null })
  await endLeftCommand({ ...left, startedAt: '2001-01-01T00:00:00.000Z' })
  assert.ok((await members()) > 0)
  await endLeftCommand(left)
  assert.equal(await members(), 0)

  // A group with a leader that is not the shell belongs to somebody else.
  const other = spawn('/bin/sleep', ['60'], { detached: true, stdio: 'ignore' })
  t.after(() => other.kill('SIGKILL'))
  await endLeftCommand({ ref: newRunReference(), group: other.pid!, startedAt: new Date().toISOString() })
  await sleep(100)
  assert.equal(other.exitCode ?? other.signalCode, null)
})
