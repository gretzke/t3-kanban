import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { api, Failure, Unreachable, UNREACHABLE } from '../web/api.ts'

const answer = (t: TestContext, give: () => Response | Promise<Response>) =>
  t.mock.method(globalThis, 'fetch', async () => give())

const brokenBody = (error: Error) => new ReadableStream({ start: (controller) => controller.error(error) })

for (const [name, give] of Object.entries({
  'a rejected request': () => Promise.reject(new TypeError('Failed to fetch')),
  'a request over the time limit': () => Promise.reject(new DOMException('Timed out', 'TimeoutError')),
  'an interrupted answer': () => new Response(brokenBody(new TypeError('Load failed'))),
  'an answer over the time limit': () => new Response(brokenBody(new DOMException('Timed out', 'TimeoutError'))),
}))
  test(`${name} says that the board is not reachable`, async (t) => {
    answer(t, give)
    await assert.rejects(api.state(), (error) => {
      assert.ok(error instanceof Unreachable)
      assert.equal(error.message, UNREACHABLE)
      assert.match((error.cause as Error).message, /Failed to fetch|Load failed|Timed out/)
      return true
    })
  })

test('an error of the server keeps its text', async (t) => {
  answer(t, () => Response.json({ error: { code: 'internal', message: 'The disk is full' } }, { status: 500 }))
  await assert.rejects(api.state(), (error) => error instanceof Failure && error.message === 'The disk is full')
})

test('an interrupted error still tells its status', async (t) => {
  answer(t, () => new Response(brokenBody(new TypeError('Load failed')), { status: 502 }))
  await assert.rejects(api.state(), (error) => error instanceof Failure && error.status === 502)
})

test('an answer without JSON did arrive', async (t) => {
  answer(t, () => new Response('<!doctype html>'))
  await assert.rejects(api.state(), SyntaxError)
})

test('the push list has the same time limit as the board', async (t) => {
  const timeout = t.mock.method(AbortSignal, 'timeout', () => new AbortController().signal)
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({}))
  await api.state()
  await api.push()
  assert.deepEqual(timeout.mock.calls.map((call) => call.arguments[0]), [30_000, 30_000])
  assert.equal(fetch.mock.calls[1].arguments[1]?.signal, timeout.mock.calls[1].result)
})
