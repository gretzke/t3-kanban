import { constants } from 'node:fs'
import { open, readdir, type FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import { setImmediate as nextTurn } from 'node:timers/promises'

/**
 * Reads the newest values of some keys from a LevelDB folder that another program uses. It opens files only for
 * reading, never touches LOCK, and skips the values of all other keys. Format: https://github.com/google/leveldb.
 */

export type LevelDbCode = 'missing' | 'format' | 'damaged' | 'too_large' | 'io'

/** The code is the only detail, because the files are private. */
export class LevelDbError extends Error {
  readonly code: LevelDbCode

  constructor(code: LevelDbCode) {
    super(`LevelDB: ${code}`)
    this.code = code
  }
}

const MAX_BYTES = 32 * 1024 * 1024
const MAX_CURRENT_BYTES = 64
const BLOCK_BYTES = 32_768
const RECORD_HEADER_BYTES = 7
const FOOTER_BYTES = 48
const TABLE_MAGIC = 0xdb4775248b80fb57n
const LEVELS = 7
/** LevelDB writes one part of a record into each block. */
const MAX_PARTS = MAX_BYTES / BLOCK_BYTES + 1
/** After so many entries the server can do other work. */
const ENTRIES_PER_TURN = 10_000

/** Gives the newest value of each key that exists. The keys are Latin-1 texts. */
export async function readLatest(folder: string, keys: string[]): Promise<Map<string, Buffer>> {
  const wanted = keys.map((key) => Buffer.from(key, 'latin1'))
  const found: Found = new Map()
  const current = (await readSmallFile(join(folder, 'CURRENT'), MAX_CURRENT_BYTES)).toString('latin1')
  if (!/^MANIFEST-\d+\n$/.test(current)) throw new LevelDbError('damaged')
  const version = await withFile(join(folder, current.trimEnd()), MAX_BYTES, readManifest)

  for (const name of await logNames(folder, version)) {
    await withFile(join(folder, name), MAX_BYTES, async (file) => {
      for await (const batch of records(file, false)) await readBatch(batch, wanted, found)
    })
  }
  for (const { number, smallest, largest } of version.tables.values()) {
    const inRange = wanted.filter((key) => key.compare(smallest) >= 0 && key.compare(largest) <= 0)
    if (inRange.length > 0) await withTable(folder, number, (file) => readTable(file, inRange, found))
  }
  return copyValues(found)
}

/* The newest entry of each wanted key */

type Found = Map<string, { sequence: bigint; value: Buffer | null }>

const DELETION = 0
const VALUE = 1

function keepNewest(found: Found, key: Buffer, sequence: bigint, value: Buffer | null): void {
  const name = key.toString('latin1')
  const known = found.get(name)
  if (!known || sequence > known.sequence) found.set(name, { sequence, value })
}

/** A part of a buffer would keep the private data around it alive. */
function copyValues(found: Found): Map<string, Buffer> {
  const values = new Map<string, Buffer>()
  for (const [name, { value }] of found) {
    if (!value) continue
    const copy = Buffer.alloc(value.length)
    value.copy(copy)
    values.set(name, copy)
  }
  return values
}

/* Files */

interface OpenFile {
  handle: FileHandle
  /** At the start. The other program can write at the same time. */
  size: number
}

/** The whole content of a regular file. */
export function readSmallFile(path: string, maxBytes: number): Promise<Buffer> {
  return withFile(path, maxBytes, (file) => readAt(file, 0, file.size))
}

async function withFile<T>(path: string, maxBytes: number, use: (file: OpenFile) => Promise<T>): Promise<T> {
  // Without O_NONBLOCK the open of a pipe waits for ever.
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  const handle = await open(path, flags).catch(failed)
  try {
    const stats = await handle.stat().catch(failed)
    if (!stats.isFile()) throw new LevelDbError('io')
    if (stats.size > maxBytes) throw new LevelDbError('too_large')
    return await use({ handle, size: stats.size })
  } finally {
    await handle.close().catch(() => {})
  }
}

/** Older databases name their tables .sst. */
async function withTable(folder: string, number: number, use: (file: OpenFile) => Promise<void>): Promise<void> {
  const name = String(number).padStart(6, '0')
  try {
    await withFile(join(folder, `${name}.ldb`), Infinity, use)
  } catch (error) {
    if (!(error instanceof LevelDbError && error.code === 'missing')) throw error
    await withFile(join(folder, `${name}.sst`), Infinity, use)
  }
}

function failed(error: NodeJS.ErrnoException): never {
  throw new LevelDbError(error.code === 'ENOENT' ? 'missing' : 'io')
}

async function readAt({ handle, size }: OpenFile, offset: number, length: number): Promise<Buffer> {
  if (offset + length > size) throw new LevelDbError('damaged')
  const data = Buffer.alloc(length)
  let done = 0
  while (done < length) {
    const { bytesRead } = await handle.read(data, done, length - done, offset + done).catch(failed)
    if (bytesRead === 0) throw new LevelDbError('io')
    done += bytesRead
  }
  return data
}

/* Values in a buffer */

/** Reads one value after the other. Each read checks the end. */
class Cursor {
  readonly #data: Buffer
  #at = 0

  constructor(data: Buffer) {
    this.#data = data
  }

  get isAtEnd(): boolean {
    return this.#at === this.#data.length
  }

  bytes(length: number): Buffer {
    const end = this.#at + length
    if (end > this.#data.length) throw new LevelDbError('damaged')
    const part = this.#data.subarray(this.#at, end)
    this.#at = end
    return part
  }

  /** A little endian number of 1 to 4 bytes. */
  uint(length: number): number {
    return this.bytes(length).readUIntLE(0, length)
  }

  varint32(): number {
    const value = this.#varint(5)
    if (value > 0xffffffff) throw new LevelDbError('damaged')
    return value
  }

  /** Not exact above 2^53. No file is that large and no file number that high. */
  varint64(): number {
    return this.#varint(10)
  }

  text(): Buffer {
    return this.bytes(this.varint32())
  }

  #varint(maxBytes: number): number {
    let value = 0
    for (let index = 0; index < maxBytes; index++) {
      const byte = this.#data[this.#at++]
      if (byte === undefined) break
      value += (byte & 0x7f) * 2 ** (7 * index)
      if (byte < 0x80) return value
    }
    throw new LevelDbError('damaged')
  }
}

/* Checksums */

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, byte) => {
  let crc = byte
  for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? (crc >>> 1) ^ 0x82f63b78 : crc >>> 1
  return crc
})

export function crc32c(data: Buffer): number {
  let crc = 0xffffffff
  for (let index = 0; index < data.length; index++) crc = CRC_TABLE[(crc ^ data[index]!) & 0xff]! ^ (crc >>> 8)
  return ~crc >>> 0
}

/** The files have the checksums in this form. */
export function maskedCrc(data: Buffer): number {
  const crc = crc32c(data)
  return (((crc >>> 15) | (crc << 17)) + 0xa282ead8) >>> 0
}

/* Logs */

const FULL = 1
const FIRST = 2
const MIDDLE = 3
const LAST = 4

/**
 * The records of a log file. In a damaged block LevelDB skips the rest of it, so the board does the same for the logs
 * with data. A strict log, the manifest, must not have any damage. An incomplete record at the end of the file is
 * none, because the other program can write at the same time.
 */
async function* records(file: OpenFile, isStrict: boolean): AsyncGenerator<Buffer> {
  /** The parts of a record over several blocks. */
  let parts: Buffer[] | null = null
  const drop = () => {
    if (isStrict) throw new LevelDbError('damaged')
    parts = null
  }
  // A read for each block lets the server do other work in between.
  for (let start = 0; start < file.size; start += BLOCK_BYTES) {
    const block = await readAt(file, start, Math.min(BLOCK_BYTES, file.size - start))
    let at = 0
    while (block.length - at >= RECORD_HEADER_BYTES) {
      const length = block.readUInt16LE(at + 4)
      const type = block[at + 6]!
      const end = at + RECORD_HEADER_BYTES + length
      if (end > block.length && end <= BLOCK_BYTES) return
      const isGood = end <= block.length && !(type === 0 && length === 0) &&
        block.readUInt32LE(at) === maskedCrc(block.subarray(at + 6, end))
      if (!isGood) {
        drop()
        break
      }
      const data = block.subarray(at + RECORD_HEADER_BYTES, end)
      at = end
      if (type === FULL || type === FIRST) {
        if (parts) drop()
        parts = type === FIRST ? [data] : null
        if (type === FULL) yield data
      } else if (parts && parts.length < MAX_PARTS && (type === MIDDLE || type === LAST)) {
        parts.push(data)
        if (type === MIDDLE) continue
        yield Buffer.concat(parts)
        parts = null
      } else {
        drop()
      }
    }
  }
}

/** The numbers of the logs that are not in a table yet, in their order. */
async function logNames(folder: string, { logNumber, previousLogNumber }: Version): Promise<string[]> {
  const names = await readdir(folder).catch(failed)
  const isLive = (number: number) => number >= logNumber || (number === previousLogNumber && number !== 0)
  return names
    .filter((name) => /^\d+\.log$/.test(name) && isLive(Number.parseInt(name, 10)))
    .sort((a, b) => Number.parseInt(a, 10) - Number.parseInt(b, 10))
}

/** The changes of one write. Each one has the next sequence number. */
async function readBatch(batch: Buffer, wanted: Buffer[], found: Found): Promise<void> {
  const entries = new Cursor(batch)
  const sequence = entries.bytes(8).readBigUInt64LE()
  const count = entries.uint(4)
  for (let index = 0; index < count; index++) {
    if (index % ENTRIES_PER_TURN === ENTRIES_PER_TURN - 1) await nextTurn()
    const type = entries.uint(1)
    if (type !== DELETION && type !== VALUE) throw new LevelDbError('format')
    const key = entries.text()
    const value = type === VALUE ? entries.text() : null
    if (wanted.some((name) => name.equals(key))) keepNewest(found, key, sequence + BigInt(index), value)
  }
  if (!entries.isAtEnd) throw new LevelDbError('damaged')
}

/* The manifest */

interface Table {
  number: number
  /** User keys. */
  smallest: Buffer
  largest: Buffer
}

interface Version {
  logNumber: number
  previousLogNumber: number
  /** By level and number. */
  tables: Map<string, Table>
}

async function readManifest(file: OpenFile): Promise<Version> {
  const tables = new Map<string, Table>()
  let logNumber: number | null = null
  let nextFile: number | null = null
  let lastSequence: number | null = null
  let previousLogNumber = 0
  for await (const record of records(file, true)) {
    const edit = new Cursor(record)
    const level = () => {
      const value = edit.varint32()
      return value < LEVELS ? value : damaged()
    }
    while (!edit.isAtEnd) {
      const tag = edit.varint32()
      if (tag === 1) {
        if (edit.text().toString('latin1') !== 'leveldb.BytewiseComparator') throw new LevelDbError('format')
      } else if (tag === 2) {
        logNumber = edit.varint64()
      } else if (tag === 3) {
        nextFile = edit.varint64()
      } else if (tag === 4) {
        lastSequence = edit.varint64()
      } else if (tag === 5) {
        level()
        edit.text()
      } else if (tag === 6) {
        tables.delete(`${level()}/${edit.varint64()}`)
      } else if (tag === 7) {
        const place = level()
        const number = edit.varint64()
        edit.varint64()
        const [smallest, largest] = [userKey(edit.text()), userKey(edit.text())]
        tables.set(`${place}/${number}`, { number, smallest, largest })
      } else if (tag === 9) {
        previousLogNumber = edit.varint64()
      } else {
        throw new LevelDbError('format')
      }
    }
  }
  if (logNumber === null || nextFile === null || lastSequence === null) return damaged()
  return { logNumber, previousLogNumber, tables }
}

function damaged(): never {
  throw new LevelDbError('damaged')
}

/* Tables */

/** An internal key is the user key and 8 bytes with the sequence number and the type. */
function userKey(internal: Buffer): Buffer {
  return internal.length < 8 ? damaged() : internal.subarray(0, -8)
}

async function readTable(file: OpenFile, wanted: Buffer[], found: Found): Promise<void> {
  if (file.size < FOOTER_BYTES) damaged()
  const footer = await readAt(file, file.size - FOOTER_BYTES, FOOTER_BYTES)
  if (footer.readBigUInt64LE(FOOTER_BYTES - 8) !== TABLE_MAGIC) damaged()
  const handles = new Cursor(footer)
  handles.varint64()
  handles.varint64()

  // The key of an index entry is not below the keys of its block, and below the keys of the next block.
  let left = wanted
  for await (const { key, value } of blockEntries(await readBlock(file, handles))) {
    const last = userKey(key)
    const here = left.filter((name) => name.compare(last) <= 0)
    left = left.filter((name) => name.compare(last) >= 0)
    if (here.length > 0) await readEntries(await readBlock(file, new Cursor(value)), here, found)
    if (left.length === 0) return
  }
}

async function readEntries(block: Buffer, wanted: Buffer[], found: Found): Promise<void> {
  for await (const { key, value } of blockEntries(block)) {
    const name = userKey(key)
    if (!wanted.some((candidate) => candidate.equals(name))) continue
    const trailer = key.readBigUInt64LE(name.length)
    const type = Number(trailer & 0xffn)
    if (type !== DELETION && type !== VALUE) throw new LevelDbError('format')
    keepNewest(found, name, trailer >> 8n, type === VALUE ? value : null)
  }
}

/** The handle has the offset and the size. The compression type and the checksum follow the block. */
async function readBlock(file: OpenFile, handle: Cursor): Promise<Buffer> {
  const offset = handle.varint64()
  const size = handle.varint64()
  if (size > MAX_BYTES) throw new LevelDbError('too_large')
  const stored = await readAt(file, offset, size + 5)
  if (stored.readUInt32LE(size + 1) !== maskedCrc(stored.subarray(0, size + 1))) damaged()
  const data = stored.subarray(0, size)
  if (stored[size] === 0) return data
  if (stored[size] === 1) return decompress(data)
  throw new LevelDbError('format')
}

/** A key is only valid until the next entry, because each one shares its start with the one before. */
async function* blockEntries(block: Buffer): AsyncGenerator<{ key: Buffer; value: Buffer }> {
  if (block.length < 4) damaged()
  const end = block.length - 4 - 4 * block.readUInt32LE(block.length - 4)
  if (end < 0) damaged()
  const entries = new Cursor(block.subarray(0, end))
  const key = Buffer.alloc(end)
  let length = 0
  let count = 0
  while (!entries.isAtEnd) {
    if (++count % ENTRIES_PER_TURN === 0) await nextTurn()
    const shared = entries.varint32()
    const rest = entries.varint32()
    const size = entries.varint32()
    if (shared > length) damaged()
    length = shared + entries.bytes(rest).copy(key, shared)
    yield { key: key.subarray(0, length), value: entries.bytes(size) }
  }
}

/** Snappy without a frame: literals, and copies of what is already in the output. */
export function decompress(data: Buffer): Buffer {
  const input = new Cursor(data)
  const size = input.varint32()
  if (size > MAX_BYTES) throw new LevelDbError('too_large')
  const output = Buffer.alloc(size)
  let at = 0
  while (!input.isAtEnd) {
    const tag = input.uint(1)
    const kind = tag & 3
    const high = tag >> 2
    if (kind === 0) {
      const length = (high < 60 ? high : input.uint(high - 59)) + 1
      if (at + length > size) damaged()
      at += input.bytes(length).copy(output, at)
      continue
    }
    const length = kind === 1 ? (high & 7) + 4 : high + 1
    const offset = kind === 1 ? ((tag >> 5) << 8) | input.uint(1) : input.uint(kind === 2 ? 2 : 4)
    if (offset === 0 || offset > at || at + length > size) damaged()
    // A copy can overlap its own output, so it goes byte by byte.
    for (const end = at + length; at < end; at++) output[at] = output[at - offset]!
  }
  return at === size ? output : damaged()
}
