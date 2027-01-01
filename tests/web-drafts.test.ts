import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { HUMAN, type App } from '../src/server/app.ts'
import { loadConfig } from '../src/server/config.ts'
import { openDatabase } from '../src/server/db.ts'
import { deleteDraft, getDraft, listDrafts, saveDraft } from '../src/server/drafts.ts'
import { AppError } from '../src/server/errors.ts'
import { createTicket } from '../src/server/tickets.ts'
import type { Draft, DraftContent, Media } from '../src/shared/types.ts'
import { api, Failure, Unreachable } from '../web/api.ts'
import { createDraftSync, isLost, NoticeShown, type DraftEffects, type DraftSync } from '../web/draft-sync.ts'
import { blankContent } from '../web/forms.ts'
import { temporaryFolder } from './harness.ts'

const CHANGED = 'This draft changed on another device'
const DELETED = 'This draft was deleted'
const SEPARATE = '. Your text is now a separate draft.'
const STATUS: Record<string, number> = { bad_request: 400, conflict: 409, draft_conflict: 409 }

/** What happens to a request: it never arrives, its answer gets lost, a status, or a wait before or after the server. */
type Fate = 'offline' | 'lost' | number | { before: Promise<unknown> } | { after: Promise<unknown> }

const settle = async () => {
  for (let round = 0; round < 12; round++) await new Promise((resolve) => setImmediate(resolve))
}

class FakeStorage {
  readonly entries = new Map<string, string>()
  isFull = false
  get length() {
    return this.entries.size
  }
  key(index: number) {
    return [...this.entries.keys()][index] ?? null
  }
  getItem(name: string) {
    return this.entries.get(name) ?? null
  }
  setItem(name: string, value: string) {
    if (this.isFull) throw new Error('QuotaExceededError')
    this.entries.set(name, value)
  }
  removeItem(name: string) {
    this.entries.delete(name)
  }
}

/** The server with its real rules, and one clock for all devices. */
async function openWorld(t: TestContext) {
  const home = temporaryFolder(t, async () => db.close())
  const db = await openDatabase(home)
  db.run("INSERT INTO projects (id, title, root, prefix, updated_at) VALUES ('demo', 'Demo', '/tmp/demo', 'DEMO', '')")
  const app = { home, config: loadConfig(home).config, db, log: () => {} } as unknown as App
  let time = 0
  let timers: { at: number; run: () => void }[] = []
  let files = 0

  function device({ hasLocks = true } = {}) {
    const storage = new FakeStorage()
    const locks = new Set<string>()
    let waiting: (() => void)[] = []
    function free(name: string) {
      locks.delete(name)
      waiting.forEach((resolve) => resolve())
      waiting = []
    }
    const net = { fates: [] as Fate[], isOffline: false }

    /** The arguments are what the form has at the moment of the send, however late they arrive. */
    async function call<T, A extends unknown[]>(run: (...args: A) => T, ...now: A): Promise<T> {
      const args = structuredClone(now)
      const fate = net.isOffline ? 'offline' : net.fates.shift()
      if (fate === 'offline') throw new TypeError('Failed to fetch')
      if (typeof fate === 'number') throw new Failure(fate, { error: { code: 'internal', message: 'Refused' } })
      if (typeof fate === 'object' && 'before' in fate) await fate.before
      let result: T
      try {
        result = structuredClone(run(...args))
      } catch (error) {
        const { code, message } = error as AppError
        throw new Failure(STATUS[code] ?? 500, { error: { code, message } })
      }
      if (typeof fate === 'object' && 'after' in fate) await fate.after
      if (fate === 'lost') throw new TypeError('Failed to fetch')
      return result
    }

    function page() {
      let isGone = false
      const held = new Set<string>()
      const alive = <T>(answer: Promise<T>) =>
        new Promise<T>((resolve, reject) => {
          answer.then(
            (value) => isGone || resolve(value),
            (error) => isGone || reject(error),
          )
        })
      const effects: DraftEffects = {
        api: {
          draft: (id) => alive(call(() => getDraft(app, HUMAN, id))),
          saveDraft: (id, body) => alive(call((sent) => saveDraft(app, HUMAN, id, sent), body)),
          deleteDraft: (...args) => alive(call((...sent) => deleteDraft(app, HUMAN, ...sent), ...args)),
        },
        storage,
        lock: !hasLocks
          ? undefined
          : async (name, waitMs) => {
              const end = time + waitMs
              while (locks.has(name)) {
                if (time >= end) return null
                await new Promise<void>((resolve) => {
                  timers.push({ at: end, run: resolve })
                  waiting.push(resolve)
                })
              }
              locks.add(name)
              held.add(name)
              return () => {
                held.delete(name)
                free(name)
              }
            },
        later: (run, ms) => {
          const timer = { at: time + ms, run: () => isGone || run() }
          timers.push(timer)
          return () => (timers = timers.filter((other) => other !== timer))
        },
        now: () => time,
        id: () => crypto.randomUUID(),
      }
      const sync = createDraftSync(effects)
      const problems: string[] = []

      function form() {
        let current: DraftSync
        const view = {
          show: () => {},
          moved: (id: string | null) => void (form.address = id),
          notice: (text: string) => void (form.notice = text),
          problem: (text: string) => void form.problems.push(text),
        }
        const form = {
          address: null as string | null,
          notice: '',
          problems: [] as string[],
          start(content: Partial<DraftContent> = {}) {
            current = sync.start({ ...blankContent('demo'), ...content }, view)
            return form
          },
          async open(id: string) {
            current = await sync.open(id, view)
            form.address = id
            return form
          },
          get sync() {
            return current
          },
          get text() {
            return current.content.description
          },
          type(description: string) {
            current.edit({ ...current.content, description }, current.files)
          },
          attach(...added: Media[]) {
            current.edit(current.content, [...current.files, ...added])
          },
          detach(file: Media) {
            current.edit(
              current.content,
              current.files.filter(({ id }) => id !== file.id),
            )
          },
          create: () =>
            current.create((draft) =>
              alive(
                call((sent) => createTicket(app, HUMAN, sent), {
                  ...current.content,
                  clientId: form.address,
                  title: 'Bread',
                  mediaIds: current.files.map((file) => file.id),
                  status: 'backlog' as const,
                  claim: false,
                  draft,
                }),
              ),
            ),
        }
        return form
      }
      return {
        form,
        problems,
        recover: () => sync.recover((text) => problems.push(text)),
        importOld: () => sync.importOld(),
        remove: (id: string, version: number) => sync.remove(id, version),
        remote: (list: Draft[]) => sync.remote(list),
        /** The browser ends the page. Its locks are free, and no answer arrives. */
        leave() {
          isGone = true
          for (const name of held) free(name)
        },
      }
    }
    return { page, net, storage, entries: () => [...storage.entries.keys()] }
  }

  return {
    app,
    device,
    drafts: () => listDrafts(app, HUMAN),
    texts: () => listDrafts(app, HUMAN).map((draft) => draft.description).sort(),
    tickets: () => db.all<{ description: string }>('SELECT description FROM tickets').map((row) => row.description),
    /** Another device writes. */
    change(id: string, description: string, fields: object = {}): Draft {
      const { files, version, updatedAt: _, id: __, ...content } = getDraft(app, HUMAN, id)
      const mediaIds = files.map((file) => file.id)
      return saveDraft(app, HUMAN, id, { ...content, mediaIds, description, baseVersion: version, writer: crypto.randomUUID(), seq: 1, ...fields })
    },
    remove: (id: string) => deleteDraft(app, HUMAN, id, getDraft(app, HUMAN, id).version, crypto.randomUUID(), 1),
    makeTicket(draft?: { id: string; version: number }, clientId: string = crypto.randomUUID()) {
      const base = { projectId: 'demo', title: 'Made elsewhere', description: '', tags: [], mediaIds: [], claim: false }
      return createTicket(app, HUMAN, { ...base, clientId, status: 'backlog', draft })
    },
    upload(name: string): Media {
      const id = (++files).toString(16).padStart(32, '0')
      db.run(
        `INSERT INTO media (id, name, file_name, mime, size, created_by, preview, created_at)
         VALUES (?, ?, ?, 'image/png', 1, 'human', 'none', '')`,
        id,
        name,
        name,
      )
      return { id, name } as Media
    },
    async pass(ms: number) {
      const end = time + ms
      for (;;) {
        const next = timers.filter((timer) => timer.at <= end).sort((a, b) => a.at - b.at)[0]
        if (!next) break
        timers = timers.filter((timer) => timer !== next)
        time = next.at
        next.run()
        await settle()
      }
      time = end
      await settle()
    },
  }
}

test('an entry waits from the first key, and the save comes 800 ms after the last one or 5 s after the first', async (t) => {
  const world = await openWorld(t)
  const mac = world.device()
  const form = mac.page().form().start()
  assert.equal(form.address, null)
  form.type('F')
  const { address } = form
  assert.ok(address)
  assert.equal(mac.entries().length, 1)
  await world.pass(799)
  assert.deepEqual(world.texts(), [])
  await world.pass(1)
  assert.deepEqual(world.texts(), ['F'])
  assert.deepEqual(mac.entries(), [])
  let text = 'F'
  for (let index = 0; index < 9; index++) {
    form.type((text += 'l'))
    await world.pass(500)
  }
  form.type((text += 'l'))
  await world.pass(499)
  assert.deepEqual(world.texts(), ['F'])
  await world.pass(1)
  assert.deepEqual(world.texts(), [text])
  assert.equal(form.address, address)
  assert.equal(world.drafts()[0]!.id, address)
})

test('flush saves at once, and all fields come back', async (t) => {
  const world = await openWorld(t)
  const content: DraftContent = {
    title: 'Bread',
    description: 'Flour',
    projectId: 'gone',
    parentKey: 'DEMO-9',
    status: 'backlog',
    priority: 'high',
    startInput: '2030-01-04T09:00',
    tags: ['oven'],
    tagInput: 'sal',
  }
  const file = world.upload('oven.png')
  const form = world.device().page().form().start()
  form.sync.edit(content, [file])
  await form.sync.flush()
  const other = await world.device().page().form().open(form.address!)
  assert.deepEqual(other.sync.content, content)
  assert.deepEqual(other.sync.files.map(({ id }) => id), [file.id])
})

test('one request at a time, and an edit during a slow one goes out after it', async (t) => {
  const world = await openWorld(t)
  const mac = world.device()
  const form = mac.page().form().start()
  const gate = Promise.withResolvers<void>()
  mac.net.fates = [{ after: gate.promise }]
  form.type('a')
  await world.pass(800)
  form.type('ab')
  await world.pass(5000)
  form.type('abc')
  assert.deepEqual(world.texts(), ['a'])
  gate.resolve()
  await settle()
  assert.deepEqual(world.texts(), ['abc'])
  assert.equal(world.drafts()[0]!.version, 2)
  assert.deepEqual(mac.entries(), [])
})

for (const [name, first] of [['the first save', ''], ['a later save', 'Flour']] as const)
  test(`a lost answer of ${name}, followed by more text`, async (t) => {
    const world = await openWorld(t)
    const mac = world.device()
    const form = mac.page().form().start()
    if (first) form.type(first)
    await world.pass(800)
    mac.net.fates = ['lost', 'lost']
    form.type('Flour w')
    await world.pass(800)
    form.type('Flour wa')
    await world.pass(2000)
    form.type('Flour water')
    assert.equal(mac.entries().length, 1)
    await world.pass(5000)
    assert.deepEqual(world.texts(), ['Flour water'])
    assert.deepEqual([form.notice, form.problems, mac.entries()], ['', [], []])
  })

test('a lost answer of a delete, followed by more text', async (t) => {
  const world = await openWorld(t)
  const mac = world.device()
  const form = mac.page().form().start()
  form.type('Flour')
  await world.pass(800)
  const { address } = form
  mac.net.fates = ['lost']
  form.type('')
  await world.pass(800)
  form.type('Water')
  await world.pass(2000)
  assert.deepEqual(world.texts(), ['Water'])
  assert.notEqual(form.address, address)
  assert.equal(form.notice, '')
  assert.deepEqual(mac.entries(), [])
})

test('a form that is cleared after a lost first save deletes the draft', async (t) => {
  const world = await openWorld(t)
  const mac = world.device()
  const form = mac.page().form().start()
  mac.net.fates = ['lost']
  form.type('Flour')
  await world.pass(800)
  assert.deepEqual(world.texts(), ['Flour'])
  form.type('')
  await world.pass(2000)
  assert.deepEqual([world.texts(), mac.entries(), form.address], [[], [], null])
})

test('a save does not remove an entry that another page wrote', async (t) => {
  const world = await openWorld(t)
  const mac = world.device()
  const form = mac.page().form().start()
  const gate = Promise.withResolvers<void>()
  mac.net.fates = [{ after: gate.promise }]
  form.type('Flour')
  await world.pass(800)
  mac.storage.setItem(mac.entries()[0]!, 'other')
  gate.resolve()
  await settle()
  assert.equal(mac.entries().length, 1)
})

test('text that is typed while a delete is on its way becomes a new draft', async (t) => {
  const world = await openWorld(t)
  const mac = world.device()
  const form = mac.page().form().start()
  form.type('Flour')
  await world.pass(800)
  const { address } = form
  const gate = Promise.withResolvers<void>()
  mac.net.fates = [{ after: gate.promise }]
  form.type('')
  await world.pass(800)
  assert.deepEqual(world.texts(), [])
  form.type('Water')
  gate.resolve()
  await settle()
  assert.deepEqual(world.texts(), ['Water'])
  assert.notEqual(world.drafts()[0]!.id, address)
  assert.equal(form.address, world.drafts()[0]!.id)
  assert.equal(form.notice, '')
})

test('an empty form makes no draft and removes its draft', async (t) => {
  const world = await openWorld(t)
  const mac = world.device()
  const form = mac.page().form().start()
  form.sync.edit({ ...form.sync.content, priority: 'urgent', status: 'review' }, [])
  await world.pass(60_000)
  form.type('x')
  assert.ok(form.address)
  form.type(' ')
  assert.equal(form.address, null)
  await world.pass(60_000)
  assert.deepEqual([world.texts(), mac.entries()], [[], []])
  form.type('Flour')
  await world.pass(800)
  form.type('')
  await world.pass(800)
  assert.equal(form.address, null)
  assert.deepEqual([world.texts(), mac.entries()], [[], []])
})

test('without a connection it tries again after 2, 5, 15 and then each 30 seconds, and at once when it is back', async (t) => {
  const world = await openWorld(t)
  const mac = world.device()
  const form = mac.page().form().start()
  mac.net.fates = ['offline', 500, 503, 'offline', 'offline']
  form.type('Flour')
  await world.pass(800)
  for (const seconds of [2, 5, 15, 30]) {
    const left = mac.net.fates.length
    await world.pass(seconds * 1000 - 1)
    assert.equal(mac.net.fates.length, left)
    await world.pass(1)
    assert.equal(mac.net.fates.length, left - 1)
  }
  assert.equal(mac.entries().length, 1)
  form.sync.online()
  await settle()
  assert.deepEqual([world.texts(), mac.entries(), form.problems], [['Flour'], [], []])
})

test('a refused save shows its message once, keeps the entry, and the next edit tries again', async (t) => {
  const world = await openWorld(t)
  const mac = world.device()
  const form = mac.page().form().start()
  mac.net.fates = [413, 413]
  form.type('a')
  await world.pass(60_000)
  form.type('ab')
  await world.pass(60_000)
  assert.deepEqual(form.problems, ['Refused'])
  assert.equal(mac.entries().length, 1)
  form.type('abc')
  await world.pass(800)
  assert.deepEqual([world.texts(), mac.entries()], [['abc'], []])
})

test('a conflict keeps both texts and tells it', async (t) => {
  const world = await openWorld(t)
  const mac = world.device()
  const form = mac.page().form().start()
  form.type('Flour')
  await world.pass(800)
  const { address } = form
  world.change(address!, 'Flour on the phone')
  form.type('Flour on the Mac')
  await assert.rejects(form.sync.flush(), NoticeShown)
  assert.deepEqual(world.texts(), ['Flour on the Mac', 'Flour on the phone'])
  assert.equal(form.notice, CHANGED + SEPARATE)
  assert.notEqual(form.address, address)
  form.type('Flour on the Mac!')
  await form.sync.flush()
  assert.deepEqual(world.texts(), ['Flour on the Mac!', 'Flour on the phone'])
})

test('a form that was cleared takes the text of the other device', async (t) => {
  const world = await openWorld(t)
  const form = world.device().page().form().start()
  form.type('Flour')
  await world.pass(800)
  const { address } = form
  world.change(address!, 'Flour on the phone')
  form.type('')
  await world.pass(800)
  assert.deepEqual([form.text, form.address, form.notice], ['Flour on the phone', address, CHANGED])
  world.change(address!, 'More on the phone')
  form.sync.remote(world.drafts())
  assert.equal(form.text, 'More on the phone')
  assert.deepEqual(world.texts(), ['More on the phone'])
})

test('cleared and typed again here, while the other device has offline text', async (t) => {
  const world = await openWorld(t)
  const [mac, phone] = [world.device(), world.device()]
  const here = mac.page().form().start()
  here.type('Flour')
  await world.pass(800)
  const there = await phone.page().form().open(here.address!)
  phone.net.isOffline = true
  there.type('Flour on the phone')
  await world.pass(800)
  here.type('')
  await world.pass(800)
  here.type('Water')
  await world.pass(800)
  phone.net.isOffline = false
  there.sync.online()
  await settle()
  assert.deepEqual(world.texts(), ['Flour on the phone', 'Water'])
  assert.equal(there.notice, DELETED + SEPARATE)
  assert.deepEqual([...mac.entries(), ...phone.entries()], [])
})

test('files that were added or removed during a slow save stay as the user left them', async (t) => {
  const world = await openWorld(t)
  const mac = world.device()
  const form = mac.page().form().start()
  const [kept, removed, added] = [world.upload('a.png'), world.upload('b.png'), world.upload('c.png')]
  const gate = Promise.withResolvers<void>()
  mac.net.fates = [{ after: gate.promise }]
  form.attach(kept, removed)
  await world.pass(800)
  form.detach(removed)
  form.attach(added)
  gate.resolve()
  await settle()
  assert.deepEqual(form.sync.files.map(({ name }) => name), ['a.png', 'c.png'])
  assert.deepEqual(world.drafts()[0]!.files.map(({ name }) => name), ['a.png', 'c.png'])
  assert.equal(form.notice, '')
})

test('a file that the server lost leaves the form with a notice, also when nothing else is left', async (t) => {
  const world = await openWorld(t)
  const mac = world.device()
  const form = mac.page().form().start()
  form.attach({ id: 'f'.repeat(32), name: 'gone.png' } as Media, world.upload('kept.png'))
  form.type('Flour')
  await assert.rejects(form.sync.flush(), NoticeShown)
  assert.equal(form.notice, 'gone.png is no longer available.')
  assert.deepEqual(form.sync.files.map(({ name }) => name), ['kept.png'])
  const other = mac.page().form().start()
  other.attach({ id: 'e'.repeat(32), name: 'only.png' } as Media)
  await world.pass(800)
  assert.equal(other.notice, 'only.png is no longer available.')
  assert.equal(other.address, null)
  assert.deepEqual(world.texts(), ['Flour'])
})

test('news of another device: newer, older, other files, and a list from before the first save', async (t) => {
  const world = await openWorld(t)
  const form = world.device().page().form().start()
  const file = world.upload('oven.png')
  form.sync.remote([])
  form.type('Flour')
  form.attach(file)
  form.sync.remote([])
  await world.pass(800)
  const old = world.drafts()
  assert.equal(form.text, 'Flour')
  world.change(form.address!, 'Flour and water')
  const news = world.drafts()
  form.sync.remote(news)
  assert.equal(form.text, 'Flour and water')
  form.sync.remote(old)
  assert.equal(form.text, 'Flour and water')
  form.sync.remote([])
  await settle()
  assert.equal(form.text, 'Flour and water')
  form.sync.remote([{ ...news[0]!, files: [] }])
  assert.deepEqual(form.sync.files, [])
  assert.equal(form.notice, '')
  await world.pass(60_000)
  assert.equal(world.drafts()[0]!.version, 2)
})

test('news during unsaved text waits, and the save after that decides', async (t) => {
  const world = await openWorld(t)
  const form = world.device().page().form().start()
  form.type('Flour')
  await world.pass(800)
  form.type('Flour here')
  world.change(form.address!, 'Flour there')
  form.sync.remote(world.drafts())
  await settle()
  assert.equal(form.text, 'Flour here')
  await world.pass(800)
  assert.deepEqual(world.texts(), ['Flour here', 'Flour there'])
})

for (const [name, message] of [['deleted', DELETED], ['made a ticket', 'This draft is now DEMO-1']] as const) {
  test(`the other device ${name === 'deleted' ? 'deletes' : 'creates'} the open draft, without unsaved text`, async (t) => {
    const world = await openWorld(t)
    const form = world.device().page().form().start()
    form.type('Flour')
    await world.pass(800)
    if (name === 'deleted') world.remove(form.address!)
    else world.makeTicket({ id: form.address!, version: 1 })
    form.sync.remote(world.drafts())
    await settle()
    assert.deepEqual([form.text, form.address, form.notice], ['', null, message])
    form.type('Next')
    await world.pass(800)
    assert.deepEqual(world.texts(), ['Next'])
  })

  test(`the other device ${name === 'deleted' ? 'deletes' : 'creates'} the open draft, with unsaved text`, async (t) => {
    const world = await openWorld(t)
    const form = world.device().page().form().start()
    form.type('Flour')
    await world.pass(800)
    if (name === 'deleted') world.remove(form.address!)
    else world.makeTicket({ id: form.address!, version: 1 })
    form.type('Flour and water')
    form.sync.remote(world.drafts())
    await world.pass(800)
    assert.deepEqual([form.text, form.notice], ['Flour and water', message + SEPARATE])
    assert.deepEqual(world.texts(), ['Flour and water'])
  })
}

test('discard with a save on its way deletes the draft for good', async (t) => {
  const world = await openWorld(t)
  const mac = world.device()
  const page = mac.page()
  const form = page.form().start()
  const gate = Promise.withResolvers<void>()
  mac.net.fates = [{ after: gate.promise }]
  form.type('Flour')
  await world.pass(800)
  form.type('Flour and water')
  const discarded = form.sync.discard()
  gate.resolve()
  await discarded
  await page.recover()
  await world.pass(60_000)
  assert.deepEqual([world.texts(), mac.entries()], [[], []])
})

test('discard before the first save sends nothing, and discard without a connection deletes later', async (t) => {
  const world = await openWorld(t)
  const mac = world.device()
  const page = mac.page()
  const first = page.form().start()
  first.type('Flour')
  await first.sync.discard()
  assert.deepEqual([world.texts(), mac.entries()], [[], []])
  const second = page.form().start()
  second.type('Water')
  await world.pass(800)
  mac.net.isOffline = true
  await assert.rejects(second.sync.discard())
  mac.net.isOffline = false
  await page.recover()
  assert.deepEqual([world.texts(), mac.entries()], [[], []])
})

test('discard of a draft that another device changed keeps the other text and tells it', async (t) => {
  const world = await openWorld(t)
  const mac = world.device()
  const form = mac.page().form().start()
  form.type('Flour')
  await world.pass(800)
  world.change(form.address!, 'Flour on the phone')
  await assert.rejects(form.sync.discard(), { message: CHANGED })
  assert.deepEqual([world.texts(), mac.entries()], [['Flour on the phone'], []])
})

test('a closed form saves its last text, and a conflict of it changes no address and shows nothing', async (t) => {
  const world = await openWorld(t)
  const mac = world.device()
  const form = mac.page().form().start()
  form.type('Flour')
  form.sync.close()
  await settle()
  assert.deepEqual(world.texts(), ['Flour'])
  const { address } = form
  const again = await mac.page().form().open(address!)
  again.type('Flour here')
  world.change(address!, 'Flour there')
  again.sync.close()
  await settle()
  assert.deepEqual(world.texts(), ['Flour here', 'Flour there'])
  assert.deepEqual([again.address, again.notice, again.problems], [address, '', []])
  assert.deepEqual(mac.entries(), [])
})

test('a closed form without a connection leaves its entry, starts no timer, and the recovery saves it', async (t) => {
  const world = await openWorld(t)
  const mac = world.device()
  const page = mac.page()
  const form = page.form().start()
  mac.net.isOffline = true
  form.type('Flour')
  form.sync.close()
  await settle()
  mac.net.isOffline = false
  await world.pass(120_000)
  assert.deepEqual([world.texts(), mac.entries().length], [[], 1])
  await page.recover()
  assert.deepEqual([world.texts(), mac.entries(), page.problems], [['Flour'], [], []])
})

test('opening a draft whose closed form still saves continues with the last text', async (t) => {
  const world = await openWorld(t)
  const mac = world.device()
  const page = mac.page()
  const form = page.form().start()
  form.type('Flour')
  await world.pass(800)
  const gate = Promise.withResolvers<void>()
  mac.net.fates = [{ before: gate.promise }]
  form.type('Flour and water')
  form.sync.close()
  const again = await page.form().open(form.address!)
  assert.equal(again.text, 'Flour and water')
  again.type('Flour and water and salt')
  gate.resolve()
  await world.pass(800)
  assert.deepEqual([world.texts(), again.notice, mac.entries()], [['Flour and water and salt'], '', []])
})

test('opening a draft whose discard is on its way waits and tells that it is gone', async (t) => {
  const world = await openWorld(t)
  const mac = world.device()
  const page = mac.page()
  const form = page.form().start()
  form.type('Flour')
  await world.pass(800)
  const gate = Promise.withResolvers<void>()
  mac.net.fates = [{ before: gate.promise }]
  const discarded = form.sync.discard()
  const opened = page.form().open(form.address!)
  gate.resolve()
  await discarded
  await assert.rejects(opened, { message: DELETED })
})

for (const hasLocks of [true, false]) {
  test(`a reload at the address of a draft continues the entry, ${hasLocks ? 'with' : 'without'} locks`, async (t) => {
    const world = await openWorld(t)
    const mac = world.device({ hasLocks })
    const page = mac.page()
    const form = page.form().start()
    form.type('Flour')
    await world.pass(800)
    form.type('Flour and water')
    page.leave()
    const next = mac.page()
    const again = await next.form().open(form.address!)
    assert.equal(again.text, 'Flour and water')
    await next.recover()
    await world.pass(800)
    assert.deepEqual([world.texts(), again.notice, mac.entries()], [['Flour and water'], '', []])
  })

  test(`offline, a reload, then online: the text is there once, ${hasLocks ? 'with' : 'without'} locks`, async (t) => {
    const world = await openWorld(t)
    const mac = world.device({ hasLocks })
    const page = mac.page()
    mac.net.isOffline = true
    page.form().start().type('Flour')
    await world.pass(10_000)
    page.leave()
    const next = mac.page()
    await next.recover()
    assert.equal(mac.entries().length, 1)
    mac.net.isOffline = false
    await Promise.all([next.recover(), next.recover()])
    assert.deepEqual([world.texts(), mac.entries()], [['Flour'], []])
  })
}

test('a page that ended during its save is no conflict with itself', async (t) => {
  const world = await openWorld(t)
  const mac = world.device()
  const page = mac.page()
  const form = page.form().start()
  form.type('Flour')
  await world.pass(800)
  mac.net.fates = [{ after: new Promise(() => {}) }]
  form.type('Flour and')
  await world.pass(800)
  form.type('Flour and water')
  page.leave()
  await mac.page().recover()
  assert.deepEqual([world.texts(), mac.entries()], [['Flour and water'], []])
})

test('two pages: a recovery does not touch the entry of the other open form', async (t) => {
  const world = await openWorld(t)
  const mac = world.device()
  const form = mac.page().form().start()
  mac.net.isOffline = true
  form.type('Flour')
  await world.pass(800)
  mac.net.isOffline = false
  await mac.page().recover()
  assert.deepEqual(world.texts(), [])
  form.type('Flour and water')
  await form.sync.flush()
  await mac.page().recover()
  assert.deepEqual([world.texts(), form.notice, mac.entries()], [['Flour and water'], '', []])
})

test('two forms with the same draft in two tabs keep both texts', async (t) => {
  const world = await openWorld(t)
  const mac = world.device()
  const first = mac.page().form().start()
  first.type('Flour')
  await world.pass(800)
  const second = await mac.page().form().open(first.address!)
  first.type('Flour one')
  second.type('Flour two')
  await world.pass(800)
  assert.deepEqual(world.texts(), ['Flour one', 'Flour two'])
  assert.deepEqual([first.notice, second.notice], ['', CHANGED + SEPARATE])
  assert.deepEqual(mac.entries(), [])
})

test('a recovery with a conflict makes a separate draft, and a refused one shows its message once', async (t) => {
  const world = await openWorld(t)
  const mac = world.device()
  const page = mac.page()
  const form = page.form().start()
  form.type('Flour')
  await world.pass(800)
  mac.net.isOffline = true
  form.type('Flour here')
  page.leave()
  world.change(form.address!, 'Flour there')
  mac.net.isOffline = false
  mac.net.fates = [413]
  const next = mac.page()
  await next.recover()
  mac.net.fates = [413]
  await next.recover()
  assert.deepEqual([next.problems, mac.entries().length], [['Refused'], 1])
  await next.recover()
  assert.deepEqual([world.texts(), mac.entries()], [['Flour here', 'Flour there'], []])
})

test('the old entries become drafts once, also with two pages', async (t) => {
  const world = await openWorld(t)
  const mac = world.device()
  const old = { clientId: crypto.randomUUID(), projectId: 'demo', status: 'todo', tags: [], files: [], description: '' }
  mac.storage.setItem('draft', JSON.stringify({ ...old, title: 'Bread', tagInput: 'ov', priority: 'high' }))
  mac.storage.setItem('draft:DEMO-7', JSON.stringify({ ...old, title: 'Part', status: 'backlog', startInput: '2030-01-04T09:00' }))
  mac.storage.setItem('draft:DEMO-8', JSON.stringify({ ...old, title: '', status: 'review' }))
  mac.storage.setItem('draft:DEMO-9', '{')
  mac.storage.setItem('project', 'demo')
  const pages = [mac.page(), mac.page()]
  await Promise.all(pages.map((page) => page.importOld()))
  await Promise.all(pages.map((page) => page.recover()))
  await Promise.all(pages.map((page) => page.recover()))
  const drafts = world.drafts().sort((a, b) => a.title.localeCompare(b.title))
  assert.deepEqual(
    drafts.map(({ title, parentKey, startInput, tagInput, priority }) => [title, parentKey, startInput, tagInput, priority]),
    [
      ['Bread', null, '', 'ov', 'high'],
      ['Part', 'DEMO-7', '2030-01-04T09:00', '', 'medium'],
    ],
  )
  assert.deepEqual(mac.entries(), ['project'])
})

for (const isMade of [true, false])
  test(`an old retry whose ticket ${isMade ? 'exists makes no draft' : 'does not exist becomes a draft'}`, async (t) => {
    const world = await openWorld(t)
    const mac = world.device()
    const clientId = crypto.randomUUID()
    const retry = { clientId, projectId: 'demo', title: 'Sent title', description: 'Sent', tags: ['oven'], status: 'todo', mediaIds: [] }
    const saved = { ...retry, title: 'Older', clientId: 'x', files: [], tagInput: 'oven', retry }
    mac.storage.setItem('draft', JSON.stringify(saved))
    if (isMade) world.makeTicket(undefined, clientId)
    const page = mac.page()
    await page.importOld()
    await page.recover()
    assert.deepEqual(world.drafts().map(({ title, tags, tagInput }) => [title, tags, tagInput]), isMade ? [] : [['Sent title', ['oven'], '']])
    assert.deepEqual([mac.entries(), page.problems], [[], []])
  })

test('a full storage stops neither the save nor the creation', async (t) => {
  const world = await openWorld(t)
  const mac = world.device()
  mac.storage.isFull = true
  const page = mac.page()
  await page.importOld()
  const form = page.form().start()
  form.type('Flour')
  await world.pass(800)
  assert.deepEqual(world.texts(), ['Flour'])
  form.type('Flour and water')
  await form.create()
  assert.deepEqual([world.texts(), world.tickets()], [[], ['Flour and water']])
})

test('the creation directly after the last key has the last text and leaves nothing', async (t) => {
  const world = await openWorld(t)
  const mac = world.device()
  const page = mac.page()
  const form = page.form().start()
  form.type('Flour')
  await world.pass(800)
  form.type('Flour and water')
  await form.create()
  form.type('late')
  await world.pass(60_000)
  await page.recover()
  assert.deepEqual([world.texts(), world.tickets(), mac.entries()], [[], ['Flour and water'], []])
})

test('a creation without a connection sends nothing, and the text stays', async (t) => {
  const world = await openWorld(t)
  const mac = world.device()
  const form = mac.page().form().start()
  mac.net.isOffline = true
  form.type('Flour')
  await assert.rejects(form.create(), TypeError)
  mac.net.isOffline = false
  await world.pass(2000)
  assert.deepEqual([world.texts(), world.tickets()], [['Flour'], []])
})

test('a creation with a conflict in the save or in the request keeps both texts, and the next one works', async (t) => {
  const world = await openWorld(t)
  const mac = world.device()
  const form = mac.page().form().start()
  form.type('Flour')
  await world.pass(800)
  world.change(form.address!, 'Flour there')
  // Nothing is unsaved, so only the request itself finds the change.
  await assert.rejects(form.create(), NoticeShown)
  await settle()
  assert.equal(form.notice, CHANGED + SEPARATE)
  assert.deepEqual([world.texts(), world.tickets()], [['Flour', 'Flour there'], []])
  form.type('Flour here')
  world.change(form.address!, 'Flour again')
  await assert.rejects(form.create(), NoticeShown)
  assert.deepEqual(world.tickets(), [])
  await form.create()
  assert.deepEqual([world.texts(), world.tickets()], [['Flour again', 'Flour there'], ['Flour here']])
})

test('news that arrives during the creation does not change what becomes the ticket', async (t) => {
  const world = await openWorld(t)
  const mac = world.device()
  const form = mac.page().form().start()
  form.type('Flour')
  const gate = Promise.withResolvers<void>()
  mac.net.fates = [{ after: gate.promise }]
  const created = form.create()
  await settle()
  world.change(form.address!, 'Flour there')
  form.sync.remote(world.drafts())
  gate.resolve()
  await assert.rejects(created, NoticeShown)
  await settle()
  assert.deepEqual([world.texts(), world.tickets()], [['Flour', 'Flour there'], []])
})

test('an uncertain creation ignores news and repeats the same request', async (t) => {
  const world = await openWorld(t)
  const mac = world.device()
  const form = mac.page().form().start()
  form.type('Flour')
  await world.pass(800)
  mac.net.fates = ['lost', 401]
  await assert.rejects(form.create(), TypeError)
  form.sync.remote(world.drafts())
  await world.pass(60_000)
  assert.deepEqual([form.text, form.notice], ['Flour', ''])
  await assert.rejects(form.create(), Failure)
  await form.create()
  assert.deepEqual([world.texts(), world.tickets(), mac.entries()], [[], ['Flour'], []])
})

test('after an uncertain creation and a reload the server tells the truth', async (t) => {
  const world = await openWorld(t)
  const mac = world.device()
  for (const [fate, message] of [['lost', 'This draft is now DEMO-1'], ['offline', '']] as const) {
    const page = mac.page()
    const form = page.form().start()
    form.type('Flour')
    await world.pass(800)
    mac.net.fates = [fate]
    await assert.rejects(form.create(), TypeError)
    page.leave()
    const next = mac.page()
    await next.recover()
    if (message) await assert.rejects(next.form().open(form.address!), { message })
    else assert.equal((await next.form().open(form.address!)).text, 'Flour')
  }
  assert.deepEqual([world.texts(), world.tickets(), mac.entries()], [['Flour'], ['Flour'], []])
})

test('discard after an uncertain creation deletes what is left', async (t) => {
  const world = await openWorld(t)
  const mac = world.device()
  const form = mac.page().form().start()
  form.type('Flour')
  await world.pass(800)
  mac.net.fates = ['offline']
  await assert.rejects(form.create(), TypeError)
  await form.sync.discard()
  assert.deepEqual([world.texts(), world.tickets(), mac.entries()], [[], [], []])
})

test('a save and a delete outlive the page unless the body is too large for it', async (t) => {
  const requests: [method: string, keepalive: boolean][] = []
  t.mock.method(globalThis, 'fetch', async (_: string, { method, keepalive }: { method: string; keepalive: boolean }) => {
    requests.push([method, keepalive])
    return Response.json({})
  })
  const save = (description: string) =>
    api.saveDraft('a', { ...blankContent('demo'), description, baseVersion: 0, writer: 'b', seq: 1, mediaIds: [] })
  await save('Flour')
  await save('x'.repeat(59_000))
  await save('x'.repeat(60_000))
  // The limit counts bytes.
  await save('ü'.repeat(30_000))
  await api.deleteDraft('a', 1, 'b', 2)
  assert.deepEqual(requests, [
    ['PUT', true],
    ['PUT', true],
    ['PUT', false],
    ['PUT', false],
    ['DELETE', true],
  ])
})

test('each request that the form waits for ends after 30 seconds as a lost answer', async (t) => {
  const limits = new Map<AbortSignal, number>()
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    const signal = AbortSignal.abort(new DOMException('', 'TimeoutError'))
    limits.set(signal, ms)
    return signal
  })
  t.mock.method(globalThis, 'fetch', async (_: string, { signal }: { signal: AbortSignal | null }) => {
    assert.equal(limits.get(signal!), 30_000)
    signal!.throwIfAborted()
  })
  const content = blankContent('demo')
  for (const request of [
    () => api.drafts(),
    () => api.draft('a'),
    () => api.saveDraft('a', { ...content, baseVersion: 0, writer: 'b', seq: 1, mediaIds: [] }),
    () => api.deleteDraft('a', 1, 'b', 2),
    () => api.create({ clientId: 'a', projectId: 'demo', title: 'Bread', draft: { id: 'a', version: 1 } }),
  ])
    await assert.rejects(request, (error) => {
      assert.ok(error instanceof Unreachable)
      assert.equal((error.cause as Error).name, 'TimeoutError')
      return isLost(error)
    })
})

/** A request that never arrives, but the form learns it only later. */
function heldRequest() {
  const { promise, resolve } = Promise.withResolvers<void>()
  const failing = promise.then(() => {
    throw new TypeError('Failed to fetch')
  })
  failing.catch(() => {})
  return { arrives: { before: promise }, fails: { before: failing }, release: resolve }
}

for (const [name, fates, message] of [
  ['the ticket is made', ['arrives'], 'This draft is now DEMO-1'],
  ['the request for the ticket fails', ['arrives', 'offline'], ''],
  ['the save before it fails', ['fails'], ''],
] as const)
  test(`opening a draft during its creation waits for the end: ${name}`, async (t) => {
    const world = await openWorld(t)
    const mac = world.device()
    const page = mac.page()
    const form = page.form().start()
    form.type('Flour')
    await world.pass(800)
    form.type('Flour and water')
    const held = heldRequest()
    mac.net.fates = fates.map((fate) => (fate === 'offline' ? fate : held[fate]))
    const created = form.create().then(() => 'made', () => 'failed')
    form.sync.close()
    let isOpen = false
    const again = page.form()
    const opened = again.open(form.address!).finally(() => (isOpen = true))
    opened.catch(() => {})
    await settle()
    assert.equal(isOpen, false)
    held.release()
    assert.equal(await created, message ? 'made' : 'failed')
    if (message) await assert.rejects(opened, { message })
    else {
      await opened
      assert.equal(again.text, 'Flour and water')
      again.type('Flour, water and salt')
      await world.pass(800)
    }
    assert.deepEqual([world.texts(), world.tickets()], message ? [[], ['Flour and water']] : [['Flour, water and salt'], []])
    assert.deepEqual([again.notice, mac.entries()], ['', []])
  })

test('opening a draft waits for a slow request for its ticket', async (t) => {
  const world = await openWorld(t)
  const mac = world.device()
  const page = mac.page()
  const form = page.form().start()
  form.type('Flour')
  await world.pass(800)
  const held = heldRequest()
  mac.net.fates = [held.arrives]
  const created = form.create()
  form.sync.close()
  const opened = page.form().open(form.address!)
  opened.catch(() => {})
  await settle()
  held.release()
  await created
  await assert.rejects(opened, { message: 'This draft is now DEMO-1' })
})

test('a draft that is deleted from the list before its ticket is requested makes no ticket', async (t) => {
  const world = await openWorld(t)
  const mac = world.device()
  const page = mac.page()
  const form = page.form().start()
  form.type('Flour')
  await world.pass(800)
  form.type('Flour and water')
  const held = heldRequest()
  mac.net.fates = [held.arrives]
  const created = form.create()
  form.sync.close()
  const removed = page.remove(form.address!, 1)
  held.release()
  await assert.rejects(created, { message: DELETED })
  await removed
  assert.deepEqual([world.texts(), world.tickets(), mac.entries()], [[], [], []])
})

for (const first of ['', 'Flour'])
  test(`a save that arrives after the page is gone does not replace newer text, ${first ? 'later' : 'first'} save`, async (t) => {
    const world = await openWorld(t)
    const mac = world.device()
    const page = mac.page()
    const form = page.form().start()
    if (first) form.type(first)
    await world.pass(800)
    const held = heldRequest()
    mac.net.fates = [held.arrives]
    form.type('Flour w')
    await world.pass(800)
    form.type('Flour and water')
    page.leave()
    await mac.page().recover()
    assert.deepEqual(world.texts(), ['Flour and water'])
    held.release()
    await settle()
    assert.deepEqual([world.texts(), mac.entries()], [['Flour and water'], []])
  })

test('a save that arrives after its undo and a reload does not bring the text back', async (t) => {
  const world = await openWorld(t)
  const mac = world.device()
  const first = mac.page().form().start()
  first.type('Keep')
  await world.pass(800)
  first.sync.close()
  const page = mac.page()
  const form = await page.form().open(first.address!)
  const held = heldRequest()
  mac.net.fates = [held.arrives]
  form.type('Unwanted')
  await world.pass(800)
  form.type('Keep')
  page.leave()
  await mac.page().recover()
  held.release()
  await settle()
  assert.deepEqual([world.texts(), mac.entries()], [['Keep'], []])
})

test('a save that arrives directly after a reload is no conflict with the next text', async (t) => {
  const world = await openWorld(t)
  const mac = world.device()
  const page = mac.page()
  const form = page.form().start()
  const held = heldRequest()
  mac.net.fates = [held.arrives]
  form.type('Flour')
  await world.pass(800)
  page.leave()
  const again = await mac.page().form().open(form.address!)
  again.type('Flour and water')
  held.release()
  await settle()
  await world.pass(800)
  assert.deepEqual([world.texts(), again.notice, mac.entries()], [['Flour and water'], '', []])
})

for (const order of ['before', 'after'] as const)
  test(`text that is typed during a delete survives a reload, the delete arrives ${order} the recovery`, async (t) => {
    const world = await openWorld(t)
    const mac = world.device()
    const page = mac.page()
    const form = page.form().start()
    form.type('Flour')
    await world.pass(800)
    const { address } = form
    const held = heldRequest()
    mac.net.fates = [held.arrives]
    form.type('')
    await world.pass(800)
    form.type('Water')
    assert.ok(form.address && form.address !== address)
    page.leave()
    if (order === 'before') held.release()
    await settle()
    const next = mac.page()
    const again = await next.form().open(form.address!)
    assert.equal(again.text, 'Water')
    await world.pass(800)
    held.release()
    await settle()
    assert.deepEqual([world.texts(), again.address, again.notice, mac.entries()], [['Water'], form.address, '', []])
  })

test('a delete that another device made impossible keeps its text and the text typed since', async (t) => {
  const world = await openWorld(t)
  const mac = world.device()
  const page = mac.page()
  const form = page.form().start()
  form.type('Flour')
  await world.pass(800)
  const { address } = form
  mac.net.isOffline = true
  form.type('')
  await world.pass(800)
  form.type('Water')
  world.change(address!, 'Flour there')
  page.leave()
  mac.net.isOffline = false
  // The address of the old draft waits for the delete and then asks the server.
  const again = await mac.page().form().open(address!)
  assert.equal(again.text, 'Flour there')
  assert.deepEqual([world.texts(), mac.entries()], [['Flour there', 'Water'], []])
})

for (const action of ['close', 'discard'] as const)
  test(`${action} during a request that fails still sends the last change`, async (t) => {
    const world = await openWorld(t)
    const mac = world.device()
    const form = mac.page().form().start()
    form.type('Flour')
    await world.pass(800)
    const held = heldRequest()
    mac.net.fates = [held.fails]
    form.type('Flour and')
    await world.pass(800)
    form.type('Flour and water')
    const ended = form.sync[action]()
    held.release()
    await ended
    await settle()
    assert.deepEqual([world.texts(), mac.entries()], [action === 'close' ? ['Flour and water'] : [], []])
  })

test('a draft that is deleted from the list does not come back from its closed form or a closed page', async (t) => {
  const world = await openWorld(t)
  const mac = world.device()
  const page = mac.page()
  const form = page.form().start()
  form.type('Flour')
  await world.pass(800)
  const held = heldRequest()
  mac.net.fates = [held.arrives]
  form.type('Flour and water')
  form.sync.close()
  const removed = page.remove(form.address!, 1)
  held.release()
  await removed
  await page.recover()
  assert.deepEqual([world.texts(), mac.entries()], [[], []])
  const second = page.form().start()
  second.type('Oil')
  await world.pass(800)
  second.type('Oil and salt')
  page.leave()
  const next = mac.page()
  await next.remove(second.address!, 1)
  await next.recover()
  assert.deepEqual([world.texts(), mac.entries()], [[], []])
  // Nothing on this device knows this one.
  const other = world.device().page().form().start()
  other.type('Bread')
  await world.pass(800)
  await assert.rejects(next.remove(other.address!, 7), { message: CHANGED })
  await next.remove(other.address!, 1)
  assert.deepEqual(world.texts(), [])
})

test('a delete from the list ends also if another tab cleared the draft in the meantime', async (t) => {
  const world = await openWorld(t)
  const mac = world.device()
  const form = mac.page().form().start()
  form.type('Flour')
  await world.pass(800)
  const { address } = form
  form.type('')
  let isRemoved = false
  const removed = mac.page().remove(address!, 1).then(() => (isRemoved = true))
  await settle()
  // The delete of the first tab fails, and the other one gets an entry with a new id.
  mac.net.fates = ['offline']
  form.sync.close()
  await settle()
  assert.ok(isRemoved)
  await removed
  assert.deepEqual([world.texts(), mac.entries()], [[], []])
})

test('a discard after a close keeps the lock until its delete has an answer', async (t) => {
  const world = await openWorld(t)
  const mac = world.device()
  const page = mac.page()
  const form = page.form().start()
  form.type('Flour')
  await world.pass(800)
  const [save, removal] = [heldRequest(), heldRequest()]
  mac.net.fates = [save.fails, removal.arrives, 'offline']
  form.type('Flour and water')
  form.sync.close()
  const removed = page.remove(form.address!, 1)
  save.release()
  await settle()
  await mac.page().recover()
  // The other tab sent nothing.
  assert.deepEqual(mac.net.fates, ['offline'])
  mac.net.fates = []
  removal.release()
  await removed
  assert.deepEqual([world.texts(), mac.entries()], [[], []])
})

test('news that arrives while a draft opens reaches its form', async (t) => {
  const world = await openWorld(t)
  const mac = world.device()
  const first = world.device().page().form().start()
  first.type('Flour')
  await world.pass(800)
  const page = mac.page()
  const gate = Promise.withResolvers<void>()
  mac.net.fates = [{ after: gate.promise }]
  const form = page.form()
  const opened = form.open(first.address!)
  await settle()
  world.change(first.address!, 'Flour there')
  page.remote(world.drafts())
  gate.resolve()
  await opened
  await settle()
  assert.deepEqual([form.text, form.notice], ['Flour there', ''])
})

test('an undo to the saved text takes the news that waited', async (t) => {
  const world = await openWorld(t)
  const form = world.device().page().form().start()
  form.type('Flour')
  await world.pass(800)
  form.type('Flour w')
  world.change(form.address!, 'Flour there')
  form.sync.remote(world.drafts())
  form.type('Flour')
  assert.equal(form.text, 'Flour there')
  await world.pass(60_000)
  assert.deepEqual([world.texts(), form.notice], [['Flour there'], ''])
})

test('text that is typed while the server drops the only file is saved', async (t) => {
  const world = await openWorld(t)
  const mac = world.device()
  const form = mac.page().form().start()
  const held = heldRequest()
  mac.net.fates = [held.arrives]
  form.attach({ id: 'e'.repeat(32), name: 'only.png' } as Media)
  await world.pass(800)
  form.type('Flour')
  held.release()
  await settle()
  assert.deepEqual([world.texts(), form.address], [['Flour'], world.drafts()[0]!.id])
  assert.deepEqual([form.notice, mac.entries()], ['only.png is no longer available.', []])
})

test('opening a draft waits up to 3 seconds for the page before a reload', async (t) => {
  const world = await openWorld(t)
  const mac = world.device()
  for (const ms of [2900, 3100]) {
    const page = mac.page()
    const form = page.form().start()
    form.type('Flour')
    // The save of the old page never arrives.
    mac.net.fates = [{ before: new Promise(() => {}) }]
    const again = mac.page().form()
    const opened = again.open(form.address!)
    opened.catch(() => {})
    await world.pass(ms)
    page.leave()
    await settle()
    if (ms < 3000) {
      await opened
      assert.equal(again.text, 'Flour')
      await world.pass(800)
    } else await assert.rejects(opened, { message: DELETED })
  }
})

test('an old draft can change just its sub-project, survive a reload and return to the main part', async (t) => {
  const world = await openWorld(t)
  const mac = world.device()
  const page = mac.page()
  const form = page.form().start()
  form.type('Cut the clip')
  await form.sync.flush()
  const id = form.address!
  assert.equal(world.drafts()[0].subProjectId, undefined)
  form.sync.edit({ ...form.sync.content, subProjectId: 7 }, [])
  assert.equal(JSON.parse(mac.storage.getItem(mac.entries()[0])!).content.subProjectId, 7)
  page.leave()
  const resumed = await mac.page().form().open(id)
  assert.equal(resumed.sync.content.subProjectId, 7)
  await resumed.sync.flush()
  assert.equal(world.drafts()[0].subProjectId, 7)
  const other = await world.device().page().form().open(id)
  assert.equal(other.sync.content.subProjectId, 7)
  other.sync.edit({ ...other.sync.content, subProjectId: undefined }, [])
  await other.sync.flush()
  assert.equal(world.drafts()[0].subProjectId, undefined)
  assert.equal(world.drafts()[0].version, 3)
})
