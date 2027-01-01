#!/usr/bin/env node
// Stands in for the t3 command. FAKE_T3_FOLDER holds its state.
import { setTimeout as sleep } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { FakeT3 } from './fake-t3-store.ts'

const args = process.argv.slice(2)
const fake = new FakeT3(process.env.FAKE_T3_FOLDER)
// A test that sees the call can change the behavior of the next one.
const behavior = fake.behavior(args[1])
// Before the arguments are read, so that no call can stay hidden.
fake.recordCall(args)
const { positionals, values } = parseArgs({
  args,
  allowPositionals: true,
  options: {
    project: { type: 'string' },
    messages: { type: 'string' },
    title: { type: 'string' },
    json: { type: 'boolean' },
  },
})
const [, command, target] = positionals

async function readInput() {
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  return Buffer.concat(chunks).toString('utf8')
}

function fail(message) {
  console.error(message)
  process.exit(1)
}

async function runWithBehavior(effect) {
  await sleep(behavior.beforeMs ?? 0)
  // Without the folder of the test this ends with an error.
  while (behavior.isHeld && fake.behavior(command).isHeld) await sleep(20)
  if (behavior.fail === 'before') fail(`fake ${command} failed before the effect`)
  const output = effect()
  while (behavior.isHeldAfter && fake.behavior(command).isHeldAfter) await sleep(20)
  await sleep(behavior.afterMs ?? 0)
  if (behavior.fail === 'after') fail(`fake ${command} failed after the effect`)
  console.log(JSON.stringify(output))
}

function linkOf(threadId) {
  return `https://app.example.com/threads/${encodeURIComponent(threadId)}`
}

function describe(thread) {
  return {
    threadId: thread.thread_id,
    projectId: thread.project_id,
    title: thread.title,
    link: linkOf(thread.thread_id),
    status: thread.status,
    ...(behavior.hidesRelationship ? {} : { relationshipToParent: thread.delegated ? 'subagent' : null }),
    updatedAt: thread.updated_at,
  }
}

function existingThread() {
  return fake.thread(target) ?? fail(`Thread ${target} is no longer available.`)
}

const commands = {
  async send() {
    await sleep(behavior.readMs ?? 0)
    const message = await readInput()
    existingThread()
    await runWithBehavior(() => {
      fake.addMessage(target, message)
      return { threadId: target, link: linkOf(target), status: 'queued', delivery: 'queued' }
    })
  },
  async start() {
    if (!fake.canStart) fail('The board must not call t3 thread start')
    await sleep(behavior.readMs ?? 0)
    const message = await readInput()
    await runWithBehavior(() => {
      const threadId = fake.startThread(target, values.title, message)
      return behavior.hidesThreadId ? { threadId: '' } : { threadId, runId: `run-of-${threadId}` }
    })
  },
  async show() {
    await runWithBehavior(() => {
      const thread = existingThread()
      return {
        thread: { ...describe(thread), pendingRequestCount: thread.pending },
        messages: [],
        error: null,
      }
    })
  },
  async list() {
    await runWithBehavior(() => fake.threads(values.project).map(describe))
  },
}

if (!commands[command]) fail(`The board must not call t3 thread ${command}`)
await commands[command]()
