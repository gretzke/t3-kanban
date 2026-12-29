import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { request, type IncomingMessage } from 'node:http'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Media } from '../src/shared/types.ts'
import { Board, errorOf, previewTools, REPO, send, settle, waitFor, type Response } from './harness.ts'

const mediaFolders = (board: Board) => readdirSync(join(board.home, 'media'))
const get = (board: Board, path: string, headers: Record<string, string> = {}) =>
  board.webRaw('GET', path, undefined, headers)

function storedFile(board: Board, media: Media): string {
  const [name] = readdirSync(join(board.home, 'media', media.id))
  return join(board.home, 'media', media.id, name!)
}

test('file names stay in their folder and keep the content byte for byte', async (t) => {
  const board = await Board.create(t)
  const expected: [string, string][] = [
    ['../../x', 'x'],
    ['..\\x', 'x'],
    ['.htaccess', 'htaccess'],
    ['..', 'file'],
    ['a/b/', 'file'],
    ['PREVIEW.JPG', 'PREVIEW.JPG'],
    ['Grüße aus Köln.jpg', 'Grüße aus Köln.jpg'],
    ['a;b$(c)`d`.png', 'a_b__c__d_.png'],
    [`${'ä'.repeat(250)}.mov`, `${'ä'.repeat(58)}.mov`],
  ]
  for (const [name, fileName] of expected) {
    const content = Buffer.from(`content of ${name}\0\r\n`)
    const media = await board.upload(name, content)
    const file = storedFile(board, media)
    assert.equal(file, join(board.home, 'media', media.id, fileName).normalize('NFC'), name)
    assert.deepEqual(readFileSync(file), content)
    assert.equal(media.name, name)
  }
  assert.equal(mediaFolders(board).length, expected.length)
  const withNul = await board.uploadRaw('a\0b.png', 'x')
  assert.equal(withNul.status, 400)
  assert.equal((await board.uploadRaw('empty.png', '')).status, 400)
  assert.equal(mediaFolders(board).length, expected.length)
})

test('a name without an extension gets one from the type', async (t) => {
  const board = await Board.create(t)
  const response = await board.uploadRaw('image', 'x', 'image/heic')
  assert.equal((JSON.parse(response.body.toString()) as Media).mime, 'image/heic')
  const unknown = await board.uploadRaw('page', '<script>', 'text/html')
  assert.equal((JSON.parse(unknown.body.toString()) as Media).mime, 'application/octet-stream')
})

test('svg, html and pdf come as a download without script', async (t) => {
  const board = await Board.create(t)
  for (const name of ['x.svg', 'x.html', 'x.pdf', 'x.js']) {
    const media = await board.upload(name, '<svg onload="alert(1)">')
    assert.equal(media.kind, 'file')
    const { headers } = await get(board, media.url)
    assert.equal(headers['content-type'], 'application/octet-stream')
    assert.equal(headers['content-disposition'], `attachment; filename*=UTF-8''${name}`)
    checkPolicy(headers)
  }
  const image = await board.upload('photo.png', 'x')
  const inline = await get(board, image.url)
  assert.equal(inline.headers['content-type'], 'image/png')
  assert.equal(inline.headers['content-disposition'], undefined)
  checkPolicy(inline.headers)
  const download = await get(board, `${image.url}?download=1`)
  assert.equal(download.headers['content-disposition'], "attachment; filename*=UTF-8''photo.png")
})

function checkPolicy(headers: Response['headers']): void {
  assert.equal(
    headers['content-security-policy'],
    "default-src 'none'; img-src 'self'; media-src 'self'; sandbox",
  )
  assert.equal(headers['x-content-type-options'], 'nosniff')
  assert.equal(headers['cache-control'], 'private, max-age=31536000, immutable')
}

test('range requests', async (t) => {
  const board = await Board.create(t)
  const { url } = await board.upload('clip.mp4', '0123456789')
  const cases: [string, number, string, string | undefined][] = [
    ['bytes=0-0', 206, '0', 'bytes 0-0/10'],
    ['bytes=2-5', 206, '2345', 'bytes 2-5/10'],
    ['bytes=7-', 206, '789', 'bytes 7-9/10'],
    ['bytes=5-99', 206, '56789', 'bytes 5-9/10'],
    ['bytes=-3', 206, '789', 'bytes 7-9/10'],
    ['bytes=-99', 206, '0123456789', 'bytes 0-9/10'],
    ['bytes=10-', 416, '', 'bytes */10'],
    ['bytes=-0', 416, '', 'bytes */10'],
    ['bytes=0-1,4-5', 200, '0123456789', undefined],
    ['bytes=5-2', 200, '0123456789', undefined],
    ['lines=1-2', 200, '0123456789', undefined],
  ]
  for (const [range, status, body, contentRange] of cases) {
    const response = await get(board, url, { Range: range })
    assert.equal(response.status, status, range)
    assert.equal(response.body.toString(), body, range)
    assert.equal(response.headers['content-range'], contentRange, range)
  }
  const whole = await get(board, url)
  assert.equal(whole.headers['accept-ranges'], 'bytes')
  assert.equal(whole.headers['content-length'], '10')
  const head = await board.webRaw('HEAD', url, undefined, { Range: 'bytes=2-5' })
  assert.equal(head.status, 206)
  assert.equal(head.headers['content-length'], '4')
  assert.equal(head.body.length, 0)
  assert.equal((await get(board, url, { 'If-None-Match': whole.headers.etag! })).status, 304)
  assert.equal((await get(board, url, { Range: 'bytes=2-5', 'If-Range': '"old"' })).status, 200)
})

test('a file over the limit gives 413 and leaves nothing', async (t) => {
  const board = await Board.create(t, { config: { maxUploadMB: 1 } })
  const tooLarge = Buffer.alloc(1024 * 1024 + 1)
  const announced = await board.uploadRaw('big.mov', tooLarge)
  assert.equal(announced.status, 413)
  assert.equal(errorOf(announced).message, 'The file is larger than 1 MB')
  assert.equal((await uploadInChunks(board, tooLarge.length)).status, 413)
  assert.deepEqual(mediaFolders(board), [])
  await board.upload('fits.mov', Buffer.alloc(1024 * 1024))
})

/** An upload without Content-Length, so that the server has to count. */
function uploadInChunks(board: Board, bytes: number): Promise<Response> {
  return new Promise((resolve, reject) => {
    const call = startUpload(board, {}, (response) => {
      const chunks: Buffer[] = []
      response.on('data', (chunk: Buffer) => chunks.push(chunk))
      response.on('end', () =>
        resolve({ status: response.statusCode!, headers: response.headers, body: Buffer.concat(chunks) }),
      )
    })
    call.on('error', reject)
    const chunk = Buffer.alloc(1024 * 1024)
    let left = bytes
    const write = () => {
      while (left > 0) {
        const part = chunk.subarray(0, Math.min(left, chunk.length))
        left -= part.length
        if (!call.write(part)) return void call.once('drain', write)
      }
      call.end()
    }
    write()
  })
}

function startUpload(
  board: Board,
  headers: Record<string, string>,
  onResponse: (response: IncomingMessage) => void = () => {},
) {
  return request(
    {
      host: '127.0.0.1',
      port: board.port,
      method: 'POST',
      path: '/api/media',
      headers: { Origin: `http://127.0.0.1:${board.port}`, 'X-Kanban': '1', 'X-File-Name': 'upload.bin', ...headers },
    },
    onResponse,
  )
}

test('an upload that the client aborts leaves no file', async (t) => {
  const board = await Board.create(t)
  const call = startUpload(board, { 'Content-Length': '1000000' })
  call.on('error', () => {})
  call.write(Buffer.alloc(200_000))
  await waitFor('temporary folder', () => mediaFolders(board).length === 1)
  call.destroy()
  await waitFor('cleanup', () => mediaFolders(board).length === 0)
  assert.equal((await board.state()).tickets.length, 0)
})

test('a 300 MB upload does not fill the memory', async (t) => {
  const board = await Board.create(t)
  const memory = () => Number(execFileSync('/bin/ps', ['-o', 'rss=', '-p', String(board.pid)], { encoding: 'utf8' }))
  await board.state()
  const before = memory()
  let peak = before
  const timer = setInterval(() => (peak = Math.max(peak, memory())), 50)
  const response = await uploadInChunks(board, 300 * 1024 * 1024)
  clearInterval(timer)
  assert.equal(response.status, 201)
  const growth = (peak - before) / 1024
  assert.ok(growth < 100, `The memory grew by ${growth} MB`)
})

test('media belong to one owner and disappear with it', async (t) => {
  const board = await Board.create(t)
  const [photo, other] = [await board.upload('a.png', 'a'), await board.upload('b.png', 'b')]
  const { key, cover, mediaCount } = await board.createTicket('Photo', { status: 'backlog', mediaIds: [photo.id] })
  assert.equal(cover!.id, photo.id)
  assert.equal(mediaCount, 1)
  const again = await board.webRaw('POST', `/api/tickets/${key}/comments`, {
    clientId: crypto.randomUUID(),
    body: 'x',
    mediaIds: [other.id, photo.id],
  })
  assert.equal(again.status, 400)
  assert.equal((await board.ticket(key)).comments.length, 0)
  await board.comment(key, '', { mediaIds: [other.id] })
  const seenByAgent = await board.agent<{ media: Media[] }>('agent-1', 'GET', `/agent/tickets/${key}`)
  assert.equal(readFileSync(seenByAgent.media[0]!.path!, 'utf8'), 'a')
  assert.equal((await board.ticket(key)).media[0]!.path, undefined)

  await board.web('DELETE', `/api/tickets/${key}?force=1`)
  await waitFor('cleanup', () => mediaFolders(board).length === 0)
  assert.equal((await get(board, photo.url)).status, 404)
})

test('previews of a real image, and no preview for a broken one', async (t) => {
  const board = await Board.create(t)
  const image = readFileSync(join(REPO, 'scripts/demo/photo.jpg'))
  const good = await board.upload('photo.jpg', image)
  const broken = await board.upload('broken.jpg', 'x')
  const { key } = await board.createTicket('P', { status: 'backlog', mediaIds: [good.id, broken.id] })
  const ticket = await board.ticketWhere(key, 'preview', ({ media }) => media[0]!.previewUrl !== null)
  const preview = await get(board, ticket.media[0]!.previewUrl!)
  assert.equal(preview.headers['content-type'], 'image/jpeg')
  assert.deepEqual([...preview.body.subarray(0, 2)], [0xff, 0xd8])
  await settle()
  assert.equal((await board.ticket(key)).media[1]!.previewUrl, null)
  assert.deepEqual(readFileSync(storedFile(board, good)), image)
})

test('SIGTERM ends a running preview, and the next start continues', async (t) => {
  const board = await Board.create(t)
  for (let index = 0; index < 5; index++) await board.upload(`clip-${index}.mp4`, 'x')
  const tool = await waitFor('a preview process', () => previewTools(board.home)[0])
  process.kill(tool, 'SIGSTOP')
  await board.kill('SIGTERM')
  await waitFor('no preview process', () => previewTools(board.home).length === 0)
  const pending = () => board.row<{ count: number }>("SELECT COUNT(*) AS count FROM media WHERE preview = 'pending'").count
  const left = pending()
  assert.ok(left > 0)
  await board.start()
  await waitFor('a finished preview', () => pending() < left)
})

test('the sweep deletes only old leftovers', async (t) => {
  const board = await Board.create(t)
  const kept = await board.upload('new.png', 'x')
  await board.kill()
  const root = join(board.home, 'media')
  const old = new Date(Date.now() - 25 * 3_600_000)
  const id = 'a'.repeat(32)
  for (const [name, isOld] of [
    [`tmp-${id}`, true],
    [`tmp-${'b'.repeat(32)}`, false],
    [id, true],
    ['notes', true],
  ] as const) {
    mkdirSync(join(root, name))
    writeFileSync(join(root, name, 'x'), 'x')
    if (isOld) utimesSync(join(root, name), old, old)
  }
  await board.start()
  await waitFor('sweep', () => !existsSync(join(root, id)) && !existsSync(join(root, `tmp-${id}`)))
  assert.deepEqual(mediaFolders(board).sort(), [kept.id, 'notes', `tmp-${'b'.repeat(32)}`].sort())
})

test('a request with a body over 1 MB gives 413', async (t) => {
  const board = await Board.create(t)
  const response = await send(
    {
      host: '127.0.0.1',
      port: board.port,
      method: 'POST',
      path: '/api/tickets',
      headers: { Origin: `http://127.0.0.1:${board.port}`, 'X-Kanban': '1', 'Content-Type': 'application/json' },
    },
    JSON.stringify({ description: 'x'.repeat(1024 * 1024) }),
  )
  assert.equal(response.status, 413)
})
