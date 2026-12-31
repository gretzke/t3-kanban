import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { crc32c, decompress, LevelDbError, readLatest } from '../src/server/leveldb.ts'
import { temporaryFolder } from './harness.ts'
import {
  batch,
  logFile,
  logName,
  logPart,
  MANIFEST,
  newFileEdit,
  snappy,
  tableFile,
  tableName,
  varint,
  writeStorage,
  type Batch,
  type Entry,
  type Storage,
} from './leveldb-files.ts'

const KEY = 'k-wanted'
const put = (sequence: number, value: string | Buffer, key = KEY): Batch => ({ sequence, changes: [{ key, value }] })
const drop = (sequence: number, key = KEY): Batch => ({ sequence, changes: [{ key, value: null }] })
const entry = (key: string, sequence: number, value: string | null): Entry => ({ key, sequence, value })

function folderOf(t: TestContext, storage: Storage): string {
  const folder = join(temporaryFolder(t), 'db')
  writeStorage(folder, storage)
  return folder
}

async function read(folder: string, key = KEY): Promise<string | undefined> {
  return (await readLatest(folder, [key])).get(key)?.toString('latin1')
}

async function codeOf(folder: string, key = KEY): Promise<string> {
  try {
    await readLatest(folder, [key])
  } catch (error) {
    assert.ok(error instanceof LevelDbError, String(error))
    assert.equal(error.message, `LevelDB: ${error.code}`)
    return error.code
  }
  return 'no error'
}

const codeOfSnappy = (bytes: number[]) => {
  try {
    decompress(Buffer.from(bytes))
  } catch (error) {
    assert.ok(error instanceof LevelDbError, String(error))
    return error.code
  }
  return 'no error'
}

/** Changes one byte. */
function damage(path: string, at: number): void {
  const content = readFileSync(path)
  content[at < 0 ? content.length + at : at]! ^= 0x41
  writeFileSync(path, content)
}

test('fixed vectors for the checksum and for snappy', () => {
  assert.equal(crc32c(Buffer.from('123456789')), 0xe3069283)
  const stream = [
    ...[30, 7 << 2, ...Buffer.from('abcdefgh')],
    // 4 bytes from 8 back, 6 bytes from 3 back over its own output, and 4 bytes from 18 back.
    ...[1 | (0 << 2), 8],
    ...[2 | (5 << 2), 3, 0],
    ...[3 | (3 << 2), 18, 0, 0, 0],
    // A literal with its length in an own byte.
    ...[60 << 2, 7, ...Buffer.from('12345678')],
  ]
  assert.equal(decompress(Buffer.from(stream)).toString(), 'abcdefghabcdbcdbcdabcd12345678')
  assert.equal(decompress(Buffer.from([0])).length, 0)
  const text = Buffer.from(`${'abcab'.repeat(50)}${'x'.repeat(300)}end`)
  assert.ok(snappy(text).length < text.length / 2)
  assert.deepEqual(decompress(snappy(text)), text)
})

test('wrong snappy streams', () => {
  const wrong: Record<string, number[]> = {
    'offset 0': [8, 3 << 2, 1, 2, 3, 4, 1, 0],
    'offset before the start': [8, 3 << 2, 1, 2, 3, 4, 1, 5],
    'copy beyond the end': [6, 3 << 2, 1, 2, 3, 4, 1, 4],
    'literal beyond the end': [2, 3 << 2, 1, 2, 3, 4],
    'output too short': [9, 3 << 2, 1, 2, 3, 4],
    'input ends in a literal': [8, 7 << 2, 1, 2],
    'input ends in an offset': [8, 3 << 2, 1, 2, 3, 4, 2, 1],
    'length never ends': [0x80, 0x80, 0x80, 0x80, 0x80, 0x80],
    'length above 32 bits': [0xff, 0xff, 0xff, 0xff, 0x7f],
    empty: [],
  }
  for (const [name, bytes] of Object.entries(wrong)) assert.equal(codeOfSnappy(bytes), 'damaged', name)
  assert.equal(codeOfSnappy([...varint(33 * 1024 * 1024), 0, 1]), 'too_large')
})

test('the entry with the highest sequence number wins', async (t) => {
  const table = (sequence: number, value: string | null, number = 7) => ({ number, blocks: [[entry(KEY, sequence, value)]] })
  const cases: Record<string, [Storage, string | undefined]> = {
    log: [{ logs: { 5: [put(1, 'one')] } }, 'one'],
    table: [{ tables: [table(1, 'one')] }, 'one'],
    'sst table': [{ tables: [{ ...table(1, 'one'), extension: 'sst' }] }, 'one'],
    'log newer than table': [{ logs: { 5: [put(9, 'log')] }, tables: [table(3, 'table')] }, 'log'],
    'table newer than log': [{ logs: { 5: [put(3, 'log')] }, tables: [table(9, 'table')] }, 'table'],
    'two tables': [{ tables: [table(9, 'new'), { ...table(3, 'old', 8), level: 1 }] }, 'new'],
    'two logs': [{ logs: { 5: [put(1, 'one')], 12: [put(2, 'two')] } }, 'two'],
    'previous log': [{ logs: { 5: [put(1, 'one')], 12: [] }, logNumber: 12, previousLogNumber: 5 }, 'one'],
    'deleted in the log': [{ logs: { 5: [put(1, 'one'), drop(2)] } }, undefined],
    'deleted in the log, value in a table': [{ logs: { 5: [drop(4)] }, tables: [table(3, 'one')] }, undefined],
    'deleted in a table': [{ logs: { 5: [put(1, 'one')] }, tables: [table(3, null)] }, undefined],
    overwritten: [{ logs: { 5: [put(1, 'one'), put(2, 'two'), put(3, 'three')] } }, 'three'],
    'log below the log number': [{ logs: { 5: [put(9, 'old')], 12: [put(2, 'two')] }, logNumber: 12 }, 'two'],
    'removed table': [{ tables: [table(1, 'one')], removed: [table(99, 'removed', 8)] }, 'one'],
    'no such key': [{ logs: { 5: [put(1, 'one', 'other')] } }, undefined],
    'empty value': [{ logs: { 5: [put(1, '')] } }, ''],
    'no entries': [{}, undefined],
  }
  for (const [name, [storage, value]] of Object.entries(cases)) {
    assert.equal(await read(folderOf(t, storage)), value, name)
  }
})

test('put and delete of one key in one batch, with other keys between them', async (t) => {
  const changes = (values: (string | null)[]) =>
    values.flatMap((value) => [
      { key: 'a', value: 'x' },
      { key: KEY, value },
      { key: 'z', value: null },
    ])
  const deletedLast = folderOf(t, { logs: { 5: [{ sequence: 1, changes: changes(['one', null]) }] } })
  assert.equal(await read(deletedLast), undefined)
  const putLast = folderOf(t, { logs: { 5: [{ sequence: 1, changes: changes([null, 'two']) }] } })
  assert.equal(await read(putLast), 'two')
  // The sequence number counts all entries of the batch: the second put has 5.
  const between = (sequence: number) => ({
    logs: { 5: [{ sequence: 1, changes: changes(['one', 'two']) }] },
    tables: [{ number: 7, blocks: [[entry(KEY, sequence, 'table')]] }],
  })
  assert.equal(await read(folderOf(t, between(4))), 'two')
  assert.equal(await read(folderOf(t, between(6))), 'table')
})

test('blocks of a table', async (t) => {
  for (const compression of ['none', 'snappy'] as const) {
    const blocks = [
      [entry('b', 1, 'first'), entry('c', 1, 'c'.repeat(200))],
      [entry('ka', 1, 'x'), entry('kb', 1, 'y'), entry(KEY, 9, 'nine')],
      [entry(KEY, 8, 'eight'), entry(KEY, 7, null), entry('m', 1, 'm')],
      [entry('p', 1, 'p')],
    ]
    const folder = folderOf(t, { tables: [{ number: 7, blocks, compression }] })
    assert.equal(await read(folder), 'nine')
    assert.equal(await read(folder, 'b'), 'first')
    assert.equal(await read(folder, 'c'), 'c'.repeat(200))
    assert.equal(await read(folder, 'm'), 'm')
    assert.equal(await read(folder, 'p'), 'p')
    assert.equal(await read(folder, 'n'), undefined)
    const all = await readLatest(folder, ['b', KEY, 'p', 'q', 'a'])
    assert.deepEqual([...all].map(([key, value]) => [key, value.toString()]).sort(), [['b', 'first'], [KEY, 'nine'], ['p', 'p']])

    // The newest version is the first one, at the end of a block whose index key is higher than all its keys.
    const separators = [entry('d', 1, ''), entry(KEY, 8, ''), entry('n', 1, ''), entry('q', 1, '')]
    assert.equal(await read(folderOf(t, { tables: [{ number: 7, blocks, compression, separators }] })), 'nine')
  }
})

test('only blocks that can have the key are read', async (t) => {
  const blocks = [[entry('b', 1, 'b')], [entry(KEY, 1, 'one')], [entry('m', 1, 'm')], [entry('p', 1, 'p')]]
  const table = { number: 7, blocks }
  const folder = folderOf(t, { tables: [table, { number: 8, blocks: [[entry('x', 1, 'x')]] }] })
  const path = join(folder, tableName(table))
  // The first block starts at 0. The last one starts after three blocks of the same form.
  damage(path, 3)
  assert.equal(await read(folder), 'one')
  assert.equal(await codeOf(folder, 'b'), 'damaged')
  rmSync(join(folder, '000008.ldb'))
  assert.equal(await read(folder), 'one')
  assert.equal(await codeOf(folder, 'x'), 'missing')
})

test('a long record goes over several blocks of the log', async (t) => {
  const long = 'abcdefghij'.repeat(10_000)
  const folder = folderOf(t, { logs: { 5: [put(1, 'x'.repeat(32_700), 'other'), put(2, long), put(3, 'short', 'next')] } })
  assert.equal(await read(folder), long)
  assert.equal(await read(folder, 'next'), 'short')
  // 0 to 6 bytes are left at the end of a block.
  for (let rest = 0; rest <= 8; rest++) {
    // The header, and in the batch 12 bytes, the type, the key with its length and 3 bytes for the length of the value.
    const value = 'x'.repeat(32_768 - rest - 7 - 12 - 1 - 6 - 3)
    assert.equal(await read(folderOf(t, { logs: { 5: [put(1, value, 'other'), put(2, 'next')] } })), 'next', String(rest))
  }
})

test('a damaged log gives what LevelDB would give', async (t) => {
  const write = (content: Buffer) => {
    const folder = folderOf(t, { logs: { 5: [] } })
    writeFileSync(join(folder, logName(5)), content)
    return folder
  }
  const record = (value: string | null, sequence: number) =>
    batch(value === null ? drop(sequence) : put(sequence, value))
  const inBlock = (content: Buffer) => Buffer.concat([content, Buffer.alloc(32_768 - content.length)])
  const one = logFile([record('one', 1)])
  const two = logFile([record('two', 2)])
  const broken = Buffer.from(two)
  broken[10]! ^= 1
  const beyond = Buffer.from(two)
  beyond.writeUInt16LE(40_000, 4)
  const gone = logFile([record(null, 3)])
  const parts = record('one', 1)
  const cases: Record<string, [Buffer, string | undefined]> = {
    'cut in the data': [Buffer.concat([one, two.subarray(0, -1)]), 'one'],
    'cut in the header': [Buffer.concat([one, two.subarray(0, 5)]), 'one'],
    'zeros at the end': [Buffer.concat([one, Buffer.alloc(500)]), 'one'],
    'zeros up to the next block': [Buffer.concat([inBlock(one), gone]), undefined],
    'a wrong checksum skips the rest of the block': [Buffer.concat([one, broken, two]), 'one'],
    'and the next block counts': [Buffer.concat([inBlock(Buffer.concat([one, broken])), two]), 'two'],
    'a length beyond the block': [Buffer.concat([inBlock(Buffer.concat([one, beyond])), gone]), undefined],
    'a middle part without a start': [Buffer.concat([logPart(3, parts), one]), 'one'],
    'a last part without a start': [Buffer.concat([one, logPart(4, record('two', 2))]), 'one'],
    'a start without an end': [Buffer.concat([one, logPart(2, record('two', 2).subarray(0, 9))]), 'one'],
    'a start, then a full record': [Buffer.concat([logPart(2, Buffer.from('torn')), one, logPart(4, parts)]), 'one'],
    'a start, then another start': [
      Buffer.concat([logPart(2, Buffer.from('torn')), logPart(2, parts.subarray(0, 9)), logPart(4, parts.subarray(9))]),
      'one',
    ],
    'a torn record, valid ones in the next block': [
      Buffer.concat([inBlock(Buffer.concat([one, logPart(2, Buffer.from('torn')), broken])), logPart(4, parts), two]),
      'two',
    ],
    'an empty start at the end of a block': [Buffer.concat([one, logPart(2, Buffer.alloc(0)), logPart(3, record('two', 2)), logPart(4, Buffer.alloc(0))]), 'two'],
    // A record has one part in each block, so a log of 32 MB never has that many.
    'too many parts': [
      Buffer.concat([one, logPart(2, record('two', 2)), ...Array(2000).fill(logPart(3, Buffer.alloc(0))), logPart(4, Buffer.alloc(0))]),
      'one',
    ],
    'an unknown type of a part': [Buffer.concat([one, logPart(6, parts), two]), 'two'],
  }
  for (const [name, [content, value]] of Object.entries(cases)) assert.equal(await read(write(content)), value, name)

  const count = (changes: number) => {
    const wrong = record('one', 1)
    wrong.writeUInt32LE(changes, 8)
    return wrong
  }
  const type = record('one', 1)
  type[12] = 7
  assert.equal(await codeOf(write(logFile([count(2)]))), 'damaged')
  assert.equal(await codeOf(write(logFile([count(0)]))), 'damaged')
  assert.equal(await codeOf(write(logFile([Buffer.from('short')]))), 'damaged')
  assert.equal(await codeOf(write(logFile([type]))), 'format')
})

test('the manifest is strict', async (t) => {
  const storage = { logs: { 5: [put(1, 'one')] } }
  const change = (edit: (content: Buffer) => Buffer) => {
    const folder = folderOf(t, storage)
    const path = join(folder, MANIFEST)
    writeFileSync(path, edit(readFileSync(path)))
    return folder
  }
  assert.equal(await read(change((content) => Buffer.concat([content, content.subarray(0, 20)]))), 'one')
  assert.equal(await read(change((content) => Buffer.concat([content, content.subarray(0, 3)]))), 'one')
  assert.equal(await codeOf(change((content) => Buffer.concat([content, Buffer.alloc(20)]))), 'damaged')
  assert.equal(await codeOf(change((content) => Buffer.concat([content, logPart(4, Buffer.from('x'))]))), 'damaged')
  assert.equal(await codeOf(change((content) => Buffer.concat([content, logPart(6, Buffer.from('x'))]))), 'damaged')
  const torn = Buffer.concat([logPart(2, varint(2)), logPart(1, Buffer.concat([varint(2), varint(5)]))])
  assert.equal(await codeOf(change((content) => Buffer.concat([content, torn]))), 'damaged')
  // Only a log number.
  assert.equal(await codeOf(change(() => logFile([Buffer.concat([varint(2), varint(5)])]))), 'damaged')
  assert.equal(await codeOf(change(() => Buffer.alloc(0))), 'damaged')

  assert.equal(await codeOf(folderOf(t, { ...storage, comparator: 'idb_cmp1' })), 'format')
  assert.equal(await codeOf(folderOf(t, { ...storage, extraEdit: Buffer.from([8, 1]) })), 'format')
  assert.equal(await codeOf(folderOf(t, { ...storage, extraEdit: Buffer.from([6, 7, 1]) })), 'damaged')
  assert.equal(await codeOf(folderOf(t, { ...storage, extraEdit: Buffer.from([7, 1, 9, 9, 3, 1, 2, 3, 0]) })), 'damaged')
  assert.equal(await codeOf(folderOf(t, { ...storage, extraEdit: Buffer.from([2, ...Array(10).fill(0xff), 1]) })), 'damaged')

  for (const [content, code] of [
    ['MANIFEST-000001', 'damaged'],
    ['../db/MANIFEST-000001\n', 'damaged'],
    ['MANIFEST-1\nMANIFEST-1\n', 'damaged'],
    ['', 'damaged'],
    ['MANIFEST-000002\n', 'missing'],
    [`MANIFEST-${'1'.repeat(80)}\n`, 'too_large'],
  ] as const) {
    const folder = folderOf(t, storage)
    writeFileSync(join(folder, 'CURRENT'), content)
    assert.equal(await codeOf(folder), code, content)
  }
})

test('a changed byte in a table', async (t) => {
  const table = { number: 7, blocks: [[entry(KEY, 1, 'secret-value')]] }
  const size = tableFile(table).length
  const places: Record<string, number> = {
    key: 3,
    value: 3 + KEY.length + 8 + 2,
    // The index block is the last one before the footer.
    index: size - 48 - 20,
    'checksum of the index': size - 48 - 1,
    handle: size - 48 + 2,
    magic: size - 1,
  }
  for (const [name, at] of Object.entries(places)) {
    const folder = folderOf(t, { tables: [table] })
    damage(join(folder, tableName(table)), at)
    assert.match(await codeOf(folder), /^(damaged|too_large)$/, name)
  }
  const cut = folderOf(t, { tables: [table] })
  writeFileSync(join(cut, tableName(table)), 'short')
  assert.equal(await codeOf(cut), 'damaged')
  assert.equal(await codeOf(folderOf(t, { tables: [{ ...table, compression: 'unknown' }] })), 'format')
  const unknownType = [{ ...entry(KEY, 1, 'secret-value'), type: 5 }]
  assert.equal(await codeOf(folderOf(t, { tables: [{ number: 7, blocks: [unknownType] }] })), 'format')
})

test('files that are missing, no regular files or too large', async (t) => {
  const table = { number: 7, blocks: [[entry(KEY, 1, 'one')]] }
  const storage = { logs: { 5: [put(1, 'one')] }, tables: [table] }
  assert.equal(await codeOf(join(temporaryFolder(t), 'none')), 'missing')
  for (const name of ['CURRENT', MANIFEST, tableName(table)]) {
    const folder = folderOf(t, storage)
    rmSync(join(folder, name))
    assert.equal(await codeOf(folder), 'missing', name)
  }
  for (const name of ['CURRENT', MANIFEST, logName(5), tableName(table)]) {
    const path = (folder: string) => join(folder, name)
    const linked = folderOf(t, storage)
    renameSync(path(linked), `${path(linked)}.away`)
    symlinkSync(`${path(linked)}.away`, path(linked))
    assert.equal(await codeOf(linked), 'io', `link ${name}`)

    const pipe = folderOf(t, storage)
    rmSync(path(pipe))
    assert.equal(spawnSync('/usr/bin/mkfifo', [path(pipe)]).status, 0)
    assert.equal(await codeOf(pipe), 'io', `pipe ${name}`)

    const nested = folderOf(t, storage)
    rmSync(path(nested))
    mkdirSync(path(nested))
    assert.equal(await codeOf(nested), 'io', `folder ${name}`)
  }
  for (const name of [MANIFEST, logName(5)]) {
    const large = folderOf(t, storage)
    writeFileSync(join(large, name), Buffer.alloc(32 * 1024 * 1024 + 1))
    assert.equal(await codeOf(large), 'too_large', name)
  }
})

test('a returned value has its own memory', async (t) => {
  const folder = folderOf(t, {
    logs: { 5: [put(1, 'private', 'other'), put(2, 'log'), put(3, 'private', 'z')] },
    tables: [{ number: 7, blocks: [[entry('k-table', 1, 'table'), entry('k-x', 1, 'private')]] }],
  })
  const values = await readLatest(folder, [KEY, 'k-table'])
  assert.equal(values.size, 2)
  for (const value of values.values()) {
    assert.equal(value.buffer.byteLength, value.length)
    assert.doesNotMatch(Buffer.from(value.buffer).toString('latin1'), /private/)
  }
})

test('a read changes nothing, also without write permission', async (t) => {
  const table = { number: 7, blocks: [[entry(KEY, 1, 'one')]] }
  const folder = folderOf(t, { logs: { 5: [put(2, 'two')] }, tables: [table] })
  writeFileSync(join(folder, 'LOCK'), '')
  chmodSync(join(folder, 'LOCK'), 0)
  const describe = () =>
    readdirSync(folder).map((name) => {
      const { size, mtimeNs, ctimeNs, mode } = statSync(join(folder, name), { bigint: true })
      return [name, size, mtimeNs, ctimeNs, mode].join(' ')
    })
  for (const name of readdirSync(folder)) if (name !== 'LOCK') chmodSync(join(folder, name), 0o400)
  chmodSync(folder, 0o500)
  try {
    const before = [...describe(), statSync(folder, { bigint: true }).mtimeNs]
    assert.equal(await read(folder), 'two')
    assert.deepEqual([...describe(), statSync(folder, { bigint: true }).mtimeNs], before)
  } finally {
    chmodSync(folder, 0o700)
  }
})

/** Reads while other work waits for its turn. CPU time, because other programs can make each step slower. */
async function measure(folder: string): Promise<{ total: number; longest: number }> {
  const cpuTime = () => {
    const { user, system } = process.cpuUsage()
    return user + system
  }
  const start = cpuTime()
  let last = start
  let longest = 0
  let isRunning = true
  const turn = () => {
    const time = cpuTime()
    longest = Math.max(longest, time - last)
    last = time
    if (isRunning) setImmediate(turn)
  }
  setImmediate(turn)
  try {
    assert.equal(await read(folder), 'one')
  } finally {
    isRunning = false
  }
  return { total: cpuTime() - start, longest }
}

test('a batch or a table with very many entries does not block the server', async (t) => {
  const count = 400_000
  const deletion = Buffer.concat([Buffer.from([0, KEY.length]), Buffer.from(KEY)])
  const last = Buffer.concat([Buffer.from([1, KEY.length]), Buffer.from(KEY), Buffer.from([3]), Buffer.from('one')])
  const start = batch({ sequence: 1, changes: [] })
  start.writeUInt32LE(count + 1, 8)
  const log = folderOf(t, { logs: { 5: [] } })
  writeFileSync(join(log, logName(5)), logFile([Buffer.concat([start, Buffer.alloc(count * deletion.length, deletion), last])]))
  const inLog = await measure(log)
  assert.ok(inLog.longest < inLog.total / 4, JSON.stringify(inLog))

  const entries = Array.from({ length: count / 4 }, (_, index) => entry(`a${String(index).padStart(7, '0')}`, 1, ''))
  const table = folderOf(t, { tables: [{ number: 7, blocks: [[...entries, entry(KEY, 1, 'one')]] }] })
  const inTable = await measure(table)
  assert.ok(inTable.longest < inTable.total / 3, JSON.stringify(inTable))
})

/** The same numbers in each run. */
function randomNumbers(seed: number): (max: number) => number {
  return (max) => {
    seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0
    return Math.floor((seed / 2 ** 32) * max)
  }
}

function changeBytes(content: Buffer, random: (max: number) => number): Buffer {
  const changed = Buffer.from(content)
  for (let count = 1 + random(4); count > 0; count--) changed[random(changed.length)] = random(256)
  return changed
}

test('300 files with random changed bytes give an error, no answer or an old value', async (t) => {
  const random = randomNumbers(20_300_104)
  const table = {
    number: 7,
    blocks: [[entry('a', 1, 'other'.repeat(30))], [entry(KEY, 4, 'secret-four'), entry(KEY, 3, 'secret-three'), entry('m', 1, 'm')]],
    compression: 'snappy' as const,
  }
  const folder = folderOf(t, { logs: { 5: [put(5, 'secret-five'), put(6, 'secret-six')] }, tables: [table] })
  const names = [MANIFEST, logName(5), tableName(table), 'CURRENT']
  const known = [undefined, 'secret-three', 'secret-four', 'secret-five', 'secret-six']
  const results = new Set<string>()
  const start = performance.now()
  for (let round = 0; round < 300; round++) {
    const path = join(folder, names[random(names.length)]!)
    const content = readFileSync(path)
    writeFileSync(path, changeBytes(content, random))
    try {
      const value = await read(folder)
      assert.ok(known.includes(value), `round ${round}`)
      results.add('value')
    } catch (error) {
      assert.ok(error instanceof LevelDbError, `round ${round}: ${error}`)
      assert.doesNotMatch(`${error.message} ${error.stack}`, /secret-/)
      results.add(error.code)
    }
    writeFileSync(path, content)
  }
  assert.ok(performance.now() - start < 20_000)
  assert.ok(results.has('value') && results.has('damaged'))
  assert.equal(await read(folder), 'secret-six')
})

test('random changes with a right checksum also end in a value or a LevelDbError', async (t) => {
  const random = randomNumbers(7)
  const folder = folderOf(t, { logs: { 5: [put(1, 'one')] }, tables: [{ number: 7, blocks: [[entry(KEY, 1, 'one')]] }] })
  const table = { number: 7, blocks: [[entry(KEY, 1, 'one')]] }
  const edit = Buffer.concat([
    ...[varint(2), varint(5), varint(3), varint(9), varint(4), varint(9)],
    newFileEdit(table, tableFile(table).length),
  ])
  const record = batch(put(1, 'one'))
  const text = snappy(Buffer.from('abcab'.repeat(20)))
  const start = performance.now()
  for (let round = 0; round < 1000; round++) {
    const isManifest = round % 2 === 0
    writeFileSync(join(folder, MANIFEST), logFile([isManifest ? changeBytes(edit, random) : edit]))
    writeFileSync(join(folder, logName(5)), logFile([isManifest ? record : changeBytes(record, random)]))
    for (const run of [() => read(folder), async () => decompress(changeBytes(text, random))]) {
      await run().catch((error: unknown) => assert.ok(error instanceof LevelDbError, `round ${round}: ${error}`))
    }
  }
  assert.ok(performance.now() - start < 20_000)
})
