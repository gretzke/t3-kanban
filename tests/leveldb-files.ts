import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { maskedCrc } from '../src/server/leveldb.ts'

/** Writes invented LevelDB folders, as the format describes them. */

const BLOCK_BYTES = 32_768
const HEADER_BYTES = 7

export interface Entry {
  key: string
  /** Null deletes the key. */
  value: Buffer | string | null
  sequence: number
  /** Only for a type that does not exist. */
  type?: number
}

export interface Table {
  number: number
  /** One list for each data block. All of them in the order of LevelDB: by key, then the newest first. */
  blocks: Entry[][]
  level?: number
  compression?: 'none' | 'snappy' | 'unknown'
  /** The keys of the index. Default: the last key of each block. */
  separators?: Entry[]
  extension?: 'ldb' | 'sst'
}

export interface Storage {
  logNumber?: number
  previousLogNumber?: number
  /** By number: the batches of each log. */
  logs?: Record<number, Batch[]>
  tables?: Table[]
  /** Tables that an older edit of the manifest has and a newer one removes. Their files stay. */
  removed?: Table[]
  comparator?: string
  /** Bytes at the end of the last edit. */
  extraEdit?: Buffer
}

export interface Batch {
  sequence: number
  changes: { key: string; value: Buffer | string | null }[]
}

export function varint(value: number): Buffer {
  const bytes: number[] = []
  for (; value >= 0x80; value = Math.floor(value / 0x80)) bytes.push((value % 0x80) | 0x80)
  return Buffer.from([...bytes, value])
}

function bytesOf(text: string | Buffer): Buffer {
  return typeof text === 'string' ? Buffer.from(text, 'latin1') : text
}

function withLength(text: string | Buffer): Buffer {
  const bytes = bytesOf(text)
  return Buffer.concat([varint(bytes.length), bytes])
}

function uint32(value: number): Buffer {
  const bytes = Buffer.alloc(4)
  bytes.writeUInt32LE(value)
  return bytes
}

function uint64(value: bigint): Buffer {
  const bytes = Buffer.alloc(8)
  bytes.writeBigUInt64LE(value)
  return bytes
}

/** One part of a record. */
export function logPart(type: number, data: Buffer): Buffer {
  const typed = Buffer.concat([Buffer.from([type]), data])
  const length = Buffer.alloc(2)
  length.writeUInt16LE(data.length)
  return Buffer.concat([uint32(maskedCrc(typed)), length, typed])
}

export function logFile(records: Buffer[]): Buffer {
  const parts: Buffer[] = []
  let left = BLOCK_BYTES
  for (const record of records) {
    let at = 0
    let isFirst = true
    do {
      if (left < HEADER_BYTES) {
        parts.push(Buffer.alloc(left))
        left = BLOCK_BYTES
      }
      const data = record.subarray(at, at + left - HEADER_BYTES)
      at += data.length
      const isLast = at === record.length
      parts.push(logPart(isFirst ? (isLast ? 1 : 2) : isLast ? 4 : 3, data))
      left -= data.length + HEADER_BYTES
      isFirst = false
    } while (at < record.length)
  }
  return Buffer.concat(parts)
}

export function batch({ sequence, changes }: Batch): Buffer {
  return Buffer.concat([
    uint64(BigInt(sequence)),
    uint32(changes.length),
    ...changes.flatMap(({ key, value }) =>
      value === null ? [Buffer.from([0]), withLength(key)] : [Buffer.from([1]), withLength(key), withLength(value)],
    ),
  ])
}

function internalKey({ key, value, sequence, type = value === null ? 0 : 1 }: Entry): Buffer {
  return Buffer.concat([bytesOf(key), uint64(BigInt(sequence) * 256n + BigInt(type))])
}

/** The keys share their start with the one before, and every fourth one is complete. */
function block(entries: [Buffer, Buffer][]): Buffer {
  const parts: Buffer[] = []
  const restarts: number[] = []
  let size = 0
  let previous: Buffer = Buffer.alloc(0)
  entries.forEach(([key, value], index) => {
    let shared = 0
    if (index % 4 === 0) restarts.push(size)
    else while (shared < Math.min(key.length, previous.length) && key[shared] === previous[shared]) shared++
    const part = Buffer.concat([
      varint(shared),
      varint(key.length - shared),
      varint(value.length),
      key.subarray(shared),
      value,
    ])
    parts.push(part)
    size += part.length
    previous = key
  })
  return Buffer.concat([...parts, ...restarts.map(uint32), uint32(restarts.length)])
}

/** Snappy with literals and with copies for text that repeats. */
export function snappy(data: Buffer): Buffer {
  const parts = [varint(data.length)]
  let literalStart = 0
  const flush = (end: number) => {
    for (let at = literalStart; at < end; at += 65_536) {
      const literal = data.subarray(at, Math.min(end, at + 65_536))
      const length = literal.length - 1
      parts.push(length < 60 ? Buffer.from([length << 2]) : Buffer.from([61 << 2, length & 0xff, length >> 8]), literal)
    }
  }
  const seen = new Map<number, number>()
  let at = 0
  while (at + 4 <= data.length) {
    const start = data.readUInt32LE(at)
    const from = seen.get(start)
    seen.set(start, at)
    if (from === undefined || at - from > 0xffff) {
      at++
      continue
    }
    let length = 4
    while (length < 64 && at + length < data.length && data[at + length] === data[from + length]) length++
    flush(at)
    parts.push(copy(at - from, length))
    at += length
    literalStart = at
  }
  flush(data.length)
  return Buffer.concat(parts)
}

function copy(offset: number, length: number): Buffer {
  if (length <= 11 && offset < 2048) return Buffer.from([1 | ((length - 4) << 2) | ((offset >> 8) << 5), offset & 0xff])
  return Buffer.from([2 | ((length - 1) << 2), offset & 0xff, offset >> 8])
}

export function tableFile({ blocks, separators, compression = 'none' }: Table): Buffer {
  const parts: Buffer[] = []
  let size = 0
  const add = (content: Buffer): Buffer => {
    const stored = compression === 'snappy' ? snappy(content) : content
    const typed = Buffer.concat([stored, Buffer.from([{ none: 0, snappy: 1, unknown: 9 }[compression]])])
    const handle = Buffer.concat([varint(size), varint(stored.length)])
    parts.push(typed, uint32(maskedCrc(typed)))
    size += typed.length + 4
    return handle
  }
  const index = blocks.map((entries, number): [Buffer, Buffer] => {
    const handle = add(block(entries.map((entry) => [internalKey(entry), bytesOf(entry.value ?? '')])))
    return [internalKey(separators?.[number] ?? entries.at(-1)!), handle]
  })
  const metaIndex = add(block([]))
  const handles = Buffer.concat([metaIndex, add(block(index))])
  const footer = Buffer.concat([handles, Buffer.alloc(40 - handles.length), uint64(0xdb4775248b80fb57n)])
  return Buffer.concat([...parts, footer])
}

export const tableName = ({ number, extension = 'ldb' }: Table) => `${String(number).padStart(6, '0')}.${extension}`
export const logName = (number: number) => `${String(number).padStart(6, '0')}.log`
export const MANIFEST = 'MANIFEST-000001'

export function newFileEdit(table: Table, size: number): Buffer {
  const entries = table.blocks.flat()
  return Buffer.concat([
    ...[7, table.level ?? 0, table.number, size].map(varint),
    withLength(internalKey(entries[0]!)),
    withLength(internalKey(entries.at(-1)!)),
  ])
}

export function writeStorage(folder: string, storage: Storage): void {
  const { logs = {}, tables = [], removed = [], comparator = 'leveldb.BytewiseComparator' } = storage
  mkdirSync(folder, { recursive: true })
  const numbers = Object.keys(logs).map(Number)
  const newFile = (table: Table) => {
    const content = tableFile(table)
    writeFileSync(join(folder, tableName(table)), content)
    return newFileEdit(table, content.length)
  }
  const first = Buffer.concat([
    ...[varint(1), withLength(comparator), varint(2), varint(1), varint(3), varint(900), varint(4), varint(0)],
    ...removed.map(newFile),
  ])
  const second = Buffer.concat([
    ...[varint(2), varint(storage.logNumber ?? Math.min(...numbers, 900))],
    ...[varint(9), varint(storage.previousLogNumber ?? 0), varint(3), varint(901), varint(4), varint(100_000)],
    ...[varint(5), varint(1), withLength(internalKey({ key: 'pointer', value: '', sequence: 1 }))],
    ...removed.map(({ level = 0, number }) => Buffer.concat([6, level, number].map(varint))),
    ...tables.map(newFile),
    storage.extraEdit ?? Buffer.alloc(0),
  ])
  for (const number of numbers) writeFileSync(join(folder, logName(number)), logFile(logs[number]!.map(batch)))
  writeFileSync(join(folder, MANIFEST), logFile([first, second]))
  writeFileSync(join(folder, 'CURRENT'), `${MANIFEST}\n`)
}

/* What the desktop app of T3 Code writes */

export const storageKey = (name: string) => `_t3code://app\0\x01${name}`

export function storedText(text: string, encoding: 'latin1' | 'utf16le' = 'latin1'): Buffer {
  return Buffer.concat([Buffer.from([encoding === 'latin1' ? 1 : 0]), Buffer.from(text, encoding)])
}

export interface DesktopValues {
  theme?: string
  mode?: string
  followSystem?: string
  halves?: unknown
  ownThemes?: unknown
  environmentThemes?: unknown
}

const NAMES: Record<keyof DesktopValues, string> = {
  theme: 't3code:theme',
  mode: 't3code:theme-appearance-mode',
  followSystem: 't3code:theme-follow-system',
  halves: 't3code:theme-halves:v1',
  ownThemes: 't3code:themes:v1',
  environmentThemes: 't3code:environment-themes:v1',
}

/** An invented private value that must not leave the storage. */
export const PRIVATE_TEXT = 'invented-private-draft'

/** A text stays as it is, and another value becomes JSON. */
export function desktopChanges(values: DesktopValues): Batch['changes'] {
  const changes = (Object.keys(values) as (keyof DesktopValues)[]).map((name) => {
    const value = values[name]
    return { key: storageKey(NAMES[name]), value: storedText(typeof value === 'string' ? value : JSON.stringify(value)) }
  })
  return [
    { key: storageKey('t3code:drafts'), value: storedText(PRIVATE_TEXT) },
    ...changes,
    { key: storageKey('t3code:zoom'), value: storedText(PRIVATE_TEXT) },
  ]
}

export function writeDesktop(folder: string, values: DesktopValues): void {
  writeStorage(folder, { logs: { 5: [{ sequence: 1, changes: desktopChanges(values) }] } })
}
