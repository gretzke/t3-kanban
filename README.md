# t3-kanban

t3-kanban is a self-hosted kanban board for [T3 Code](https://t3.codes) projects. You use the web app on your Mac, and on your phone or tablet over Tailscale. Your agents use the `kanban` command.

- A ticket that you put into Todo starts a T3 thread, and that thread works on the ticket.
- Agents create, claim, tag and comment on tickets, and move them to Review.
- Agents ask questions on the board. Your answer goes back to the thread that asked.
- Tickets, comments and questions can have photos, videos and other files.

## Requirements

- macOS
- Node.js 22.18 or newer
- T3 Code with its `t3` command in `~/.t3/bin/t3`
- Tailscale, if you want to use the board on other devices

## Install

```sh
git clone https://github.com/gretzke/t3-kanban.git
cd t3-kanban
./install.sh
```

The script builds the board and installs it to `~/.kanban`. It adds a LaunchAgent that starts the server at login and after a crash. It also links the `kanban` command to a folder on your PATH.

Then open http://127.0.0.1:4170 on your Mac.

## Other devices

The server listens only on 127.0.0.1. Tailscale Serve makes it available in your tailnet with HTTPS.

1. Allow your Tailscale login. This also updates the installation.

   ```sh
   ./install.sh --allow-login you@example.com
   ```

2. Share the board in your tailnet. The port is `tailnetPort`, not `localPort`.

   ```sh
   tailscale serve --bg --https=8443 http://127.0.0.1:4171
   ```

3. Open the `publicUrl` from the config on your phone, for example `https://my-mac.example.ts.net:8443`.

The app from the Mac App Store has no `tailscale` command on the PATH. In that case use `/Applications/Tailscale.app/Contents/MacOS/Tailscale`. Do not use Tailscale Funnel. The board refuses its requests.

## Config

The config file is `~/.kanban/config.json`. A change takes effect after a restart:

```sh
launchctl kickstart -k gui/$(id -u)/io.github.t3-kanban
```

| Key | Default | Meaning |
|---|---|---|
| `localPort` | `4170` | Port of the web app on this Mac |
| `tailnetPort` | `4171` | Port for `tailscale serve` |
| `publicUrl` | `null` | Address that other devices use. The installer fills it if Tailscale runs |
| `allowedLogins` | `[]` | Tailscale logins that can use the board from other devices |
| `t3Command` | `~/.t3/bin/t3` | Path of the `t3` command |
| `t3Database` | `~/.t3/userdata/statev2.sqlite` | Path of the T3 Code database |
| `defaultModel` | `null` | Model for new threads in projects that have no default model in T3 Code. `null` means that T3 Code decides |
| `maxRunningPerProject` | `3` | Number of picked-up tickets that run at the same time in one project. `0` turns the pickup off |
| `maxUploadMB` | `4096` | Largest upload |
| `timing` | `{}` | Intervals in milliseconds, only for tests |

An example for `defaultModel`:

```json
{ "provider": "claudeAgent", "model": "claude-opus-5-6", "options": { "effort": "high" } }
```

## How the pickup works

The board has five columns: Backlog, Todo, In progress, Review and Done. Backlog is for ideas. Todo means that an agent can take the ticket.

When you create a ticket in Todo or move it there, the server starts a T3 thread in the project of the ticket. If the ticket already had a thread, the server sends a message to that thread and starts no second one. A ticket that an agent creates or moves never starts a thread.

At most `maxRunningPerProject` picked-up tickets run in one project. The others wait in board order. A slot is free again when the ticket moves to Review, Done or Backlog, when its thread ends, or when its thread waits for your answer.

The limit applies to starts and resumes. It never holds back your comments and answers, because they go to a thread that already exists. That thread can then run in addition to the others. The server starts nothing new until the number is below the limit again.

The ticket shows a failed start, and a thread that ended while its ticket is still open. You can start the ticket again from there.

## Comments and questions

Your comment on a ticket with a thread also goes to that thread. A comment of an agent stays on the board.

An agent asks a question with 2 to 4 prepared answers. You choose one or write your own. The agent continues with other work, and the answer arrives in its thread.

The server saves each message before it sends it. After a crash it looks in the T3 Code database to find out whether the message arrived. If it cannot find out, it does not send the message again. The board then shows the message as uncertain, and you decide.

A thread that has an open request in T3 Code gets no message from the board, because T3 Code would use the message as the answer to that request. The board waits until the request is closed. If a request opens between this check and the send, the message can still answer it. The `t3` command has no way to prevent that.

## Security model

A person who can put a ticket into Todo can start an agent with full access to your Mac. These rules protect the board:

- The server listens on 127.0.0.1 and on a Unix socket that only your user can open.
- The local port and the tailnet port are separate. A request from another device cannot use the rules of the local port.
- The tailnet port accepts only the logins in `allowedLogins`. Tailscale Serve removes a forged `Tailscale-User-Login` header and sets the real one. Without a configured login the port refuses all requests.
- Other websites in your browser cannot use the board. The server checks `Host`, `Origin` and the fetch metadata, and a change needs a custom header.
- The `kanban` command uses the socket. The socket has no route to answer a question, to start a thread, to send a message to a thread, or to change a notification.
- An uploaded file never runs script in the origin of the board. HTML, SVG and PDF files are only downloads.
- The log contains no text of tickets, comments, questions and answers.

These risks remain:

- A process that runs as your user on the Mac can call the local port with forged browser headers and act as you. Such a process already has full access to your account. The separation protects against agents that use the normal interface. It does not protect against a hostile local process.
- The board reads an internal database of T3 Code. It never writes to it. A T3 Code update can break this. The board then keeps the last known projects, and an unclear message needs your decision.

## Command reference

```
kanban list [--all] [--status S]... [--tag T]... [--limit N]
kanban show KEY
kanban create TITLE [--description TEXT|-] [--status S] [--tag T]... [--attach FILE]... [--claim]
kanban edit KEY [--title T] [--description TEXT|-]
kanban claim KEY [--takeover]
kanban move KEY STATUS [--comment TEXT|-] [--attach FILE]...
kanban comment KEY TEXT|- [--attach FILE]...
kanban attach KEY FILE...
kanban tag add KEY TAG...
kanban tag remove KEY TAG...
kanban tags
kanban delete KEY --yes [--force]
kanban projects
kanban question ask QUESTION --option TEXT --option TEXT [...] [--recommend N] [--context TEXT|-]
                    [--ticket KEY] [--blocking] [--attach FILE]...
kanban question list [--all] [--status open|answered|withdrawn]
kanban question show Q-KEY
kanban question withdraw Q-KEY [--reason TEXT]
```

A ticket key looks like `DEMO-12`, a question key like `Q-3`. The statuses are `backlog`, `todo`, `in-progress`, `review` and `done`. A `-` as TEXT reads the standard input.

The command finds the project from the T3 thread or from the current folder, also in a git worktree. `--project` selects another one by name, prefix, id or path. `--json` prints the full object. `--thread` replaces the thread id from `T3CODE_THREAD_ID`.

| Exit code | Meaning |
|---|---|
| 0 | OK |
| 1 | Server or internal error |
| 2 | Wrong usage |
| 3 | Conflict, for example a ticket that another thread claimed |
| 4 | Not found |
| 5 | The server is not reachable |

## Skill for agents

The skill in `skills/kanban/SKILL.md` tells agents how to use the board. It works with Claude Code and Codex. Link it after the installation:

```sh
ln -s ~/.kanban/app/skills/kanban ~/.claude/skills/kanban
ln -s ~/.kanban/app/skills/kanban ~/.codex/skills/kanban
```

## Data and backups

All data is in `~/.kanban`: the config, the database `kanban.db`, the original files in `media`, and the logs. An update that changes the database first saves a copy in `backups`. The newest 5 copies stay. There is no other backup, so include the folder in the backup of your Mac.

## Update and uninstall

To update, get the new version and run the script again. The data and the config stay.

```sh
git pull
./install.sh
```

`./uninstall.sh` stops the server and removes the app, the LaunchAgent and the command. The data stays in `~/.kanban`.

## Limits

- The board runs on one Mac. While the Mac sleeps, the board is offline and starts no thread.
- The board depends on the output of the `t3` command and on the internal T3 Code database. Both can change with a T3 Code update.

## Development

`npm run dev` starts a demo board with invented data and a fake `t3` command on http://127.0.0.1:5180, and `npm run seed` resets its data.

`npm test` builds the app and runs all tests. They use a fake `t3` command and temporary folders. They never use `~/.kanban`.

## License

MIT
