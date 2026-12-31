import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { HUMAN, type App } from '../src/server/app.ts'
import { loadConfig } from '../src/server/config.ts'
import { openDatabase } from '../src/server/db.ts'
import { deleteDraft, getDraft, listDrafts, saveDraft } from '../src/server/drafts.ts'
import { AppError } from '../src/server/errors.ts'
import { createTicket } from '../src/server/tickets.ts'
import type { Draft, DraftContent, Media } from '../src/shared/types.ts'
import { api, Failure } from '../web/api.ts'
import { createDraftSync, NoticeShown, type DraftEffects, type DraftSync } from '../web/draft-sync.ts'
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
    const net = { fates: [] as Fate[], isOffline: false }

    async function call<T>(run: () => T): Promise<T> {
      const fate = net.isOffline ? 'offline' : net.fates.shift()
      if (fate === 'offline') throw new TypeError('Failed to fetch')
      if (typeof fate === 'number') throw new Failure(fate, { error: { code: 'internal', message: 'Refused' } })
      if (typeof fate === 'object' && 'before' in fate) await fate.before
      let result: T
      try {
        result = structuredClone(run())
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
          saveDraft: (id, body) => alive(call(() => saveDraft(app, HUMAN, id, body))),
          deleteDraft: (id, version, writer) => alive(call(() => deleteDraft(app, HUMAN, id, version, writer))),
        },
        storage,
        lock: !hasLocks
          ? undefined
          : async (name) => {
              if (locks.has(name)) return null
              locks.add(name)
              held.add(name)
              return () => {
                locks.delete(name)
                held.delete(name)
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
                call(() =>
                  createTicket(app, HUMAN, {
                    ...current.content,
                    clientId: form.address,
                    title: 'Bread',
                    mediaIds: current.files.map((file) => file.id),
                    status: 'backlog',
                    claim: false,
                    draft,
                  }),
                ),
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
        /** The browser ends the page. Its locks are free, and no answer arrives. */
        leave() {
          isGone = true
          for (const name of held) locks.delete(name)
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
      return saveDraft(app, HUMAN, id, { ...content, mediaIds, description, baseVersion: version, writer: crypto.randomUUID(), ...fields })
    },
    remove: (id: string) => deleteDraft(app, HUMAN, id, getDraft(app, HUMAN, id).version, crypto.randomUUID()),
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
    api.saveDraft('a', { ...blankContent('demo'), description, baseVersion: 0, writer: 'b', mediaIds: [] })
  await save('Flour')
  await save('x'.repeat(59_000))
  await save('x'.repeat(60_000))
  // The limit counts bytes.
  await save('ü'.repeat(30_000))
  await api.deleteDraft('a', 1, 'b')
  assert.deepEqual(requests, [
    ['PUT', true],
    ['PUT', true],
    ['PUT', false],
    ['PUT', false],
    ['DELETE', true],
  ])
})
