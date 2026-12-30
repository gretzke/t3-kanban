/**
 * A worker for the tests. The first argument is a folder of the test. It writes there what it got as call-<n>.json
 * and does what answer.json says: { result?, raw?, error?, exit?, delayMs?, isStubborn?, child? }.
 */
import { spawn } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import { setTimeout as sleep } from 'node:timers/promises'

const [folder, ...args] = process.argv.slice(2)
const answer = JSON.parse(readFileSync(join(folder, 'answer.json'), 'utf8'))
if (answer.isStubborn) process.on('SIGTERM', () => {})

const call = {
  pid: process.pid,
  args,
  env: process.env,
  folder: process.cwd(),
  files: readdirSync('.'),
  input: await text(process.stdin),
}
if (answer.child) {
  // It keeps the output open and lives in a group of its own.
  const child = spawn('/bin/sh', ['-c', 'trap "" TERM; while :; do sleep 1; done', folder], { detached: true, stdio: 'inherit' })
  child.unref()
  call.child = child.pid
}

let number = 1
while (existsSync(join(folder, `call-${number}.json`))) number++
writeFileSync(join(folder, 'call.tmp'), JSON.stringify(call))
renameSync(join(folder, 'call.tmp'), join(folder, `call-${number}.json`))

await sleep(answer.delayMs ?? 0)
if (answer.error) process.stderr.write(answer.error)
process.stdout.write(answer.raw ?? JSON.stringify(answer.result ?? { result: 'nothing', log: '' }), () => {
  process.exit(answer.exit ?? 0)
})
