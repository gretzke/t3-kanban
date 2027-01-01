# Install the kanban board

This file is for an agent that installs t3-kanban on the Mac of the user. Do the steps in this order. Each step has a check.

The board needs macOS, Node.js 22.18 or newer, and T3 Code. Tailscale is necessary only for the phone and other devices.

## 1. Install

```sh
git clone https://github.com/gretzke/t3-kanban.git
cd t3-kanban
./install.sh
```

The script asks nothing. If something is missing, it lists all problems, changes nothing and stops. Correct them and run it again.

Check: `kanban projects` lists the T3 Code projects of the user. If the shell does not find `kanban`, add the folder that the script names to the PATH.

## 2. Make it available on the phone

Skip this step if the user wants the board only on the Mac.

1. Find the Tailscale login of the user with `tailscale status --json`. It is the `LoginName` of the user that owns `Self`. The tailnet can have more people. Allow only the login of the user.
2. Run `./install.sh --allow-login <login>`. The script writes the login to `~/.kanban/config.json`. Never write it into a repository.
3. Run `tailscale serve status`. If port 8443 is in use, choose another free HTTPS port and set `publicUrl` in the config to it.
4. Run `tailscale serve --bg --https=8443 http://127.0.0.1:4171`. Use the `tailnetPort` of the config. Never use `localPort` here, because it has no login check. Never use Tailscale Funnel.

If `tailscale` is not on the PATH, use `/Applications/Tailscale.app/Contents/MacOS/Tailscale`.

Check: `curl -s -o /dev/null -w '%{http_code}\n' <publicUrl>` prints 200 on the Mac of the user.

## 3. Give the skills to the agents

There are two skills. `kanban` explains the board. `orchestrator` tells the top-level chat of a project how to run agents with little token use. Link both for each agent that the user has:

```sh
mkdir -p ~/.claude/skills ~/.codex/skills
ln -s ~/.kanban/app/skills/kanban ~/.claude/skills/kanban
ln -s ~/.kanban/app/skills/kanban ~/.codex/skills/kanban
ln -s ~/.kanban/app/skills/orchestrator ~/.claude/skills/orchestrator
ln -s ~/.kanban/app/skills/orchestrator ~/.codex/skills/orchestrator
```

If the user has more than one Claude config folder, make a link in each one.

Agents often do not load a skill on their own. Offer to add this section to the global instruction files, for example `~/.claude/CLAUDE.md` and `~/.codex/AGENTS.md`. Ask the user before you change these files.

```markdown
# Kanban board

The orchestrator chat of a project uses the `kanban` skill and the `orchestrator` skill, and keeps the board of the project current. A chat is the orchestrator only if I say so in the chat or choose it on the board. No other chat registers itself. Orchestrator chats: send me no status in the chat. Put questions for me on the board, unless they are urgent or block all work. Child agents create no tickets. If the board is not reachable, continue without it.
```

Check: start a new agent session. The skill list contains `kanban` and `orchestrator`.

## 4. Connect the projects

Each project has one orchestrator chat. It gets the new tickets and the comments of the user. Only the user makes a chat the orchestrator: the user chooses it in the web app, or tells a chat that it is the orchestrator now. This chat then runs `kanban orchestrator register --user-asked`. The option states a fact: the user said it in this chat. Do not register a chat for another reason.

Check: `kanban orchestrator` prints the chat.

## 5. Recommend the setting for idle threads

Skip this step if the user has no Claude provider in T3 Code.

An idle orchestrator chat becomes expensive when its prompt cache expires, because the next message reads the full context again at full price. T3 Code can compact a Claude thread above 200,000 tokens just before that.

1. Run the command in the section "Compact idle threads" of `~/.kanban/app/skills/orchestrator/SKILL.md`. It prints only this setting. Do not print another value of the settings file.
2. If a Claude provider has another value than `beforeCacheExpires`, recommend "Before the cache expires (beta)" to the user, with the reason. The place is Settings > Providers > Advanced > "Compact idle threads". Each Claude provider can have its own value.
3. Change the setting only if the user says so. If the user says no, run `touch ~/.kanban/idle-compaction-declined`. Then no agent recommends it again.

Check: the value is `beforeCacheExpires`, or the user knows the recommendation.

## 6. Tell the user

- The address on the Mac: http://127.0.0.1:4170
- The address on the phone: `publicUrl` from `~/.kanban/config.json`
- Push on an iPhone: open the address in Safari, tap Share, tap "Add to Home Screen" and keep "Open as Web App" on. Open T3 Kanban from the home screen. Open the notifications. Turn on "Push" and allow it.

## Update

```sh
git pull
./install.sh
```

The data and the config stay. `./uninstall.sh` removes the app and keeps the data in `~/.kanban`.
