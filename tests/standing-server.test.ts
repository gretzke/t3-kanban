import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { Question, StandingDetail } from '../src/shared/types.ts'
import { Board, settle, waitFor } from './harness.ts'
import { dataOf, FakeWorker, gone, isAlive } from './standing-app.ts'

/* The runs of standing tasks in a real server that ends in different ways. */

const DONE = { result: 'done', log: 'Did it' }

async function boardWithTask(t: TestContext, fields: object = {}) {
  const board = await Board.create(t)
  const worker = new FakeWorker(join(board.home, 'worker'))
  const check = { kind: 'script', script: worker.script }
  const body = { name: 'Watch the shop', instructions: 'Do it.', check, workerCommand: worker.command, ...fields }
  await board.agent('agent-1', 'POST', '/agent/standing', body)
  const task = () => board.web<StandingDetail>('GET', '/api/standing/S-1')
  const start = () => board.web('POST', '/api/standing/S-1/start', { version: 1 })
  const outcome = (count: number, value: string) =>
    waitFor(`run ${count} with ${value}`, async () => (await task()).runs.toReversed()[count - 1]?.outcome === value)
  return { board, worker, task, start, outcome }
}

test('SIGKILL of the server during a check', async (t) => {
  const { board, worker, task } = await boardWithTask(t)
  const pidFile = join(worker.folder, 'pid')
  const script = `${worker.script}if [ ! -f '${pidFile}' ]; then echo $$ > '${pidFile}.new'; mv '${pidFile}.new' '${pidFile}'; sleep 60; fi`
  await board.agent('agent-1', 'PATCH', '/agent/standing/S-1', { check: { kind: 'script', script } })
  await board.web('POST', '/api/standing/S-1/start', { version: 2 })
  await waitFor('the check', () => existsSync(pidFile))
  const pid = Number(readFileSync(pidFile, 'utf8'))
  await board.kill()
  assert.ok(isAlive(pid))
  await board.start()
  await waitFor('the second check', () => worker.checks === 2)
  assert.ok(!isAlive(pid))
  await waitFor('its end', async () => (await task()).lastCheckAt !== null)
  assert.deepEqual((await task()).runs, [])
})

test('SIGKILL of the server during a worker, and SIGTERM', async (t) => {
  const { board, worker, task, start, outcome } = await boardWithTask(t)
  worker.news('v1')
  worker.answer({ delayMs: 60_000, isStubborn: true })
  await start()
  const { pid } = await waitFor('the worker', () => worker.calls[0])
  await board.kill()
  assert.ok(isAlive(pid))
  worker.answer({ delayMs: 60_000 })
  await board.start()
  const second = await waitFor('the second worker', () => worker.calls[1])
  assert.ok(!isAlive(pid))
  assert.ok(dataOf(second).endsWith('v1'))
  await board.kill('SIGTERM')
  assert.ok(!isAlive(second.pid))
  worker.answer({ result: DONE })
  await board.start()
  await outcome(3, 'done')
  const runs = (await task()).runs.toReversed().map(({ outcome: end, log }) => [end, log])
  assert.deepEqual(runs, [['stopped', 'The board stopped'], ['stopped', 'The board stopped'], ['done', 'Did it']])
})

test('SIGKILL of the server between a result and its save, and after it', async (t) => {
  const { board, worker, start, outcome } = await boardWithTask(t)
  const tickets = async () => (await board.state()).tickets.length
  worker.news('v1')
  const go = join(worker.folder, 'go')
  worker.answer({ waitFor: go, result: { result: 'ticket', log: 'Large', ticket: { title: 'Fix', description: '' } } })
  await start()
  const { pid } = await waitFor('the worker', () => worker.calls[0])
  process.kill(board.pid, 'SIGSTOP')
  writeFileSync(go, '')
  await gone(pid)
  await board.kill()
  await board.start()
  await outcome(1, 'stopped')
  await outcome(2, 'ticket')
  assert.equal(await tickets(), 1)
  await board.kill()
  await board.start()
  await settle()
  assert.deepEqual([await tickets(), worker.calls.length], [1, 2])
})

test('a child of a check that ended while the server was dead', async (t) => {
  const { board, worker } = await boardWithTask(t)
  const childFile = join(worker.folder, 'child')
  // The child stays in the group of the check, which ends after the server.
  const child = `/bin/sh -c 'trap "" TERM; while :; do sleep 1; done' '${worker.folder}' & echo $! > '${childFile}.new'; mv '${childFile}.new' '${childFile}'`
  const script = `echo >> '${worker.folder}/checks'; [ -f '${childFile}' ] || { ${child}; sleep 1; }`
  await board.agent('agent-1', 'PATCH', '/agent/standing/S-1', { check: { kind: 'script', script } })
  await board.web('POST', '/api/standing/S-1/start', { version: 2 })
  await waitFor('the child', () => existsSync(childFile))
  const pid = Number(readFileSync(childFile, 'utf8'))
  const { run_group: group } = board.row<{ run_group: number }>('SELECT run_group FROM standing_tasks')
  await board.kill()
  await gone(group)
  assert.ok(isAlive(pid))
  await board.start()
  await waitFor('the second check', () => worker.checks === 2)
  assert.ok(!isAlive(pid))
})

test('a process that the worker left behind ends with it', async (t) => {
  const { board, worker, start, outcome } = await boardWithTask(t)
  worker.news('v1')
  worker.answer({ result: DONE, child: true, delayMs: 60_000 })
  await start()
  const { pid, child } = await waitFor('the worker', () => worker.calls[0])
  await board.web('POST', '/api/standing/S-1/pause')
  await outcome(1, 'stopped')
  assert.deepEqual([isAlive(pid), isAlive(child!)], [false, false])
})

test('the log has keys and no texts, and the question shows its task', async (t) => {
  const { board, worker, start, outcome } = await boardWithTask(t, { name: 'SECRETNAME', instructions: 'SECRETTEXT' })
  worker.news('SECRETNEWS')
  worker.answer({ result: { result: 'question', log: 'SECRETLOG', question: { question: 'SECRETQUESTION', context: 'SECRETCONTEXT', options: ['A', 'B'] } } })
  await start()
  await outcome(1, 'question')
  const question = await board.web<Question>('GET', '/api/questions/Q-1')
  assert.deepEqual([question.standing, question.thread], [{ key: 'S-1', name: 'SECRETNAME' }, null])
  worker.answer({ raw: 'SECRETOUTPUT', exit: 1, error: 'SECRETERROR' })
  await board.web('POST', '/api/questions/Q-1/answer', { text: 'SECRETANSWER' })
  await outcome(2, 'failed')
  await board.kill('SIGTERM')
  assert.ok(!readFileSync(join(board.home, 'logs/server.log'), 'utf8').includes('SECRET'))
})
