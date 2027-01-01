import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Project } from '../src/shared/types.ts'
import { openPage, settle } from './fake-page.ts'

for (const part of [undefined, 3])
  test('reload keeps the chosen ' + (part ? 'sub-project' : 'project'), async (t) => {
    const page = await openPage(t, '/')
    page.state.selectProject('demo', part)
    await settle()
    const state = await page.reload()
    assert.equal(state.project.value, 'demo')
    assert.equal(state.subProject.value?.id, part)
    assert.deepEqual(page.opened(), ['projects/demo/opened'])
  })

const part = '/b/DEMO/3-web-app'
const ticket = '/t/DEMO-1'

test('each board choice adds one step and only choices count as opened', async (t) => {
  const { state, opened, scrolls } = await openPage(t, '/')
  state.selectProject('demo')
  state.selectProject('demo', 3)
  state.selectProject('demo', 3)
  assert.equal(history.length, 3)
  assert.deepEqual(scrolls, [[0, 0], [0, 0], [0, 0]])
  for (const [direction, expected] of [
    ['back', '/b/DEMO'], ['back', '/'], ['forward', '/b/DEMO'], ['forward', part],
  ] as const) {
    history[direction]()
    await settle()
    assert.equal(location.pathname, expected)
    assert.equal(state.path.value, expected)
    assert.equal(state.boardRoute.value, expected)
    assert.equal(state.project.value, expected === '/' ? '' : 'demo')
    assert.equal(state.subProject.value?.id, expected === part ? 3 : undefined)
  }
  assert.deepEqual(opened(), Array(3).fill('projects/demo/opened'))
})

test('Back after reloading a ticket returns to its source board, even for a ticket in another project', async (t) => {
  const page = await openPage(t, '/b/OTHER')
  page.state.go(ticket)
  await settle()
  const state = await page.reload()
  assert.equal(state.project.value, 'other')
  assert.equal(state.boardRoute.value, '/b/OTHER')
  state.back(state.boardOf(state.ticket.value!))
  await settle()
  assert.equal(location.pathname, '/b/OTHER')
  assert.deepEqual(page.opened(), [])
})

for (const origin of ['/', '/b/DEMO', part])
  test('a question remembers ' + origin + ' on Back, Forward and reload', async (t) => {
    const page = await openPage(t, origin)
    const { state } = page
    const question = '/q/DEMO-Q1'
    state.go(question)
    state.selectProject('other')
    await settle()
    assert.equal(state.boardRoute.value, '/b/OTHER')
    for (const [direction, path, board] of [
      ['back', question, origin],
      ['back', origin, origin],
      ['forward', question, origin],
      ['forward', '/b/OTHER', '/b/OTHER'],
      ['back', question, origin],
    ] as const) {
      history[direction]()
      await settle()
      assert.equal(state.path.value, path)
      assert.equal(state.boardRoute.value, board)
    }
    assert.equal((await page.reload()).boardRoute.value, origin)
  })

for (const [origin, detail] of [[ticket, '/t/DEMO-2'], [ticket, '/d/D-1'], ['/archive', ticket]])
  test('reload at ' + detail + ' from ' + origin + ' has no selected board', async (t) => {
    const page = await openPage(t, part)
    page.state.go(origin)
    page.state.go(detail)
    await settle()
    assert.equal(page.state.boardRoute.value, part)
    const state = await page.reload()
    assert.equal(state.project.value, '')
    assert.equal(state.path.value, detail)
  })

for (const [route, canonical] of [
  ['/b/demo', '/b/DEMO'], ['/b/DEMO/3-old', part], ['/b/DEMO/4-web-app', '/b/DEMO'],
  ['/b/UNKNOWN', '/'], ['/b/HIDDEN', '/'], ['/b', '/'], ['/b/%E0%A4', '/'],
])
  test(route + ' resolves to ' + canonical + ' without another entry', async (t) => {
    const { state, opened } = await openPage(t, route)
    assert.equal(state.project.value, canonical === '/' ? '' : 'demo')
    assert.equal(state.path.value, canonical)
    assert.equal(location.pathname, canonical)
    assert.equal(history.length, 1)
    assert.equal(state.message.value, '')
    assert.deepEqual(opened(), [])
  })

test('a live rename keeps the tag and focus, a deletion clears them, and open tickets keep a hidden project', async (t) => {
  const { state, server, scrolls } = await openPage(t, part)
  const demo = server.projects[0]
  const item = { projectId: 'demo', subProject: { id: 3 } }
  state.tag.value = 'ui'
  state.focusChat.value = true
  demo.hidden = true
  demo.subProjects[0].name = 'New'
  await state.refresh({ topics: ['projects'] })
  assert.equal(state.subProject.value?.id, 3)
  assert.equal(state.boardOf(item), '/b/DEMO/3-new')
  assert.equal(location.pathname, '/b/DEMO/3-new')
  assert.deepEqual([state.tag.value, state.focusChat.value], ['ui', true])
  demo.subProjects.length = 0
  await state.refresh({ topics: ['projects'] })
  assert.equal(state.boardOf(item), '/b/DEMO')
  assert.equal(location.pathname, '/b/DEMO')
  assert.deepEqual([state.tag.value, state.focusChat.value], ['', false])
  assert.equal(history.length, 1)
  assert.deepEqual(scrolls, [])
})

for (const onTicket of [false, true])
  test('live updates on ' + (onTicket ? 'a ticket' : 'a board') + ' follow the last visible area', async (t) => {
    const { state, server, storage } = await openPage(t, '/b/OTHER', { standalone: 'media' })
    const other = server.projects[1]
    other.subProjects.push({ id: 5, name: 'Old' })
    await state.refresh({ topics: ['projects'] })
    const initial = '/b/OTHER/5-old'
    state.go(initial)
    if (onTicket) state.go(ticket)
    await settle()
    const { length, state: entry } = history
    for (const expected of ['/b/OTHER/5-new', '/']) {
      other.subProjects[0].name = 'New'
      other.hidden = expected === '/'
      await state.refresh({ topics: ['projects'] })
      assert.equal(state.boardRoute.value, expected)
      assert.equal(state.path.value, onTicket ? ticket : expected)
      assert.equal(location.pathname, state.path.value)
      assert.equal(history.length, length)
      assert.deepEqual(history.state, entry)
      assert.equal(storage.get('last-board'), onTicket ? initial : expected)
    }
    assert.equal(state.boardOf({ projectId: 'other' }), '/')
  })

for (const standalone of ['media', 'navigator'] as const)
  test('home screen start via ' + standalone + ' replaces the overview before the first load', async (t) => {
    const { paths, opened, state, storage } = await openPage(t, '/', { standalone, last: part })
    assert.deepEqual(paths, [part])
    assert.equal(location.pathname, part)
    assert.equal(history.length, 1)
    assert.deepEqual(opened(), [])
    state.selectProject('')
    assert.equal(storage.get('last-board'), '/')
  })

for (const last of [undefined, '/', 'https://x', '//x', '/t/A-1'])
  test('the home screen shows the overview with last board ' + last, async (t) => {
    const { paths } = await openPage(t, '/', { standalone: 'media', last })
    assert.deepEqual(paths, ['/'])
  })

for (const route of [ticket, '/q/DEMO-Q1', '/b/OTHER', '/'])
  test('an explicit link to ' + route + ' takes precedence', async (t) => {
    const standalone = route === '/' ? undefined : 'media'
    const { paths, storage, opened } = await openPage(t, route, { standalone, last: part })
    assert.deepEqual(paths, [route])
    assert.equal(storage.get('last-board'), route === '/b/OTHER' ? route : part)
    assert.deepEqual(opened(), [])
  })

for (const [navigation, expected] of [['reload', part], ['back_forward', '/']] as const)
  test('home screen app at / opens ' + expected + ' on ' + navigation, async (t) => {
    const { paths } = await openPage(t, '/', { standalone: 'media', navigation, last: part })
    assert.deepEqual(paths, [expected])
    assert.equal(history.length, 1)
  })

test('blocked storage does not prevent startup or a choice', async (t) => {
  const { state } = await openPage(t, '/', { standalone: 'media', blocked: true, last: part })
  assert.equal(state.path.value, '/')
  state.selectProject('demo')
  await settle()
  assert.equal(state.message.value, '')
  assert.equal(state.path.value, '/b/DEMO')
})

test('a failed start leaves the last board in storage', async (t) => {
  const { storage, state } = await openPage(t, '/b/OTHER', { standalone: 'media', last: part, isDown: true })
  assert.equal(state.board.value, null)
  assert.equal(storage.get('last-board'), part)
})

test('only a change of board clears the tag on Back, and the search stays', async (t) => {
  const { state } = await openPage(t, '/b/DEMO')
  state.boardSearch.value = 'audio'
  state.tag.value = 'ui'
  state.selectProject('demo', 3)
  assert.equal(state.tag.value, '')
  state.tag.value = 'app'
  state.go(ticket)
  await settle()
  history.back()
  await settle()
  assert.equal(state.path.value, part)
  assert.equal(state.tag.value, 'app')
  history.back()
  await settle()
  assert.equal(state.path.value, '/b/DEMO')
  assert.equal(state.tag.value, '')
  assert.equal(state.boardSearch.value, 'audio')
})

for (const direct of [true, false])
  test('delete a ticket ' + (direct ? 'from a direct link' : 'opened from a board'), async (t) => {
    const { state, server } = await openPage(t, direct ? ticket : '/')
    if (!direct) {
      state.selectProject('other')
      state.go(ticket)
      await settle()
    }
    state.removeTicket(state.ticket.value!)
    await settle()
    assert.deepEqual(server.requests.filter((r) => r.method === 'DELETE'), [{ method: 'DELETE', path: 'tickets/DEMO-1' }])
    assert.equal(location.pathname, direct ? '/b/DEMO' : '/b/OTHER')
    assert.equal(state.ticket.value, null)
    assert.deepEqual(state.board.value?.tickets, [])
    assert.equal(state.message.value, '')
    if (direct) assert.equal(history.length, 1)
    else {
      history.back()
      await settle()
      assert.equal(location.pathname, '/')
      history.forward()
      await settle()
      assert.equal(location.pathname, '/b/OTHER')
      const seen: string[] = []
      const stop = state.ticket.subscribe((item) => { if (item) seen.push(item.key) })
      history.forward()
      await settle()
      stop()
      assert.equal(location.pathname, ticket)
      assert.deepEqual(seen, [])
      assert.equal(state.ticket.value, null)
      assert.equal(state.message.value, 'Ticket DEMO-1 does not exist')
    }
  })

test('board paths round trip through a URL and only the number identifies the sub-project', async () => {
  const { areaAt, boardPath, isBoard } = await import('../web/logic.ts')
  assert.equal(boardPath(), '/')
  assert.deepEqual([undefined, '/', '/b', '/b/DEMO', '/beta', '/q'].map(isBoard), [false, true, true, true, false, false])
  for (const [name, slug] of [
    ['Web app', '-web-app'], ['Übersicht', '-ubersicht'], ['v1.2 / API', '-v1-2-api'],
    ['日本語', '-' + encodeURIComponent('日本語')], ['???', ''], ['100%', '-100'],
  ]) {
    const sub = { id: 3, name }
    const project = { id: 'demo', prefix: 'DEMO', subProjects: [sub] } as Project
    const path = boardPath(project, sub)
    assert.equal(path, '/b/DEMO/3' + slug)
    assert.equal(new URL(path, 'http://x').pathname, path)
    assert.ok(!path.includes('.'))
    assert.deepEqual(areaAt(path, [project]), { projectId: 'demo', subProjectId: 3 })
    assert.deepEqual(areaAt('/b/demo/3-old/extra', [project]), { projectId: 'demo', subProjectId: 3 })
    assert.deepEqual(areaAt('/b/DEMO/3x', [project]), { projectId: 'demo' })
  }
})
