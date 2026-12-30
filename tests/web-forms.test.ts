import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Media, TicketDetail } from '../src/shared/types.ts'
import { Failure } from '../web/api.ts'
import {
  availableProject,
  commentDraft,
  createRequest,
  draft,
  editBaseline,
  mergeTags,
  needsExactRetry,
  recentFiles,
  sameIntent,
  saveEdit,
  textChanges,
} from '../web/forms.ts'

const original = { title: 'Old', description: 'Original text', tags: ['red', 'blue'] }

test('ambiguous submissions lock the exact request, rejected ones stay editable', () => {
  assert.equal(needsExactRetry(new TypeError('Network interruption')), true)
  for (const status of [500, 502, 503]) assert.equal(needsExactRetry(new Failure(status)), true)
  for (const status of [400, 403, 409, 413]) assert.equal(needsExactRetry(new Failure(status)), false)
  const data = { ...draft('A', null), ...original }
  const { clientId, title, projectId } = data
  const retry = { clientId, title, projectId, mediaIds: ['photo'] }
  const saved = JSON.stringify({ ...data, retry })
  assert.equal(draft('B', saved).clientId, clientId)
  assert.deepEqual(draft('B', saved).retry, retry)
  const comment = { clientId, body: 'My comment', mediaIds: ['clip'] }
  assert.equal(commentDraft(JSON.stringify({ clientId, files: [], retry: comment })).clientId, clientId)
  assert.deepEqual(commentDraft(JSON.stringify({ clientId, files: [], retry: comment })).retry, comment)
  assert.equal(sameIntent(saved, clientId), true)
  assert.equal(sameIntent(saved, draft('B', null).clientId), false)
  assert.equal(sameIntent(null, clientId), false)
})

test('a draft keeps its priority, and one without or with an unknown priority gets medium', () => {
  const data = draft('A', null)
  assert.equal(data.priority, 'medium')
  const { priority: _, ...old } = data
  assert.equal(draft('A', JSON.stringify(old)).priority, 'medium')
  assert.equal(draft('A', JSON.stringify({ ...data, priority: 'asap' })).priority, 'medium')
  const saved = draft('A', JSON.stringify({ ...data, title: 'Crash', priority: 'urgent' }))
  assert.equal(saved.priority, 'urgent')
  const intent = createRequest(saved, 'A', undefined, [], false)
  assert.ok('request' in intent)
  assert.equal(intent.request.priority, 'urgent')
})

test('editable comments restore with a separate id in each tab', () => {
  const saved = JSON.stringify({ clientId: 'original', files: [], body: 'Draft' })
  const first = commentDraft(saved)
  assert.equal(first.body, 'Draft')
  assert.notEqual(first.clientId, 'original')
  assert.notEqual(first.clientId, commentDraft(saved).clientId)
})

test('only a definitive rejection can unlock a previously ambiguous request', () => {
  for (const status of [400, 404, 409, 413]) assert.equal(needsExactRetry(new Failure(status), true), false)
  for (const status of [401, 403, 422, 429]) {
    assert.equal(needsExactRetry(new Failure(status), true), true)
    assert.equal(needsExactRetry(new Failure(status)), false)
  }
  assert.equal(needsExactRetry(new Failure(503), true), true)
  assert.equal(needsExactRetry(new TypeError('Offline'), true), true)
})

test('an unavailable project requires an explicit choice', () => {
  const projects = [
    { id: 'one', hidden: false },
    { id: 'two', hidden: true },
  ]
  assert.equal(availableProject('one', projects), 'one')
  assert.equal(availableProject('two', projects), '')
  assert.equal(availableProject('gone', projects), '')
})

test('restoring an upload at the 24-hour boundary keeps only unexpired files', () => {
  const now = Date.now()
  const files = [0, 1, 24, 25].map((h) => ({ id: String(h), createdAt: new Date(now - h * 3600000).toISOString() }))
  assert.deepEqual(recentFiles(files as Media[], now), files.slice(0, 2))
  const saved = JSON.stringify({ ...draft('A', null), files })
  assert.deepEqual(draft('A', saved).files, files.slice(0, 2))
  assert.deepEqual(commentDraft(saved).files, files.slice(0, 2))
})

test('merge tag changes without losing additions or resurrecting removals from the server', () => {
  assert.deepEqual(mergeTags(['a', 'b'], ['b', 'c'], ['a', 'd']), ['d', 'c'])
  assert.deepEqual(mergeTags(['a'], ['a', 'b'], ['a', 'b']), ['a', 'b'])
  assert.deepEqual(mergeTags(['#New Tag'], [], ['new-tag', 'remote']), ['remote'])
  assert.deepEqual(mergeTags([], ['#New Tag'], ['new-tag']), ['new-tag'])
})

test('confirm only differing concurrent edits to the same field', () => {
  const local = { ...original, title: 'Mine' }
  const live = { ...original, title: 'Theirs', description: 'Their description' }
  assert.deepEqual(textChanges(original, local, live), { patch: { title: 'Mine' }, conflicts: ['title'] })
  assert.deepEqual(textChanges(original, local, local), { patch: {}, conflicts: [] })
  assert.deepEqual(textChanges(original, { ...local, description: 'Local' }, live).conflicts, ['title', 'description'])
})

const never = async (): Promise<never> => assert.fail('unexpected write')
const unusedWrites = { edit: never, tags: never, attach: never }

test('declining a conflict does not save other steps', async () => {
  const base = editBaseline(original)
  const live = { ...original, title: 'Remote' } as TicketDetail
  const client = { ticket: async () => live, ...unusedWrites }
  const local = { ...draft('A', null), ...original, title: 'My title', tags: ['new'] }
  assert.equal(await saveEdit('A-1', base, local, [], () => false, client), false)
  assert.deepEqual(base, original)
})

test('a partial save advances each baseline and skips files already attached', async () => {
  const base = editBaseline(original)
  const files = [{ id: 'photo' }, { id: 'video' }] as Media[]
  const live = { ...original, tags: ['red', 'blue', 'remote'], media: [files[0]] } as TicketDetail
  const calls: string[] = []
  let rejectTags = true
  const client = {
    ticket: async () => live,
    edit: async (_: string, patch: { title?: string }) => {
      calls.push('edit ' + patch.title)
      Object.assign(live, patch)
      return live
    },
    tags: async (_: string, tags: string[]) => {
      calls.push('tags ' + tags.join(','))
      if (rejectTags) throw new Error('tags failed')
      live.tags = tags
      return live
    },
    attach: async (_: string, ids: string[]) => {
      calls.push('attach ' + ids.join(','))
      live.media = files
      throw new Error('reply lost')
    },
  }
  const data = { ...draft('A', null), ...original, title: 'Updated', tags: ['red', 'local'] }
  const save = () => saveEdit('A-1', base, data, files, () => assert.fail('no conflict'), client)
  await assert.rejects(save(), /tags failed/)
  assert.equal(base.title, 'Updated')
  assert.deepEqual(base.tags, original.tags)
  rejectTags = false
  await assert.rejects(save(), /reply lost/)
  assert.deepEqual(base.tags, data.tags)
  data.title = 'Old'
  await save()
  assert.deepEqual(calls, [
    'edit Updated',
    'tags red,remote,local',
    'tags red,remote,local',
    'attach video',
    'edit Old',
  ])
})

test('reverting a lost PATCH compares against the live write and still detects a third value', async () => {
  const base = editBaseline(original)
  const data = { ...draft('A', null), ...original, title: 'Attempt', description: 'Edited' }
  let live = { ...original, media: [] } as unknown as TicketDetail
  const client = {
    ...unusedWrites,
    ticket: async () => live,
    edit: async (_: string, patch: { title?: string; description?: string }) => {
      live = { ...live, ...patch }
      if (live.title === 'Attempt') throw new TypeError('reply lost')
      return live
    },
  }
  const save = () => saveEdit('A-1', base, data, [], () => assert.fail('own change'), client)
  await assert.rejects(save(), /reply lost/)
  data.title = original.title
  data.description = 'Another edit'
  assert.deepEqual(textChanges(base, data, { ...live, title: 'Another tab' }).conflicts, ['title'])
  await save()
  assert.equal(live.title, original.title)
  assert.equal(live.description, data.description)
  assert.equal(base.uncertainText, undefined)
})

test('reverting a lost tag PUT restores only the touched memberships', async () => {
  const base = editBaseline(original)
  let live = { ...original, tags: ['red', 'blue', 'remote'], media: [] } as unknown as TicketDetail
  const data = { ...draft('A', null), ...original, tags: ['blue', '#New Tag'] }
  const client = {
    ...unusedWrites,
    ticket: async () => live,
    tags: async (_: string, tags: string[]) => {
      if (tags.includes('#New Tag')) {
        live = { ...live, tags: ['blue', 'new-tag', 'remote'] }
        throw new Failure(502)
      }
      live = { ...live, tags }
      return live
    },
  }
  const save = () => saveEdit('A-1', base, data, [], () => assert.fail('no conflict'), client)
  await assert.rejects(save(), Failure)
  live.tags = ['new-tag', 'remote', 'other']
  data.tags = original.tags
  await save()
  assert.deepEqual(live.tags, ['remote', 'other', 'red'])
  assert.equal(base.uncertainTags, undefined)
})
