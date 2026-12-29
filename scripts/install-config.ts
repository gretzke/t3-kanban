// Used by install.sh. Creates or completes config.json and prints the values for the next steps, one per line.
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { DEFAULT_CONFIG } from '../src/server/config.ts'

interface ConfigFile {
  localPort?: number
  tailnetPort?: number
  publicUrl?: string | null
  allowedLogins?: string[]
}

const [file, ...logins] = process.argv.slice(2) as [string, ...string[]]

function readTailscale(): { host: string | null; login: string } {
  try {
    const status = JSON.parse(process.env.TAILSCALE_STATUS ?? '')
    return {
      host: status.Self?.DNSName?.replace(/\.$/, '') || null,
      login: status.User?.[status.Self?.UserID]?.LoginName ?? '',
    }
  } catch {
    return { host: null, login: '' }
  }
}

function readConfig(): ConfigFile {
  if (!existsSync(file)) return structuredClone(DEFAULT_CONFIG)
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as ConfigFile
  } catch {
    console.error(`Error: ${file} is not valid JSON`)
    process.exit(1)
  }
}

const tailscale = readTailscale()
const config = readConfig()
const before = JSON.stringify(config)
if (!config.publicUrl && tailscale.host) config.publicUrl = `https://${tailscale.host}:8443`
for (const login of logins.map((value) => value.trim().toLowerCase())) {
  config.allowedLogins ??= []
  if (!config.allowedLogins.some((known) => known.toLowerCase() === login)) config.allowedLogins.push(login)
}
if (!existsSync(file) || JSON.stringify(config) !== before) {
  writeFileSync(`${file}.new`, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 })
  renameSync(`${file}.new`, file)
}

console.log(config.localPort ?? DEFAULT_CONFIG.localPort)
console.log(config.tailnetPort ?? DEFAULT_CONFIG.tailnetPort)
console.log(config.publicUrl ?? '')
console.log(config.allowedLogins && config.allowedLogins.length > 0 ? 'yes' : 'no')
console.log(tailscale.login)
