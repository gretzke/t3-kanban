import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const PLUTIL = '/usr/bin/plutil'
const TIMEOUT_MS = 5000

const run = promisify(execFile)

/** The appearance in the global preferences of macOS. Null if the file cannot be read. */
export async function readMacAppearance(file: string): Promise<'light' | 'dark' | null> {
  try {
    await run(PLUTIL, ['-lint', '-s', '--', file], { timeout: TIMEOUT_MS })
  } catch {
    return null
  }
  try {
    const options = ['-extract', 'AppleInterfaceStyle', 'raw', '-o', '-', '--', file]
    const { stdout } = await run(PLUTIL, options, { timeout: TIMEOUT_MS })
    return stdout.trim() === 'Dark' ? 'dark' : 'light'
  } catch (error) {
    // The file is valid, so 1 means that it does not have the key. Light has none.
    return (error as { code?: unknown }).code === 1 ? 'light' : null
  }
}
