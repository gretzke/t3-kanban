import { parseArgs } from 'node:util'
import { kanbanHome } from '../server/config.ts'
import { Client, CliError, usageError } from './client.ts'
import { COMMANDS, type Command, type Output, type Values } from './commands.ts'

const GLOBAL_OPTIONS = {
  json: { type: 'boolean' },
  project: { type: 'string' },
  thread: { type: 'string' },
  help: { type: 'boolean', short: 'h' },
} as const

const GLOBAL_HELP = `Options for all commands:
  --json          Print the API object
  --project P     Project name, prefix, id or path. Default: the project of this thread or folder
  --thread ID     T3 thread id. Default: T3CODE_THREAD_ID
  --help          Show help

STATUS is one of backlog, todo, in-progress, review, done.
The priority is one of urgent, high, medium, low.
WHEN is a date and time such as 2030-01-04T01:00. Without an offset it is the local time of this Mac.
"-" as TEXT or FILE reads the standard input. "--" ends the options.
Exit codes: 0 ok, 1 server error, 2 wrong usage, 3 conflict, 4 not found, 5 server not reachable.`

const QUESTION_NOTE = 'Only the user can answer, on the board or in a dialog of the orchestrator chat.'
const SIGN_IN_NOTE =
  'NAME is short and the same for all callers, for example codex, claude or github. Two accounts need two names, for example claude-work.'
const DISPATCHER_NOTE = '"dispatcher hand-over" is the same command as "dispatcher renew", for a dispatcher with old instructions.'
const SUB_PROJECT_NOTE = `PATH is relative to the project folder. In edit, --folder replaces the whole list, and "--folder none" empties it.
The board launches an orchestrator for a new sub-project, except with --no-chat.
Use --user-asked only if the user said it. Only the user can delete a sub-project, on the board.`
const STANDING_NOTE = `TIME is a number with m, h or d, for example 15m, 2h or 1d.
--check reads the script from FILE once. A later change of the file changes nothing.
--prs is the built-in check for open pull requests on github.com. It needs gh with a login. EVENT is approval,
comments, checks, conflict or closed, and without --on it is all of them. Reviews and comments of bots count only
with --with-bots. In edit, --prs or --check replaces the whole check.
--allow is a permission rule of Claude Code, for example "Bash(git log *)". In edit it replaces the whole list, and
"--allow none" empties it.
--env adds to the environment of "workerEnv" in the config. In edit it builds the environment again from the config
and the given values, and "--env none" keeps only those of the config. The board stores and shows the values, so use
no secrets.
--worker is a JSON list with the program and its arguments.
--for is the time from the start by the user to the end of the task, and --end-at is a date. At the end no check
starts any more. News that waits gets one last worker. In edit, "none" removes the end, and a new version keeps a
running end if its own end is the same.

Only the user can start a standing task or a new version, on the board.`

async function main(argv: string[]): Promise<void> {
  const name = commandName(argv)
  const command = COMMANDS[name]
  if (!command) {
    if (argv.length === 0 || argv.some((arg) => arg === '--help' || arg === '-h')) return print(helpFor(name))
    throw usageError(`Unknown command "${name}".`, 'Run kanban --help for all commands.')
  }
  const { values, positionals } = parse(command, argv)
  if (values.help) return print(helpFor(name))
  const args = positionals.slice(name.split(' ').length)
  const [min, max] = command.args
  if (args.length < min || args.length > max) throw usageError('Wrong number of arguments.', `Usage: kanban ${command.usage}`)

  const client = new Client(kanbanHome(), {
    project: values.project as string | undefined,
    thread: (values.thread as string | undefined) ?? process.env.T3CODE_THREAD_ID,
  })
  const output: Output = await command.run({ client, args, values: readerOf(values) })
  if (values.json) print(JSON.stringify(output.json, null, 2))
  else if (output.isExact) process.stdout.write(output.text)
  else print(output.text)
}

const COMMAND_GROUPS = ['tag', 'question', 'sign-in', 'orchestrator', 'dispatcher', 'doc', 'commit', 'standing', 'sub-project']

/** The first word, or the first two for a group. Options can stand before and between them. */
function commandName(argv: string[]): string {
  const options = Object.assign({}, ...Object.values(COMMANDS).map((command) => command.options), GLOBAL_OPTIONS)
  const { positionals } = parseArgs({ args: argv, options, strict: false, allowPositionals: true })
  const [first = '', second = ''] = positionals
  return COMMAND_GROUPS.includes(first) ? `${first} ${second}`.trim() : first
}

function parse(command: Command, argv: string[]) {
  try {
    return parseArgs({ args: argv, options: { ...command.options, ...GLOBAL_OPTIONS }, allowPositionals: true })
  } catch (error) {
    throw usageError(
      (error as Error).message,
      `Usage: kanban ${command.usage}\nA text that starts with "-" must come from the standard input, or after "--".`,
    )
  }
}

type RawValues = Record<string, string | boolean | (string | boolean)[] | undefined>

function readerOf(values: RawValues): Values {
  return {
    text: (name) => values[name] as string | undefined,
    list: (name) => (values[name] as string[] | undefined) ?? [],
    flag: (name) => values[name] === true,
  }
}

function helpFor(name: string): string {
  const [group] = name.split(' ')
  const usages = Object.entries(COMMANDS)
    .filter(([key]) => name === '' || key === name || key.startsWith(`${COMMANDS[name] ? name : group} `))
    .map(([, command]) => `  kanban ${command.usage}`)
  const lines = [name === '' ? 'Kanban board for T3 Code projects.\n' : '', 'Usage:', ...usages, '']
  if (group === 'question') lines.push(QUESTION_NOTE, '')
  if (group === 'sign-in') lines.push(SIGN_IN_NOTE, '')
  if (group === 'dispatcher') lines.push(DISPATCHER_NOTE, '')
  if (group === 'sub-project') lines.push(SUB_PROJECT_NOTE, '')
  if (group === 'standing') return [...lines, GLOBAL_HELP, '', STANDING_NOTE].join('\n').trimStart()
  return [...lines.filter((line, index) => index > 0 || line !== ''), GLOBAL_HELP].join('\n')
}

function print(text: string): void {
  process.stdout.write(`${text}\n`)
}

main(process.argv.slice(2)).catch((error: unknown) => {
  const known =
    error instanceof CliError ? error : new CliError('internal', error instanceof Error ? error.message : String(error))
  if (process.argv.includes('--json')) console.error(JSON.stringify(known.toJson(), null, 2))
  else console.error(`Error: ${known.message}${known.hint ? `\n${known.hint}` : ''}`)
  process.exitCode = known.exitCode
})
