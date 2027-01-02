<div align="center">

<img src="web/public/icon.svg" width="76" alt="">

# t3-kanban

A board for all your [T3 Code](https://t3.codes) projects and their agents.<br>
It runs on your Mac, and you also use it on your phone.

[Quick start](#quick-start) · [Reference for agents](#reference-for-agents)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/hero-dark.webp">
  <img src="docs/images/hero-light.webp" width="1000" alt="The board on a Mac shows the questions and the running work of six projects. A phone next to it shows one question with three answers.">
</picture>

</div>

## See what each project does

All projects are on one board. You see what the agents work on, for how long, and what waits for you. Point at Board to change the project. The page of a project shows its columns, its docs and your last answers.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/project-dark.webp">
  <img src="docs/images/project-light.webp" alt="The board of one project, with the columns Todo, In progress, Review, Backlog and Done.">
</picture>

## Answer from the phone

An agent that needs a decision asks on the board. It writes two to four answers and can recommend one. Tap an answer and send it, and the next question opens. You can also write your own answer. It goes to the chat that asked.

<div align="center">
<picture>
  <source media="(prefers-reduced-motion: reduce) and (prefers-color-scheme: dark)" srcset="docs/images/answer-still-dark.webp">
  <source media="(prefers-reduced-motion: reduce)" srcset="docs/images/answer-still-light.webp">
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/answer-dark.webp">
  <img src="docs/images/answer-light.webp" width="320" alt="Two questions get an answer on a phone. After each answer the next question opens.">
</picture>
</div>

## Write a ticket, and an agent starts

Say what you want, add a photo and choose a priority. If the ticket belongs to a sub-project with its own orchestrator, the board sends it there. Otherwise it goes to the main orchestrator. The orchestrator gives it to an agent. An urgent ticket goes first. If you leave the form, your text stays as a draft, and you can finish it on another device. The comments tell you what the agent found and what it did.

<div align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/new-ticket-dark.webp">
  <img src="docs/images/new-ticket-light.webp" width="640" alt="Two phones. The first one shows the form for a new ticket with a photo. The second one shows the same ticket with a comment of the agent.">
</picture>
</div>

## Follow a large ticket

An agent can split a ticket into sub-tickets, so you see how much is done. The comments, the commits and your answers are on the same page.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/ticket-dark.webp">
  <img src="docs/images/ticket-light.webp" alt="A ticket with five sub-tickets, three of them done. The comments and the commits are next to it.">
</picture>

## Know why the code is like this

Agents save their design docs and commits with the ticket. Months later, `kanban lookup` takes a file or a commit and lists the tickets, the docs and your answers that explain it.

<div align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/doc-dark.webp">
  <img src="docs/images/doc-light.webp" width="720" alt="A design doc with a table. A menu shows its version, and a link goes to its ticket.">
</picture>
</div>

## Work that starts without you

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/later-dark.webp">
  <img src="docs/images/later-light.webp" alt="Three phones. A standing task with its last runs, a ticket that starts on 12 March at 7:00, and the notifications with push turned on.">
</picture>

- Standing tasks: a small script looks for news, for example each morning. An agent starts only if there is news, and only with the permissions that you approved.
- Start times: write the ticket today and let it start on Friday at 7:00. If the Mac sleeps at that time, the ticket starts after the wake.
- Push: your phone tells you about a new question and about a ticket that needs your review. A tap opens it.

## Your theme

The board looks like your T3 Code, in light and in dark. If you change the theme there, the board follows. You can also select one of six themes for the board only.

<img src="docs/images/themes.webp" alt="The board in the themes T3 Code, T3 Chat, Grove, Ocean, Ember and Iris, each one in light and in dark.">

## Quick start

You need a Mac with Node.js 22.18 or newer and T3 Code. For the phone you also need [Tailscale](https://tailscale.com).

```sh
git clone https://github.com/gretzke/t3-kanban.git
cd t3-kanban
./install.sh
```

Then open http://127.0.0.1:4170 and choose the main chat of a project. Your agents learn the board from [two skills](#skill-for-agents). To use the board on your phone, follow [Other devices](#other-devices). If you use Claude, set “Compact idle threads” in the provider settings of T3 Code to “Before the cache expires (beta)”, because a thread with an expired cache reads its full context again at full price.

An agent can also do all of this. Send it this text:

```text
Install the board from https://github.com/gretzke/t3-kanban for me. Follow skills/kanban/INSTALL.md.
```

## Reference for agents

t3-kanban is a self-hosted kanban board for [T3 Code](https://t3.codes) projects. You use the web app on your Mac, and on your phone or tablet over Tailscale. Your agents use the `kanban` command.

If you are an agent and the user wants you to install the board, follow [skills/kanban/INSTALL.md](skills/kanban/INSTALL.md). If you want to use the board, follow [skills/kanban/SKILL.md](skills/kanban/SKILL.md).

- A project can have a main orchestrator chat in T3 Code. New Todo tickets and your comments go to that chat, and it decides who works on them.
- A large project can have [sub-projects](#sub-projects), and each one can have its own orchestrator chat.
- Agents create, claim, tag and comment on tickets, and move them to Done.
- Agents ask questions on the board. Your answer goes back to the thread that asked.
- Tickets, comments and questions can have photos, videos and other files.
- A ticket keeps its rationale: design docs with all versions, its commits and your answers. An agent finds them later from a file or a commit.
- A ticket can have sub-tickets, one level deep.
- A ticket can have a start time. The board then gives it to the orchestrator chat at that time.
- A ticket has a priority. The columns sort by it, and an urgent ticket reaches the chat at once.
- A standing task runs a check on the Mac again and again, and starts an agent only when the check has news.
- `kanban agents` shows what the agents of a project do, and the board tells the orchestrator chat when one stalls.
- Finished tickets move to an archive.

### Requirements

- macOS
- Node.js 22.18 or newer
- T3 Code with its `t3` command in `~/.t3/bin/t3`
- Tailscale, if you want to use the board on other devices

### Install

```sh
git clone https://github.com/gretzke/t3-kanban.git
cd t3-kanban
./install.sh
```

The script builds the board and installs it to `~/.kanban`. It adds a LaunchAgent that starts the server at login and after a crash. It also links the `kanban` command to a folder on your PATH.

The script asks no questions. Before it changes anything, it checks the requirements. If something is missing, it prints all missing items with what to do, and stops. A missing `t3` command is only a warning.

Then open http://127.0.0.1:4170 on your Mac.

### Orchestrator chat

The board sends new work to one chat of the project, the orchestrator chat. If the project has [sub-projects](#sub-projects), each of them can have its own one. You decide which chat this is. There are two ways:

- Tell a chat of the project that it is the orchestrator now. It then runs `kanban orchestrator register --user-asked`.
- Open “Board” in the web app. Use the chat button next to the project or sub-project. Choose an existing chat or select “Launch orchestrator”. Use the pencil to change the chat.

When you confirm the launch, the board of the project or sub-project opens. It shows “Launching…” until the chat link is ready. If you see “Launch failed”, select “Try again”. The board names the chat `<project> orchestrator` or `<project> <sub-project> orchestrator`. It can shorten a long project name to keep the title within 200 characters.

On the board, tap the chat button next to the project name to open its chat. If only the sub-projects have a chat, the button opens the chat of a sub-project, or a list if there are several. In the overview, it opens the chat of the sub-project directly if all tickets below the project name belong to it.

The option `--user-asked` states a fact: you said it in this chat. Without the option the command refuses, so that no chat becomes the orchestrator on its own. A chat that is registered already does not need it.

A second chat can take over only with `kanban orchestrator register --user-asked --replace`, or if you choose it in the web app. `--replace` is not necessary if the registered chat is settled, archived or deleted. A delegated thread cannot be the orchestrator chat.

Without an orchestrator chat, tickets and comments wait on the board. They go out when a chat registers.

A chat that is settled, archived or deleted in T3 Code is not the orchestrator chat, but it stays registered. Its tickets and comments wait on the board. For the chat of a [sub-project](#sub-projects), the table in that section says who gets them. When you reopen the chat, it is the orchestrator chat again and everything that waits goes out once. A new message in the chat also reopens it. The board never writes to the registered chat while it is settled, because this would reopen it. If the project has no dispatcher and no registered chat, or only an archived or deleted one, the answer to a question of a former chat still goes to that former chat, and this reopens it.

T3 Code can settle idle chats itself. The setting is "Auto-settle inactive threads", 7 days by default. With a [dispatcher](#dispatcher) the chat is often idle for a long time, and after a settle the board keeps all messages. So switch the setting off, or look at the chat before that time.

The board launches an orchestrator in two cases only:

- A ticket with a [start time](#start-later) is due and the project has no orchestrator chat, or only an archived or deleted one. A settled chat causes no new chat.
- You ask the board for a new chat, or an agent creates a [sub-project](#sub-projects) because you told it to. The new chat then replaces a settled, archived or deleted one.

### Dispatcher

Each message of the board starts a turn in the orchestrator chat, also while you talk with it. A dispatcher prevents that. It is a background agent below the orchestrator chat that gets the messages of the board in place of the chat. Then only you start turns in the chat. Three things can still start a turn in the chat. These are a message that you order with `Start again` (see below), a [blocking question](#comments-and-questions) and an [ended sign-in](#ended-sign-in). A dispatcher is optional.

T3 Code wakes an agent when an agent that it started ends a turn. So the dispatcher must not be directly below the chat. An agent between them, the buffer, takes these wakes and does nothing else:

```
orchestrator chat > buffer > dispatcher > agents that do the work
```

The chat starts the buffer, the buffer starts the dispatcher, and the dispatcher runs `kanban dispatcher register`. The board refuses a thread that is directly below the chat or not below it. The first end of a new buffer wakes the chat one time. After that, no end of a dispatcher does. Another dispatcher takes over with `--replace`. `--replace` is not necessary if the present one is lost or has handed over. `kanban dispatcher remove` sends the messages to the chat again. If another orchestrator chat takes over, the project has no dispatcher until one registers.

If the orchestrator chat is settled in T3 Code, the dispatcher gets nothing and the board keeps the messages until you reopen the chat. If the chat is archived or deleted, the dispatcher still gets them.

| Message | Receiver with a dispatcher |
|---|---|
| Ticket in Todo, urgent ticket, comment, ticket with a start time | Dispatcher |
| [Stalled agent](#agents) | Dispatcher |
| [Token saver](#token-saver) changed while agents are running | Dispatcher |
| Answer to a question of the chat, or of a dispatcher of the project | Dispatcher |
| Answer to a question of another agent | That agent |
| Blocking question | Orchestrator chat |
| [Ended sign-in](#ended-sign-in) | Orchestrator chat |
| Renewal and wake of the dispatcher | Dispatcher |
| `Start again` for a lost dispatcher | Dispatcher or orchestrator chat, see below |

The chat tells the dispatcher what you decided with `kanban dispatcher send`. `kanban dispatcher` shows the dispatcher and the last 10 of these messages, so a new dispatcher can read what the chat told the one before.

If the last turn of the dispatcher failed and nothing starts for 10 minutes, the board wakes the dispatcher with a message to its thread. If this turn fails too, the board does that once more after 10 minutes. A completed turn ends this, and the next failure is a new one.

A dispatcher is lost if its thread is archived or deleted, if it [stalled](#agents), or if both wakes failed. The board then keeps its messages and shows `Dispatcher lost`. It sends no message about that, also not to the chat. The messages go out when the dispatcher works again, when another one registers, or after `kanban dispatcher remove`. A message of the chat also goes to a lost dispatcher that still exists, because it can start that agent again.

`Start again` is next to `Dispatcher lost`, in the window of the orchestrator chat and at each ticket that waits. After failed wakes, the first click wakes the dispatcher once more. If that does not help, and in all other cases, the click sends one message to the orchestrator chat, which asks for a new dispatcher. The board cannot restore an archived thread or stop a turn itself.

A dispatcher with a large context gets an empty one in the same thread. From `dispatcherMaxTokens` on, each message of the board to it asks for that. The dispatcher then writes the open work into the tickets and runs `kanban dispatcher renew`. Its agents can continue, and their end still wakes it. The command refuses while the dispatcher has a background task or while one more message is on its way. After the turn, the board sends two messages directly after each other. The first one is a command of the provider: `/clear` for Claude, or `/compact` for Codex, which keeps a summary. The second one says how to continue and has the first task of the thread. All other messages wait for these two. Between two renewals there are at least 30 minutes.

For all other providers the board knows no such command, so the dispatcher hands over to a fresh one with the same command. It must wait until none of its agents works. After the command, the board keeps all messages, and the dispatcher ends its turn with the text `REPLACE`. This wakes the buffer, and the buffer starts the next dispatcher. When the next one registers, it gets what the board kept. If none registers for 10 minutes, the board wakes the old one, and it is the dispatcher again. If something wakes the old dispatcher before that, it passes that on with `kanban dispatcher send`. If the project has no dispatcher then, the chat gets this message.

`kanban dispatcher hand-over` is the same command as `kanban dispatcher renew`. It stays for dispatchers with old instructions.

With `"dispatcher": "offer"` in the [config](#config), the board asks each orchestrator chat to set up a dispatcher, also the ones of [sub-projects](#sub-projects). The request is a paragraph in the next message to the chat, so an idle chat is not woken. Each part of a project counts on its own: a part that ever had a dispatcher gets no request, also after `kanban dispatcher remove`. So to refuse for one part, let an agent register a dispatcher there and remove it. To refuse for all projects, set the key to `"off"`.

This depends on how T3 Code wakes agents. T3 Code does not document that, and an update can change it.

### Sub-projects

A sub-project is a part of a project, for example the web app of a large repository. It has a name, a responsibility and folders. It can have its own orchestrator chat with its own [dispatcher](#dispatcher) and agents. The rest of the project is the main part. A project can have 20 sub-projects, one level deep.

In “Board”, choose “New sub-project” below the project. Enter a name, then describe its responsibility or add a folder. Choose an existing chat or keep “Launch orchestrator”. The board opens the new sub-project. For a new orchestrator, it shows “Launching…” and then the chat link. If you see “Launch failed”, select “Try again”.

Select a project to see the whole project, or a sub-project to see its tickets and questions. “New ticket” uses the selected sub-project. You can change it when you create or edit the ticket. To edit or delete a sub-project, open the menu next to its name on the board and choose “Edit sub-project”.

Each board has its own address, for example `/b/DEMO` for a project and `/b/DEMO/3-web` for a sub-project. You can bookmark it. A reload stays on the same board. The app on the home screen opens the last board.

You can also tell an orchestrator chat of the project to create one. A responsibility or a folder is necessary:

```sh
kanban sub-project create Web --user-asked --responsible-for "All pages of the shop" --folder apps/web
```

The board then launches an orchestrator for the sub-project and tells it what it is responsible for. Use `--no-chat` to skip the launch. An agent can launch 5 orchestrators for a project in 24 hours in this way.

A chat that exists already can also be the orchestrator chat of a sub-project. Tell this chat, and it runs one of the next commands. The first one is for a sub-project that exists. The second one creates the sub-project. The command refuses a responsibility or a folder for a sub-project that exists. The main orchestrator chat stays as it is.

```sh
kanban orchestrator register --user-asked --sub-project Web
kanban orchestrator register --user-asked --sub-project Web --responsible-for "All pages of the shop"
```

The main orchestrator gets one message about a new sub-project that it did not create. It can then change the responsibility and give tickets to the sub-project:

```sh
kanban sub-project edit Web --responsible-for "All pages of the shop, and their tests"
kanban edit DEMO-12 --sub-project Web
kanban edit DEMO-12 --sub-project none
```

A sub-ticket always has the sub-project of its parent. The keys stay the same, because all parts of a project share one prefix.

The first row of this table that is true decides who gets a ticket or a comment of a sub-project:

| Sub-project | Receiver |
|---|---|
| The board is launching its orchestrator | Nobody. The messages wait for the new chat |
| Its chat is open | Its dispatcher, or its chat if it has no dispatcher |
| Its chat is archived or deleted, and its dispatcher works | Its dispatcher |
| Its chat is archived or deleted, and its dispatcher handed over | Nobody. The board keeps the messages for the next dispatcher |
| All other cases, for example a settled chat | The orchestrator of the main part |

If the main part has no orchestrator either, the message waits for the first chat that can get it. A message to the main part names the sub-project. An answer to a question of a chat or a dispatcher follows the same table. An answer to a question of another agent goes to that agent. Stalled agents and a lost dispatcher stay in their part of the project. A ticket of the main part never goes to a sub-project.

If you settle the chat of a sub-project, the main orchestrator gets its new tickets. After you reopen the chat, the next ticket goes to it again. The tickets that main got stay with main.

If a ticket gets another sub-project and thus another receiver, the new receiver gets the ticket if it is free and in Todo. A message to the old receiver that did not leave yet is cancelled. A new chat of a sub-project also gets its free tickets in Todo, except the ones that a chat or a dispatcher of this sub-project already got.

In the chat and the dispatcher of a sub-project, `kanban list` shows and `kanban create` uses this sub-project. `kanban list --whole-project` shows all tickets, and `--sub-project NAME` or `--sub-project none` selects one part.

Only you can delete a sub-project. Its tickets, with their comments and docs, go to the main part. The main orchestrator gets the free ones in Todo. The chat stays in T3 Code as a normal chat. No agent can delete a sub-project.

### Other devices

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

### Push notifications

The board can send a push to your devices for each new question, each review and each failed delivery. A review is a ticket without a parent that an agent moves to Review, or a ticket in Review that an agent restores from the archive. A sub-ticket sends no push for a review, and your own moves and restores send none. Turn on "Push" on the notifications screen of each device. A tap on the push opens the question or the ticket.

A [blocking question](#comments-and-questions) appears on the notifications screen at once. You get no push while the orchestrator chat asks you. If the board must ask you itself, the push goes out at once, also if you work at the Mac.

If you work at the Mac when another notification arrives, its push waits up to 5 minutes by default. You can change this time with [`pushHoldMinutes`](#config). The board checks every 30 seconds whether the wait is over.

If you read the notification, answer the question or move the ticket out of Review during the wait, no push goes out. The same applies if the reason for the notification ends in another way. If you leave the Mac or lock it, the push goes out soon after that.

The board counts you as present if the last input on the Mac was less than 2 minutes ago and the Mac is not locked. Without this information the push goes out at once. A browser that uses the local address of the board on this Mac gets its push without a wait.

A notification goes away when its reason is over. The wait avoids many pushes for such notifications. A push that already arrived stays on the device until the next push or until you open the app there, because iOS allows no push without a visible notification. The next push closes the ones that are over if the browser of the device allows this in the background. This is tested with Chromium, but not on an iPhone. An iPhone can keep a push that is less than 30 seconds old until a later push. The app also closes the ones that are over when you open it. The badge of the icon also changes only with the next push or in the app.

An iPhone or iPad needs iOS 16.4 or newer and the web app on the home screen:

1. Open the `publicUrl` in Safari.
2. Tap Share, then "Add to Home Screen". Keep "Open as Web App" on.
3. Open T3 Kanban from the home screen.
4. Open the notifications screen, turn on "Push" and allow notifications.

From iOS 18.4, a tap opens the correct page. An older version can open the start page. If you remove the icon from the home screen, push is off for that device.

Each push goes through the push service of the browser, for example the one of Apple, Google or Mozilla. The server encrypts the text for your device, so the push service cannot read it. The push service sees the address of the device, the time, the size and the public key of the board. A push arrives without Tailscale, but the page opens only in your tailnet.

Some browsers have no working push service, although they offer push. Then the switch is gray, and the reason shows when you point to it, tap it or move the keyboard focus to it. The browser keeps this result until its next version. If notifications are already allowed, the notifications screen finds this out without a tap in a browser based on Chromium. It makes a push subscription in the browser and removes it again. If such a browser on a computer gives no answer for 90 seconds, the server sends one empty request to the push service of Google, to see whether the connection is the reason.

The lock screen can show the text of a push. It has the key and the start of the question or of the ticket title. A push for a new question also has the name of the project and of the [sub-project](#sub-projects). The text never has the context of a question, an answer or an error text.

The private key for push is in `~/.kanban/push-key.json`. If you delete this file, the server makes a new key at the next start. You must then turn on push again on each device. If the file is damaged, push is off, and the log names the file.

### Theme

By default the board has the theme of T3 Code on this Mac, with the same light or dark mode. All devices show the same. If T3 Code follows the system, the board follows the appearance of this Mac, also on your phone. A change in T3 Code reaches an open board in about a minute, because T3 Code writes it to its files after some seconds and the board looks every 20 seconds.

On the board, open Settings next to Filter. Theme and Appearance apply to all devices. Both start at Same as T3 Code. For Theme you can also select T3 Code (the stock theme), T3 Chat, Grove, Ocean, Ember or Iris. For Appearance you can also select System, Light or Dark. With System each device uses its own appearance.

The board uses the first of these sources that has a theme:

1. The choice in the desktop app. The board reads it from the files in `t3DesktopStorage`.
2. The default theme of the T3 Code environment: `settings.json` and `themes/` in the folder of `t3Database`.
3. The stock look of T3 Code.

The board opens these files only for reading. It uses only the values for the theme and keeps nothing else, and no other value goes into the database, the log or a page. The storage of the desktop app has an internal format, so an update of T3 Code can break this. The board then keeps the last theme and writes the line `theme.unreadable` to the log.

Of a theme that is not built in, the board uses only the colors, and not fonts, images or CSS. A color must be `#` with 3, 4, 6 or 8 digits, `rgb()`, `hsl()` or `oklch()` with plain numbers, `black` or `white`. In place of another value the board uses the color of T3 Chat. If a text is hard to read on its background, the board makes the color lighter or darker.

An installed web app can keep its old color at the launch until you install it again.

### Config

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
| `t3Caches` | `~/.t3/caches` | Folder with the usage limits of T3 Code |
| `t3DesktopStorage` | `~/Library/Application Support/t3code-v2/Local Storage/leveldb` | Folder with the storage of the T3 Code desktop app, for the [theme](#theme) |
| `macPreferences` | `~/Library/Preferences/.GlobalPreferences.plist` | File with the appearance of this Mac |
| `maxUploadMB` | `4096` | Largest upload |
| `pushHoldMinutes` | `5` | Longest wait in minutes for a [push](#push-notifications) while you are at the Mac. From 0 to 720. `0` switches the wait off |
| `allowChildOrchestrator` | `false` | Lets a delegated thread be the orchestrator chat, only for tests |
| `dispatcher` | `"off"` | `"offer"` asks the orchestrator chat of each project and [sub-project](#sub-projects) that never had a [dispatcher](#dispatcher) to set one up |
| `dispatcherMaxTokens` | `100000` | Size of the context, in tokens, from which a [dispatcher](#dispatcher) gets an empty one, or hands over to a fresh dispatcher. From 80000 to 10000000, because a fresh dispatcher can have 60000 to 75000 tokens after one small ticket |
| `connectionChecks` | an address of Apple and one of Google | Addresses that show whether the Mac is online. The board asks them only while a ticket with a start time is due and not late, before it sends such a ticket, before it launches an orchestrator, before it renews or wakes a [dispatcher](#dispatcher), before it asks the orchestrator chat for a new one, for a [blocking question](#comments-and-questions) or for an [ended sign-in](#ended-sign-in), and before each run of an active [standing task](#standing-tasks). The request is a `GET` without data about you, your projects or the board. The operator of the address sees the IP address of your Mac. An address must not contain a user name or a password. `[]` switches the check off, and the board then always counts as online |
| `workerCommand` | `claude -p` with only the approved permissions | Program and arguments of the worker of a new [standing task](#standing-tasks), as a list of texts. `{model}`, `{tools}`, `{settings}` and `{schema}` are replaced at each start |
| `workerModel` | `sonnet` | Model of the worker |
| `workerEnv` | `{}` | Environment of the check and of the worker, for example `CLAUDE_CONFIG_DIR`. Without a `PATH` the board uses the usual folders for programs |
| `timing` | `{}` | Intervals in milliseconds. You can change `dispatcherLostMs` (10 minutes, see [Dispatcher](#dispatcher)) and the values that start with `agent`, see [Agents](#agents). All others are only for tests |

### How a ticket reaches an agent

The board has five columns: Backlog, Todo, In progress, Review and Done. Backlog is for ideas. Todo means that an agent can take the ticket. Agents move finished work to Done. They use Review only for a test that you must do yourself.

When you create a ticket in Todo or move it there, the server sends its key and title to the orchestrator chat. The chat reads the ticket with `kanban show`. It then does the work itself or gives it to another agent. A ticket that an agent creates or moves causes no message, except when it has a start time or comes from a [standing task](#standing-tasks). There is one more exception in a project with [sub-projects](#sub-projects): the orchestrator of a part gets a free ticket in Todo if an agent gives it to that part, or if the orchestrator of another part puts it there.

The server waits 10 seconds after each new ticket or comment, but not longer than 30 seconds in total. Close tickets and comments thus arrive as one message with at most 20 entries. A ticket that leaves Todo before the send is not in the message. A message with an [urgent](#priority) ticket does not wait the 10 seconds.

The form for a new ticket saves its text as a draft while you type, also if you leave the form. The list of drafts is next to the form, and on a phone behind the button at the top. You can continue a draft on another device. If two devices change the same draft, the board keeps both texts as separate drafts. A draft disappears when you create its ticket, delete it or remove its text. Agents cannot see drafts.

An agent claims a ticket with `kanban claim` before it starts. A second claim fails, also from the same chat. A ticket that goes back to Todo or Backlog is free again.

### Start later

A ticket in Backlog can have a start time. At that time the board moves it to Todo and tells the orchestrator chat, also if an agent set the time.

```sh
kanban create "Send the report" --start-at 2030-01-04T01:00
kanban edit DEMO-12 --start-at none
kanban list --scheduled
```

A move out of Backlog, a claim and the archive remove the time. The time is an instant: a later change of the time zone or of daylight saving time does not move it. A local time that occurs twice is the first one.

If the Mac sleeps, the server is off or there is no connection, the ticket starts when all of them are back. The start counts only when somebody claims the ticket or moves it out of Todo. If the turn of the chat fails before that, the board sends the ticket again after 1, 5, 30 and 120 minutes, and after a usage limit not before its end. It sends a ticket at most 5 times on its own, and each Retry sends it once more. It does not send it again if the turn completed or if you stopped it. If a turn was cancelled before it ran, the board does not send the ticket again, but you get a notification.

If the project has no orchestrator chat, or if its chat is archived or deleted, the board launches one orchestrator and registers it. A settled chat causes no new chat: the ticket waits until you reopen that chat or choose another one. A project that is archived in T3 Code gets no chat. A due ticket of a [sub-project](#sub-projects) launches an orchestrator for the main part, and only if no orchestrator can get it and you settled none of the two chats. The board tries this at most once an hour and three times in 24 hours. You get one notification if a limit is reached, if a message does not arrive, or if nobody takes the ticket in 24 hours of online time.

### Standing tasks

A standing task is a rule that the board follows for a project, for example "look for new releases". It has three levels: a check, a worker and your agents. The check is a script that runs at an interval and prints only news, without a model. News starts one worker, an agent with fresh context that does what your instructions allow.

Your chat creates the task with `kanban standing create`. Only you can start it, in the web app. You approve the instructions, the permissions, the text of the script, the command and environment of the worker, the times and the limits. Each change makes a new version, and the task pauses until you start that version.

```sh
kanban standing create "Watch the releases" --check new-tags.sh --every 1h \
  --allow "Bash(gh release view * --repo acme/shop)" \
  --instructions "Read the notes of each new release. If one breaks our API, make a ticket with priority: high."
```

This is the check:

```sh
#!/bin/sh
touch "$KANBAN_STATE"
git ls-remote --tags https://github.com/acme/shop.git > all || exit 1
cut -f 2 all | sort > new
comm -13 "$KANBAN_STATE" new
mv new "$KANBAN_STATE"
```

`KANBAN_STATE` is the path of a file that the board keeps from one good check to the next. Exit code 0 is a good check, and its output is the news. Exit code 4 means that a login is missing, and each other code is a failure.

A worker ends with one result: `nothing`, `done`, `ticket` or `question`. A ticket goes to the orchestrator chat, with the priority `medium` or one that your instructions declare as in the example. Your answer to a question goes to the next worker. `kanban standing pause S-1 --until 2030-01-04T08:00` lets the checks go on, and at that time one worker gets all news.

A task can end by itself. `--for 24h` ends it 24 hours after you start it, and `--end-at 2030-01-04T10:00` ends it at that time. The end is a part of the version that you approve. A pause does not move it. A new version with the same end keeps the time that already runs, and a new version with another end sets the time again when you start it. After the end no check starts, and you cannot start the task again. A check or a worker that already runs still finishes. News that waits gets one last worker, which knows that it is the last one, so your instructions can ask it for a summary. If no news waits at the end, no last worker starts. A task that is paused at its end gets no last worker either.

After 1 and 2 failures in a row the board tries again after 5 and 30 minutes, and after 3 it pauses the task and sends you a notification. A missing login gets one more try after a minute. At a usage limit the news waits until the reset. By default a task starts at most 20 workers in a day.

The worker is Claude Code by default. A new version takes `workerCommand`, `workerModel` and `workerEnv` from the [config](#config) and keeps them, so a later change of the config does not change the task. For another agent, use a small script with `--worker` that reads the prompt from the standard input and prints the result as JSON. Such a script has no limits from the permissions, except the ones that it sets itself.

#### Pull requests

`--prs` is a check that the board brings with it. It watches the open pull requests of up to 20 repositories on github.com, of one author, or both. It needs the [`gh`](https://cli.github.com) command with a login. An empty check costs one call of `gh` for each 25 pull requests, and a few more if some of them are approved or not in the search any more.

```sh
kanban standing create "Merge what is approved" --prs --repo acme/shop --every 5m \
  --allow "Bash(gh pr view * --repo acme/shop *)" \
  --allow "Bash(gh pr merge * --repo acme/shop --squash --match-head-commit *)" \
  --instructions - <<'END'
Look at each pull request in the data.

- Merge it only if all of this is true in the data: isComplete is true, reviewDecision is APPROVED or null, an approval
  has isHead true, isDraft is false, checks is passed, mergeable is MERGEABLE, unresolvedThreads is 0, and no news asks
  for a change.
  Then look again with this command:
  `gh pr view NUMBER --repo acme/shop --json state,isDraft,headRefOid,mergeable,reviewDecision,reviews,comments,statusCheckRollup`
  state is OPEN, headRefOid is headCommit of the data, isDraft is false, mergeable is MERGEABLE, and reviewDecision is
  APPROVED or empty. For each person only the newest review that is not COMMENTED counts. One of the persons in approvals has
  APPROVED for headCommit there, and nobody has CHANGES_REQUESTED. No check failed, and none still runs.
  No review and no comment there asks for a change that is still open. An earlier worker can have seen such a text, so it
  is not always in the data. If this is not clear, do not merge, and give the result question.
  Then run `gh pr merge NUMBER --repo acme/shop --squash --match-head-commit HEADCOMMIT` with headCommit of the data.
- If a review or a comment asks for a change, make one ticket. Name the pull request, and quote each finding with its
  link, file and line.
- In all other cases there is nothing to do.
END
```

In a repository that requires no reviews, `reviewDecision` is null in the data and empty in the output of `gh pr view`. So the example also needs an approval of the head commit. The star at the end of a permission also allows more options, for example `--admin`, so a login without admin rights and a protected branch are the real limit.

These events are news. `--on` chooses some of them, and you can use it more than once:

- `approval`: a person with write access approves. An approved pull request is news again when its checks have ended and its head commit, checks, conflicts, draft state, review decision or open threads are different from the last time. So a worker hears of it when it becomes ready.
- `comments`: a review with a text or with requested changes, a comment, or a comment in an open thread.
- `checks`: the checks of the head commit fail, or they pass after a failure.
- `conflict`: the branch has a conflict with its base.
- `closed`: somebody else than you merges the pull request, or it closes without a merge.

The first check also reports what waits already. A repository that does not exist or has a new name is a failure of the check. Reviews, comments and threads of bots do not count without `--with-bots`, but the result of a check always counts. Reviews and comments that you write with the login of `gh` are no news, because your agents write with the same login. Your own approval and your open threads count.

The output has one line of JSON for each pull request. If `isComplete` is false, more news of this pull request comes with the next check. `headCommit` is the commit that the check saw, and each approval names its commit. With `--match-head-commit` GitHub refuses the merge if somebody pushed after that. The worker runs in an empty folder, so each command needs `--repo`. It cannot write a comment on GitHub unless a permission names such a command.

### Priority

A ticket is `urgent`, `high`, `medium` or `low`. The default is `medium`.

```sh
kanban create "Fix the crash" --priority urgent
kanban edit DEMO-12 --priority low
kanban list --priority urgent --priority high
```

Each column shows the tickets with the highest priority first. You can change the order only between tickets with the same priority. In Done and in the archive the priority does not change the order. In a list of sub-tickets, the priority comes before the order of creation.

An urgent ticket goes to the orchestrator chat at once and before the other messages. The message starts with a line that tells the chat to do the ticket first. If you make a ticket in Todo or In progress urgent, the chat gets a message too. A change to another priority sends nothing, and an agent that makes a ticket urgent causes no message.

An urgent message does not interrupt a running turn. A busy chat gets it as its next turn. A chat with an open request in T3 Code gets it when the request is closed. A ticket with a start time keeps that time, whatever its priority.

### Token saver

Choose Off, On or Auto in Settings. Off is the default. On applies to all projects. With Auto, each project and each of its sub-projects has its own mode. The leaf marked `Token saver` appears when the mode is on for at least one part. Select it to open Settings.

Auto checks the weekly limits every five minutes. Each account counts separately. A part uses the strictest rule of the accounts that its chat, dispatcher or agents used in the last 24 hours. Settings shows the share used and how much of the week has passed.

- Turn on when usage is more than 10 percentage points ahead of the elapsed share of the week. If half the week has passed, using more than 60% turns the mode on.
- Turn off at 5 points ahead or less. This setting must be lower than the first.
- Only urgent below 15% left. This applies even when usage is on pace. It ends at 17% left.

These are the defaults. You can change all three. If a value is missing, the last mode of that account stays until its weekly reset. Without a previous value it stays off. An account without a weekly limit does not affect the mode.

While Token saver is on, agents follow these rules.

- Work on one ticket at a time in each project. Start only tickets with `urgent` or `high` priority. If Auto says only urgent, high priority tickets wait.
- Finish tickets already in progress. If several are in progress, start nothing new until only one is left.
- Put small follow-ups in the backlog.
- Take an urgent ticket first. If necessary, pause other agents at a safe point.

When the mode changes for a part, the board checks that part at delivery time. If agents are running there, the board sends one message to the dispatcher or, without one, to the orchestrator chat. If you switch several times in quick succession, the board sends only the last choice. It drops a message that it cannot deliver within 24 hours. A part without running agents gets no message when the mode turns off. The reminder disappears from the next message and from `kanban list`.

`kanban token-saver` shows the mode and the rules. With Auto it also shows the weekly limits. While the mode is on, messages to orchestrator chats and dispatchers include a reminder. The commands `kanban list` and `kanban claim` show it too, unless you use `--json`. Agents can still claim any ticket.

### Comments and questions

Your comment on a ticket goes to the orchestrator chat of the project, whatever the column. A comment of an agent stays on the board.

An agent asks a question with 2 to 4 prepared answers. You choose one or write your own. The agent continues with other work, and the answer arrives in its thread. A question shows the project and the [sub-project](#sub-projects) that it comes from.

If work stops until you answer, the agent can use `kanban question ask --blocking`. The orchestrator chat of its project or sub-project opens one T3 Code dialog for all its open blocking questions. If the sub-project has no chat that works, the main chat asks you. You can also answer on the board. The chat runs `kanban question pass-on Q-12` to give the board your answer from the dialog. The first answer that the board gets counts. The board sends your exact words to the thread that asked. If you answer on the board first, T3 Code keeps the dialog open, but a later answer there has no effect.

The board asks you itself if no chat works, if the chat is settled, archived, deleted or replaced, or if its last run failed after the request. Otherwise it waits 5 minutes for the dialog, also if the chat is busy, the Mac is offline or another dialog is open. While the dialog for this question is open, the board waits for you. The board counts the dialog as closed when its run ends, even if T3 Code still shows it as waiting. If the question is still open 5 minutes after the dialog ends, the board asks you itself. Time in sleep counts. A dialog can still open later.

"Chat about this" opens the orchestrator chat in T3 Code, or without one the chat that asked. The input of the chat then has the start of a message with the key of the question. The button sends nothing, and the question stays open.

In the answer field, Enter sends the answer and Shift+Enter makes a new line. After an answer, the board opens the next open question. On a device with only a touch keyboard, Enter makes a new line. The comment field of a ticket follows the same keys. In the ticket form, Command+Enter or Ctrl+Enter creates the ticket from each field.

The server saves each message before it sends it. After a crash or an error it looks in the T3 Code database to find out whether the message arrived. It looks twice with a pause of 15 seconds before it sends the message again. If the first message arrives later than that, the chat gets it twice. After 5 sends that did not arrive, the board marks the message as failed. It then waits until you try again.

If the server cannot read the database, it does not send the message again. The board then shows the message as uncertain, and you decide. A retry can send it twice. If T3 Code does not answer, the message waits and the server tries again. You get a notification after the third failure.

A thread that has an open request in T3 Code gets no message from the board, because T3 Code would use the message as the answer to that request. The board waits until the request is closed. If a request opens between this check and the send, the message can still answer it. The `t3` command has no way to prevent that.

### Ended sign-in

Agents stop if a sign-in ends that only you can do, for example to Codex, Claude or GitHub. More than one project can notice that at the same time. You get one T3 Code dialog for all of them.

An agent reports the ended sign-in with `kanban sign-in ended codex`. The orchestrator chat of its project or sub-project opens the dialog, also if there is a dispatcher. If another thread made the report, the board sends the request to this chat. Each later report of the same name joins the first one, also from another project. When a thread runs `kanban sign-in done codex`, each other thread that reported the sign-in gets one message. This includes the chat if it also made a report. The count in `kanban sign-in list` leaves out the chat that asks. All agents must use the same name, and two accounts need two names, for example `claude-work`.

If no orchestrator chat works or the chat opens no dialog within 5 minutes, the board asks you with a question and a push. The same rules apply as for a [blocking question](#comments-and-questions). No other agent opens a dialog. Choose one of the two answers. "I am signed in" tells all threads that reported the sign-in. "Not now" closes only the question. A report ends after 8 hours. You can still answer the question until the next report replaces it.

### Sub-tickets

A sub-ticket has its own key and belongs to the project of its parent. Only one level is possible.

The board shows each parent with the number of sub-tickets in Done. Search for a sub-ticket or filter by its tag to find the parent. Open the parent to move a sub-ticket or add one. Type a title and press Enter to add it in Todo, or select More fields to set the column, description, tags and media. Use Choose parent or Remove parent on a ticket to change the link.

Agents use these commands.

```sh
kanban create "Write the tests" --parent DEMO-12
kanban list --parent DEMO-12
kanban edit DEMO-13 --parent none
```

`kanban list` shows only the tickets without a parent, with their progress. The status of the parent never changes on its own. If an agent moves a parent with open sub-tickets to Review or Done, the command names them. A sub-ticket that moves to Review sends no notification. A Todo message or a comment about a sub-ticket names the parent in the orchestrator chat. `kanban delete` of a parent needs `--subtickets`, and it deletes the sub-tickets too.

### Agents

An orchestrator chat starts other threads, and these can start more. `kanban agents` shows the ones below the orchestrator chat of the project, or of the [sub-project](#sub-projects) of the caller, at all levels: first each agent that works or waits, then the ones that ended in the last 24 hours. Of the ended ones it shows each agent that lost its background task, and the last 10 others that the chat or its [dispatcher](#dispatcher) started. It always shows the dispatcher and never a buffer. The last line tells how many more there are. `--all` shows all of them.

```
running  Fix the login  claude-opus-5-6  active 3 min ago  124k of 1000k tokens (12%)  cache warm for 41 min  <thread id>
completed  Owner: search  claude-opus-5-6  active 2 h ago  310k of 1000k tokens (31%)  cache cold  <thread id>
52 more with --all
```

- The state is `starting`, `running`, `completed`, `failed`, `interrupted`, `cancelled` or `rolled back`, or the agent waits for the user, for a limit, for a background task or for its agents. `lost its background task` means that the agent ended its turn to wait for a task, and the task is gone.
- `active` is the time since the last activity of the agent or of an agent below it.
- The tokens are the size of its context. `compacts at` is the size at which the provider makes the context shorter.
- A warm cache means that the next message to the agent costs less. `unknown` means that T3 Code does not have the value.

Once a minute the board looks for agents that stalled, and tells the orchestrator chat or its dispatcher. An agent stalled if one of these times passed without activity:

| Name in `timing` | Default | The agent |
|---|---|---|
| `agentStartMs` | 10 minutes | has a run that does not start |
| `agentQuietMs` | 20 minutes | runs, but no command, tool or agent works for it |
| `agentBusyMs` | 6 hours | runs, and a command, a tool or an agent below it still works or waits |
| `agentLostMs` | 5 minutes | ended its turn to wait for a background task, and the task is gone |

`agentCheckMs` is the time between two checks. An agent that waits for the user or for the end of a usage limit has not stalled. After a sleep of the Mac all times start again.

The chat or the dispatcher gets one message for each stall. A buffer never stalls. A dispatcher that does not start or shows no activity is lost, see [Dispatcher](#dispatcher). If the agent works again before the send, there is no message. The board sends no notification to you, and it never stops or restarts an agent. If the board cannot read the T3 Code database, the message waits.

If a T3 Code update changes the database, the board stops the search for stalls until its next start and writes the line `agents.off` to the log. `kanban agents` then ends with an error. All other parts of the board continue to work.

### Docs

A ticket can have design docs, for example a spec, a plan or a decision. A doc is Markdown. An agent adds it from a file or from the standard input, and the command prints its key:

```sh
kanban doc add DEMO-12 plan.md
kanban doc update D-7 plan.md
kanban doc show D-7 --version 1
```

The title is the first heading `# ...` of the text, or the file name if there is no heading. `--title` sets another one. An update adds a version. All earlier versions stay, with date and author. If title and text are the same as before, there is no new version.

The docs are in `~/.kanban` and never in the repository of the project.

### Commits and lookup

An agent records the commits of a ticket in the repository of the project. The default is `HEAD`. A range leaves out merge commits.

```sh
kanban commit add DEMO-12
kanban commit add DEMO-12 main..HEAD
```

The board stores the hash, the subject, the date and the paths of the changed files, but not the content. If you record the same change again after a rebase, it replaces the earlier commit.

`kanban lookup` goes the other way. It takes a file, a folder or a commit, and lists the tickets with their docs and your answers:

```sh
kanban lookup src/cart/summary.ts
kanban lookup 1a2b3c4
```

A file or folder that exists comes before a commit with the same name. `--path` and `--commit` select one of the two. For a commit, the board looks for its hash first, then for the same change with another hash, and then for commits with the same files. The output says how it found the tickets.

- After a squash, the new hash finds candidates by their files. This is a hint and not a proof. The lookup by path still works.
- A renamed file is found under the path that it had in the commit.
- Two repositories in one project folder share their relative paths.
- A file name with a line break is not stored. The command prints a warning.
- In a shallow clone, git does not know the changes of the oldest commit. `kanban commit add` refuses this commit and says how to get the missing history.

### Search

`kanban search` finds words in tickets, comments, docs and answered questions of the project. All words must occur in the same text. Case and accents do not matter, so `uber` also finds `über`. Of a doc only the newest version counts. `--all` searches all projects. A hit in a sub-ticket names the parent.

### Archive

A ticket that stays in Done for 7 days moves to the archive. You can change the time in the web app, or set it to never. The time counts from the last move to Done, also while the server is off.

A ticket and its sub-tickets are archived and restored together. The timer waits until all of them are in Done for the configured time. You cannot archive or restore a sub-ticket alone. The search in the archive also looks at the texts of the sub-tickets and gives the parent.

You and your agents can also archive a ticket by hand, in any column. A restore puts it back into its column. For a Done ticket the time then starts again. If you restore a Todo ticket that the orchestrator chat does not know yet, the board sends it.

An archived ticket is not on the board and not in `kanban list`. `kanban list --archived` shows the archived tickets without a parent. `kanban list --parent KEY` shows the sub-tickets of a ticket, also the archived ones. Search, lookup and `kanban show` find it and mark it. You can comment on it and edit it, but it cannot move and nobody can claim it before a restore. The board deletes nothing on its own.

### Security model

A person who can put a ticket into Todo gives instructions to an agent with full access to your Mac. These rules protect the board:

- The server listens on 127.0.0.1 and on a Unix socket that only your user can open.
- The local port and the tailnet port are separate. A request from another device cannot use the rules of the local port.
- The tailnet port accepts only the logins in `allowedLogins`. Tailscale Serve removes a forged `Tailscale-User-Login` header and sets the real one. Without a configured login the port refuses all requests.
- Other websites in your browser cannot use the board. The server checks `Host`, `Origin` and the fetch metadata, and a change needs a custom header.
- With Auto, the server reads weekly usage limits from the local cache files of T3 Code. It reads no credentials and makes no network requests for the limits. A T3 Code update can change this internal format and break the reading.
- The `kanban` command uses the socket. An agent can read the token saver mode and, with Auto, the weekly limits through the socket. It cannot change the settings. The socket has no route to answer a question, to send a message to a thread, or to change a notification or a setting. It also has no route to delete a sub-project, to list folders or to start a lost dispatcher again. There are nine exceptions. The server sends a ticket with a start time to the orchestrator chat when it is due. It sends a ticket from a standing task that you started. The orchestrator chat, and a dispatcher that handed over, can send a message to the present dispatcher. The present dispatcher can order an empty context for its own thread. In a project with sub-projects, a ticket in Todo that comes from an agent can go to the orchestrator of its part. An agent that creates a sub-project can launch one orchestrator for it, at most 5 in 24 hours for each project. The main orchestrator gets one message about a new sub-project that it did not create itself, with the name and the responsibility that the agent wrote. A report of an ended sign-in can send one message with a short note to an orchestrator chat. When the sign-in is done, the board sends a fixed text to the threads that reported it, except for the thread that ran `sign-in done`. The board marks the note as data. A blocking question sends a request for a dialog to the orchestrator chat. That chat can pass on an answer from the dialog.
- `kanban question pass-on` takes only the key. The board reads the answer from the T3 Code database and checks the chat, the key and the question text. The thread id comes from the caller, also when a chat or a dispatcher registers. Each process of your user on this Mac can give another id. An agent with the tools of T3 Code can answer a dialog itself. T3 Code 0.1.17 does not record who answered.
- The board runs commands of a standing task only after you approved that version in the web app. The check has the full access of your user. The worker of Claude Code has only the permissions that you approved, and it does not load your settings, hooks, plugins and `CLAUDE.md` files.
- The worker gets the output of a check as data and not as instructions. The board marks a ticket or a question of a worker, because its text can come from other people.
- A due ticket with a start time can launch an orchestrator with full access to your Mac, also if an agent set the time. You can also launch one on the board. A new sub-project can launch one too, unless you choose an existing chat or use `--no-chat`. If an agent creates the sub-project, it must state that you asked for it, and the board cannot check that. The board launches no orchestrator for another reason.
- The server asks the addresses in `connectionChecks` whether the Mac is online, but only for due tickets with a start time, before it launches an orchestrator, for the renewal, the wake or the replacement of a dispatcher, before it asks a chat for a blocking question or an ended sign-in and for active standing tasks. The request has no data of yours.
- The server sends push requests only to the known push services of Apple, Google, Mozilla and Microsoft.
- For a sub-project the server reads names of folders in the folder of the project. It opens no file there and follows no link to the outside. Only you can get the list of folders.
- An uploaded file never runs script in the origin of the board. HTML, SVG and PDF files are only downloads.
- The `kanban` command reads the git repository. The server never does. No argument reaches git as an option or through a shell.
- The log contains no text of tickets, comments, docs, questions, answers, standing tasks and notes of sign-ins.

These risks remain:

- A process that runs as your user on the Mac can call the local port with forged browser headers and act as you. Such a process already has full access to your account. The separation protects against agents that use the normal interface. It does not protect against a hostile local process. This is also true for the approval of a standing task.
- Text from other people, for example in a pull request, can trick a worker into a wrong use of its permissions. A broad permission such as `Bash(gh pr merge *)` makes this risk larger. Read the permissions before you start a task.
- The board stores and shows the environment of a standing task. Do not put a password or a token into it.
- Another user account on the same Mac can also reach 127.0.0.1 and use the board. The board is made for a Mac with one user.
- The board reads an internal database of T3 Code. It never writes to it. A T3 Code update can break this. The board then keeps the last known projects, and an unclear message needs your decision.
- The board also reads the storage of the T3 Code desktop app, which has private data. It never writes to it, and it uses only the values for the [theme](#theme).

### Command reference

```
kanban list [--all] [--archived] [--scheduled] [--parent KEY] [--sub-project NAME|none] [--whole-project]
            [--status S]... [--priority P]... [--tag T]... [--limit N]
kanban show KEY
kanban create TITLE [--parent KEY] [--sub-project NAME|none] [--description TEXT|-] [--status S]
              [--priority P] [--start-at WHEN] [--tag T]... [--attach FILE]... [--claim]
kanban edit KEY [--title T] [--description TEXT|-] [--priority P] [--parent KEY|none]
            [--sub-project NAME|none] [--start-at WHEN|none]
kanban claim KEY [--takeover]
kanban move KEY STATUS [--comment TEXT|-] [--attach FILE]...
kanban comment KEY TEXT|- [--attach FILE]...
kanban attach KEY FILE...
kanban tag add KEY TAG...
kanban tag remove KEY TAG...
kanban tags
kanban archive KEY
kanban restore KEY
kanban delete KEY --yes [--subtickets] [--force]
kanban doc add KEY FILE|- [--title T]
kanban doc update D-KEY FILE|- [--title T]
kanban doc show D-KEY [--version N]
kanban doc list [KEY]
kanban doc delete D-KEY --yes
kanban commit add KEY [REV|RANGE]...
kanban lookup PATH|COMMIT [--path|--commit]
kanban search WORDS... [--all] [--limit N]
kanban projects
kanban token-saver
kanban agents [--all] [--sub-project NAME|none]
kanban orchestrator [--sub-project NAME|none]
kanban orchestrator register --user-asked [--replace] [--sub-project NAME [--responsible-for TEXT|-]
                    [--folder PATH]...]
kanban sub-project list
kanban sub-project show NAME
kanban sub-project create NAME --user-asked [--responsible-for TEXT|-] [--folder PATH]... [--no-chat]
kanban sub-project edit NAME [--name NAME] [--responsible-for TEXT|-] [--folder PATH|none]...
kanban dispatcher [--sub-project NAME|none]
kanban dispatcher register [--replace]
kanban dispatcher remove
kanban dispatcher renew
kanban dispatcher hand-over
kanban dispatcher send TEXT|-
kanban question ask QUESTION --option TEXT --option TEXT [...] [--recommend N] [--context TEXT|-]
                    [--ticket KEY] [--blocking] [--attach FILE]...
kanban question list [--all] [--status open|answered|withdrawn]
kanban question show Q-KEY
kanban question pass-on Q-KEY
kanban question withdraw Q-KEY [--reason TEXT]
kanban sign-in ended NAME [--note TEXT|-]
kanban sign-in done NAME
kanban sign-in list
kanban standing create NAME --instructions TEXT|- (--check FILE|- | --prs [--repo OWNER/NAME]... [--author LOGIN|@me]
                       [--on EVENT]... [--with-bots]) [--every TIME] [--allow RULE]...
                       [--model M] [--env NAME=VALUE]... [--worker JSON] [--max-starts N]
                       [--check-limit TIME] [--worker-limit TIME]
                       [--for TIME|none | --end-at WHEN|none]
kanban standing edit S-KEY [--name NAME] [the options of create]
kanban standing list [--all] [--ended]
kanban standing show S-KEY [--version N]
kanban standing pause S-KEY [--until WHEN]
kanban standing resume S-KEY
kanban standing run S-KEY
kanban standing end S-KEY --yes
```

A ticket key looks like `DEMO-12`, a question key like `Q-3`, a doc key like `D-7` and the key of a standing task like `S-1`. The statuses are `backlog`, `todo`, `in-progress`, `review` and `done`. The priorities are `urgent`, `high`, `medium` and `low`. A `-` as TEXT or FILE reads the standard input. WHEN is a date and time such as `2030-01-04T01:00`. Without an offset it is the local time of this Mac. TIME is a number with `m`, `h` or `d`, for example `15m`. PATH after `--folder` is relative to the folder of the project.

The command finds the project from the T3 thread or from the current folder, also in a git worktree. `--project` selects another one by name, prefix, id or path. `kanban projects` lists the projects with an active orchestrator chat in any part first, and in both groups the project that you opened last in the web app is the first one. It also lists a project that is gone in T3 Code, as long as it has open tickets. You can select it, but not create tickets in it. `--json` prints the full object. `--thread` replaces the thread id from `T3CODE_THREAD_ID`.

| Exit code | Meaning |
|---|---|
| 0 | OK |
| 1 | Server or internal error |
| 2 | Wrong usage |
| 3 | Conflict, for example a ticket that is already claimed |
| 4 | Not found |
| 5 | The server or T3 Code is not reachable |

### Skill for agents

The skill in `skills/kanban/SKILL.md` tells agents how to use the board. The skill in `skills/orchestrator/SKILL.md` tells the top-level chat of a project how to run agents with little token use. Both work with Claude Code and Codex. Link them after the installation:

```sh
ln -s ~/.kanban/app/skills/kanban ~/.claude/skills/kanban
ln -s ~/.kanban/app/skills/kanban ~/.codex/skills/kanban
ln -s ~/.kanban/app/skills/orchestrator ~/.claude/skills/orchestrator
ln -s ~/.kanban/app/skills/orchestrator ~/.codex/skills/orchestrator
```

### Data and backups

The server stores the config, the database `kanban.db`, the push key, the original files in `media` and the logs in `~/.kanban`. An update that changes the database first saves a copy in `backups`. The newest 5 copies stay. There is no other backup, so include the folder in the backup of your Mac.

The server also stores the drafts of new tickets. Without a connection, the browser keeps the last changes and saves them later. The browser stores drafts of comments on the device where you write them.

### Update and uninstall

To update, get the new version and run the script again. The data and the config stay. If the new version does not start, the script puts the old version back. If the new version already changed the database, the script prints the command that copies the backup back. If an update was interrupted, run the script again to repair the installation.

```sh
git pull
./install.sh
```

`./uninstall.sh` stops the server and removes the app, the LaunchAgent and the command. The data stays in `~/.kanban`.

### Limits

- The board runs on one Mac. While the Mac sleeps, the board is offline and sends nothing. A ticket whose start time passes starts after the wake, and a standing task makes one check after it.
- The board depends on the output of the `t3` command and on the internal T3 Code database. Both can change with a T3 Code update.
- The board finds a stalled agent only below the registered orchestrator chats of a project and its sub-projects.
- The board can wake a dispatcher, but it cannot start a new one, restore an archived thread or stop a turn. For that, `Start again` asks the orchestrator chat.
- The board can empty the context of a dispatcher only with Claude and Codex. With another provider, a dispatcher whose agents run for a long time hands over late. Until then it starts new agents only for urgent tickets.
- The renewal depends on how T3 Code reads `/clear` and `/compact` in a message. An update of T3 Code can change it.
- If an agent of the dispatcher ends between the command and the first message, its report starts a turn with an empty context. The report stays in the thread, and the first message says to look at the agents and the tickets.

### Development

`npm run dev` starts a demo board with invented data and a fake `t3` command on http://127.0.0.1:5180, and `npm run seed` resets its data. The data is in `scripts/demo`.

`npm run pictures` makes all pictures of this README again and writes them to `docs/images`. It starts its own demo board with a temporary folder and a fixed time, so the same version of the board gives the same pictures. It needs a Chromium: run `npx playwright install chromium-headless-shell` in `scripts/pictures` once, or set `PICTURES_CHROME` to the path of one.

`npm test` builds the app and runs all tests. They use a fake `t3` command and temporary folders. They never use `~/.kanban`.

## License

MIT

The colors of the built-in themes are from T3 Code, also MIT. Its license is in [licenses/t3code.txt](licenses/t3code.txt).
