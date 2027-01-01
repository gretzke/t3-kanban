import assert from 'node:assert/strict'
import { test } from 'node:test'
import { appLink, draftLink, isWebLink, outsideLink } from '../web/links.ts'

const THREAD = 'https://app.t3.codes/threads/env-1/mcp%3Alaunch%3A1'

test('chat controls accept only HTTP and HTTPS links', () => {
  for (const link of [THREAD, 'HTTP://example.org']) assert.ok(isWebLink(link))
  for (const link of [null, undefined, '', '/thread', 'javascript:alert(1)']) assert.ok(!isWebLink(link))
})

test('a thread link becomes a link of the app with the same path', () => {
  assert.equal(appLink(THREAD), 't3code://threads/env-1/mcp%3Alaunch%3A1')
  assert.equal(appLink('https://app.t3.codes/threads/a:b/100%25%2Fc'), 't3code://threads/a:b/100%25%2Fc')
})

test('other links do not become links of the app', () => {
  for (const link of [
    'http://app.t3.codes/threads/a/b',
    'https://app.t3.codes:8443/threads/a/b',
    'https://me@app.t3.codes/threads/a/b',
    'https://t3.codes/threads/a/b',
    'https://app.t3.codes.example.org/threads/a/b',
    'https://example.org/https://app.t3.codes/threads/a/b',
    'https://app.t3.codes/',
    'https://app.t3.codes/threads/a',
    'https://app.t3.codes/threads/a/',
    'https://app.t3.codes/threads//b',
    'https://app.t3.codes/threads/a/b/c',
    'https://app.t3.codes/threads/a/../b',
    'https://app.t3.codes/threads/a/%2e%2e',
    'https://app.t3.codes/x/threads/a/b',
    'https://app.t3.codes/settings/a/b',
    'https://app.t3.codes/threads/a/b?c',
    'https://app.t3.codes/threads/a/b#c',
    't3code://threads/a/b',
    'javascript:alert(1)',
    'threads/a/b',
  ])
    assert.equal(appLink(link), null, link)
})

const mac = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15'

test('only a Mac opens the app, all other devices open the web link in a new tab', () => {
  assert.deepEqual(outsideLink(THREAD, { userAgent: mac, maxTouchPoints: 0 }), { href: appLink(THREAD) })
  const web = (href: string) => ({ href, target: '_blank', rel: 'noopener noreferrer' })
  const other = 'https://example.org/'
  assert.deepEqual(outsideLink(other, { userAgent: mac, maxTouchPoints: 0 }), web(other))
  for (const [userAgent, maxTouchPoints] of [
    [mac, 5],
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)', 5],
    ['Mozilla/5.0 (iPad; CPU OS 12_0 like Mac OS X)', 5],
    ['Mozilla/5.0 (Linux; Android 15; Pixel 8)', 5],
    ['Mozilla/5.0 (Windows NT 10.0; Win64; x64)', 0],
    ['Mozilla/5.0 (X11; Linux x86_64)', 0],
  ] as const)
    assert.deepEqual(outsideLink(THREAD, { userAgent, maxTouchPoints }), web(THREAD), userAgent)
})

test('the draft of a message goes into the link of a thread, in the app and on the web', () => {
  const text = 'I want to chat about Q-29: '
  const start = (userAgent: string, maxTouchPoints: number) => {
    const { href, ...rest } = draftLink(THREAD, text, { userAgent, maxTouchPoints })
    const [address, query] = href.split('?')
    assert.deepEqual([...new URLSearchParams(query)], [['prompt', text]])
    return { address, query, ...rest }
  }
  const query = 'prompt=I%20want%20to%20chat%20about%20Q-29%3A%20'
  assert.deepEqual(start(mac, 0), { address: appLink(THREAD), query })
  const web = { address: THREAD, query, target: '_blank', rel: 'noopener noreferrer' }
  assert.deepEqual(start(mac, 5), web)
  assert.deepEqual(start('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)', 5), web)
  assert.deepEqual(start('Mozilla/5.0 (Windows NT 10.0; Win64; x64)', 0), web)
})

test('a link that is not one of a thread gets no draft', () => {
  const device = { userAgent: mac, maxTouchPoints: 0 }
  for (const link of ['https://example.org/', THREAD + '?prompt=x', 'https://app.t3.codes/threads/a'])
    assert.deepEqual(draftLink(link, 'Text', device), outsideLink(link, device))
})
