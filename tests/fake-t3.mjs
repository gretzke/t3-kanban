#!/usr/bin/env node
// Stands in for the t3 command. FAKE_T3_FOLDER holds its state.
import { setTimeout as sleep } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { FakeT3 } from './fake-t3-store.ts'

const args = process.argv.slice(2)
const fake = new FakeT3(process.env.FAKE_T3_FOLDER)
const { positionals, values } = parseArgs({
  args,
  allowPositionals: true,
  options: {
    title: { type: 'string' },
    provider: { type: 'string' },
    model: { type: 'string' },
    option: { type: 'string', multiple: true },
    project: { type: 'string' },
    messages: { type: 'string' },
    json: { type: 'boolean' },
  },
})
const [, command, target] = positionals
const behavior = fake.behavior(command)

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
  if (behavior.fail === 'before') fail(`fake ${command} failed before the effect`)
  const output = effect()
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
    createdBy: 'agent',
    status: thread.status,
    latestRunId: `run:${thread.thread_id}:${thread.runs}`,
    createdAt: thread.created_at,
    updatedAt: thread.updated_at,
  }
}

function existingThread() {
  return fake.thread(target) ?? fail(`Thread ${target} is no longer available.`)
}

const commands = {
  async start() {
    const message = await readInput()
    await runWithBehavior(() => {
      const threadId = `mcp:${crypto.randomUUID()}`
      fake.addThread({ id: threadId, projectId: target, title: values.title })
      fake.addMessage(threadId, message)
      return { threadId, projectId: target, runId: `run:${threadId}:1` }
    })
  },
  async send() {
    const message = await readInput()
    existingThread()
    await runWithBehavior(() => {
      fake.addMessage(target, message)
      return { threadId: target, link: linkOf(target), status: 'queued', delivery: 'queued' }
    })
  },
  async show() {
    await runWithBehavior(() => {
      const thread = existingThread()
      return {
        thread: { ...describe(thread), pendingRequestCount: thread.pending },
        messages: [],
        error: thread.error,
      }
    })
  },
  async list() {
    if (behavior.holdProjects?.includes(values.project)) await holdUntilParentEnds()
    await runWithBehavior(() => fake.threads(values.project).map(describe))
  },
}

async function holdUntilParentEnds() {
  // Ctrl-C in `npm run dev` goes to all processes. The board server has to end first.
  process.on('SIGINT', () => {})
  while (process.ppid !== 1) await sleep(500)
  process.exit(1)
}

fake.recordCall(args)
await commands[command]()
