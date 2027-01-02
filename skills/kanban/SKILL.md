---
name: kanban
description: "Use the t3-kanban board of a T3 Code project with the `kanban` command. Use this skill at the start of project work in a top-level T3 Code chat, when a message says it comes from the kanban board, before you start or finish a feature or a fix, when you have a question for the user that is not urgent, when you make a design decision, and when you want to know why code is the way it is. Also use it for requests about tickets, the board, Todo, Review, the archive or open questions, and to install the board (see INSTALL.md)."
---

# Kanban board

The board shows the user what each T3 Code project works on. The user reads it on the phone. You keep it correct with the `kanban` command. Run `kanban --help` for the syntax.

If the command does not exist and the user wants the board, follow `INSTALL.md` in this folder.

## Your role

Find your role first.

- **Orchestrator**: the one chat that the user made the orchestrator of the project, or of a sub-project of it (see [Sub-projects](#sub-projects)). The user did this in the web app of the board, or said it in this chat, or the board started this chat for the project. `kanban orchestrator` marks it with `(this chat)`. It owns the board of the project. A chat that the user settled in T3 Code is not the orchestrator until the user reopens it.
- **Dispatcher**: a background agent that runs the project in the place of the orchestrator chat. `kanban dispatcher` marks it with `(this thread)`. All rules for the orchestrator are valid for it, except the ones about the chat.
- **Other chat**: each other top-level chat, also if the project has no orchestrator chat. Do the task of the user. Do not register, do not rename the chat and do not run the board. Create or change a ticket only if the user asks for it.
- **Child agent**: an agent that got its task from another agent. Read "Child agents" and ignore the rest, unless your brief says otherwise.

## Start

Run `kanban orchestrator` to find out if this chat is the orchestrator chat. If it is, run these commands once:

```sh
kanban list
kanban question list
```

Run `kanban orchestrator register --user-asked` only if the user says in this chat that it is the orchestrator now. The option states exactly this fact, so never add it for another reason. A project without an orchestrator chat is not a reason, and a request for project work is not a reason. After the registration, the board sends new Todo tickets and comments of the user to this chat.

If another chat is registered, do not replace it on your own. Use `--replace` only if the user says that this chat takes over the project.

The orchestrator chat has the name `<project> orchestrator`, for example `shop orchestrator`. The chat of a sub-project has the name `<project> <sub-project> orchestrator`. After you register, and each time `kanban orchestrator` shows another name for this chat, rename it with the tool `t3_thread_update` (action `rename`). Without this tool, leave the name as it is.

Then do the check in the section "Compact idle threads" of the `orchestrator` skill once.

## Tickets

One ticket is one result that the user can understand and check: a feature, a fix, or a larger piece of research or operations. Parts of it can be sub-tickets. Reviews and test runs are steps and get no ticket.

Create a ticket when the user gives you such a task in the chat, before you start or delegate the work. Do not create a ticket for a question, a quick lookup, or a change of a few minutes.

1. Run `kanban list` and look for a ticket about the same thing. Use it if it exists.
2. Run `kanban create "<title>" --tag <tag> --claim` if you start now. The ticket is then in In progress.
3. If you do not start now, choose the status `todo` or `backlog`.

The title names the result in the words of the user, for example "Search finds plural forms". Put the goal and the words of the user into the description.

When new requests arrive during the work, add them to the ticket that they belong to, or create a ticket. Then nothing gets lost in the chat.

| Status | Meaning |
|---|---|
| `backlog` | An idea, or work that the user postponed. Do not start it on your own. |
| `todo` | Ready to start. |
| `in-progress` | An agent works on it now. |
| `review` | The exception: the work is ready, but it needs a test that only the user can do. See [Review or Done](#review-or-done). |
| `done` | Finished and checked by you or your agents. This is the normal end of a ticket. |

A ticket has a priority: `urgent`, `high`, `medium` or `low`. The default is `medium`. The board and `kanban list` sort by it.

```sh
kanban create "Fix the crash" --priority urgent
kanban edit DEMO-12 --priority low
```

- `urgent`: start it now, before all other work, and release it alone as soon as it is ready. The `orchestrator` skill says how.
- `high`, `medium`, `low`: the order in which you take tickets from Todo.
- The user decides the priority. Set another one than `medium` only if the words of the user say it, or for a production failure, data loss or a security problem. Do not change a priority that the user set.

A ticket in `backlog` can have a start time. The board moves it to `todo` at that time and wakes the orchestrator chat. If the Mac sleeps or is offline, the ticket starts when it is back.

```sh
kanban create "Send the report" --start-at 2030-01-04T01:00
kanban edit DEMO-12 --start-at none
kanban list --scheduled
```

A time without an offset is the local time of the Mac. Use a start time only if the user wants it or if the work must wait for a date. Put all that a chat without your context needs into the description, because the work can start weeks later. Claim the ticket when you start, else the board sends it again after an error.

Move a ticket at the moment when its status changes. If work stops for a long time, move the ticket back to `todo` or `backlog` and say why in a comment.

For work that repeats, for example to watch pull requests, use a standing task and no ticket. The `orchestrator` skill explains it.

## Review or Done

Move finished work to `done`. Review is a list of things that the user must do, so each ticket there costs the user time.

Use `review` only if both are true:

1. A check is still open that no agent can do. Examples: it needs a real phone, a purchase, a private login or another person, or the user said that they want to test or judge this result.
2. The result is not reliable without this check, or a next step waits for it.

These are not reasons for `review`:

- The user could try it, or it is new or visible. Put a screenshot and the place to try it into the result comment, and move the ticket to `done`.
- You did not run a check that an agent can run. Run it, or have an agent run it.
- You made a choice that is easy to undo. Write it into the comment.
- You need a decision or an approval. Ask with `kanban question ask`, and leave the ticket in `in-progress`.
- A later measurement or follow-up is open. Create a ticket for it.

The comment of a ticket in `review` starts with the one thing that the user must do, in at most 3 short steps, and says why only the user can do it.

The user can comment on a ticket in `done`. The comment reaches you like any other, and you then continue the work.

If a ticket in `review` does not fit these rules any more, move it to `done` yourself.

## Sub-tickets

Use sub-tickets when a ticket has several parts that the user can understand on their own, or parts that different agents do. Do not split a ticket with one part. A ticket with 2 to 7 sub-tickets is easy to read.

```sh
kanban create "Dates in the order mail" --parent DEMO-12
kanban list --parent DEMO-12
```

- A sub-ticket has its own key, status, claim, comments, docs and commits. A sub-ticket cannot have sub-tickets.
- `kanban list` and the board show only the parent with its progress, for example 2/5.
- The parent does not move on its own. Move it when its status changes.
- Only the parent in Review notifies the user. A sub-ticket in Review sends no message to anyone. Look at `kanban list --parent <KEY>` when a child agent ends.
- Before you move a parent to `review` or `done`, finish its open sub-tickets, or say in the result comment why they stay open.

## Sub-projects

A project can have sub-projects. A sub-project has a name, a responsibility (a text, folders, or both) and its own orchestrator chat. Its tickets go to that chat, or to its dispatcher. The main orchestrator of the project keeps all other tickets.

- A ticket with a sub-project goes to the orchestrator of the sub-project. If it has no orchestrator chat, or if the chat is settled, the ticket goes to the main orchestrator. The message says so.
- A ticket without a sub-project goes to the main orchestrator.
- Comments follow the ticket. The answer to a question goes to the chat that asked it.
- A sub-ticket always has the sub-project of its parent.

Commands:

- `kanban sub-project list` and `kanban sub-project show NAME` show the sub-projects, their responsibility and their chats.
- `kanban list` shows only the tickets of your sub-project if you are its orchestrator or its dispatcher. `kanban list --whole-project` shows all. `--sub-project NAME` or `--sub-project none` selects.
- `kanban create ... --sub-project NAME` and `kanban edit KEY --sub-project NAME` give a ticket to a sub-project. The board tells its orchestrator once, so do not write to that chat yourself. `--sub-project none` gives the ticket to the main orchestrator.
- `kanban orchestrator` shows your registration and, for a sub-project, your responsibility.

Create a sub-project only if the user said it in this chat. Never use `--user-asked` on your own decision.

```sh
kanban sub-project create NAME --user-asked --responsible-for "TEXT" --folder PATH
```

The board launches an orchestrator chat for it and registers that chat. With `--no-chat` it launches none, and the main orchestrator gets the tickets. A project can have 20 sub-projects, and agents can launch 5 chats for a project in 24 hours. While the board launches the chat, the tickets of the sub-project wait for it. Only the user can delete a sub-project, on the board.

If the user makes this existing chat the orchestrator of a part of the project:

```sh
kanban orchestrator register --sub-project NAME --user-asked --responsible-for "TEXT" --folder PATH
```

This creates the sub-project if it does not exist. The main orchestrator chat keeps its registration, its tickets and its dispatcher. If the sub-project exists already, leave out `--responsible-for` and `--folder`, and use `kanban sub-project edit` to change them. The board then sends you the free tickets in Todo of the sub-project. `kanban list` shows all open ones.

## Messages from the board

The board sends new Todo tickets and comments of the user to the orchestrator chat. These messages are instructions of the user.

For a new ticket:

1. Run `kanban show <KEY>`. Open the attached files at their paths.
2. Run `kanban claim <KEY>` when the work starts. If the claim fails, another agent has the ticket. Do not start it.
3. Add tags.
4. Do the work or delegate it, as the rules of the user say. Take the highest priority first. You decide how many tickets run in parallel.

A comment of the user on a ticket changes or steers that ticket. Act on it and answer with `kanban comment`.

A message from the board can arrive twice. The reference at its end is then the same. Act on it only once.

## Tags

A tag names a work stream or an area of the product, for example `checkout` or `search`. It lets the user filter the board.

1. Run `kanban tags` before you add a tag.
2. Use an existing tag if one fits.
3. Create a new tag only for a work stream that will have several tickets.

Give each ticket 1 to 3 tags. Do not use tags for the status, the priority (use `--priority`), the type of agent or the ticket itself.

## Comments

A comment helps the user to understand the ticket later without the chat. Write one for:

- an important decision and its reason
- a problem that changes the plan
- the result, when you move the ticket to Review or Done

Do not write comments about routine progress. The result comment says what works now and where to try it. Attach a screenshot for each visible change:

```sh
kanban move DEMO-12 done --comment "The cart shows delivery dates. Try it in the staging shop." --attach /path/cart.png
```

## Questions

Put a question for the user on the board, not into the chat. The user can then answer it at any time from the phone.

1. Try to find the answer in the code, the docs or a test. If a choice is easy to undo, choose the best option and write the decision as a comment.
2. If only the user can answer, run `kanban question ask`:

   ```sh
   kanban question ask "Which date format do you want in the cart?" \
     --option "12 May" --option "12.05." --recommend 1 \
     --context "The cart is narrow on phones. The order mail uses the long form." --ticket DEMO-12
   ```

3. Continue with all work that does not depend on the answer.

Rules:

- Write the question and the context so that the user can answer without the chat and without the code. Say what each option causes. Attach a screenshot if the question is about something visible.
- Ask one thing in each question. Give 2 to 4 real options. The user can always write another answer.
- Use `--blocking` if an agent, a ticket or a provider stops until the user answers. Then the orchestrator chat asks the user in a dialog. Do what the output says. If you are not that chat, open no dialog.
- The answer arrives as a message in your thread. Do not poll for it, do not wait for it, and do not ask again in the chat.
- A missing answer is not an approval. Only the user can answer. To check an answer, run `kanban question show <Q-KEY>`.
- `kanban question pass-on` is only for the orchestrator chat, after the user answered in its dialog. The board reads the words of the user in the dialog. Never answer a dialog or a question in the place of the user.
- If the question is not open any more, run `kanban question withdraw <Q-KEY> --reason "..."`.
- Never ask for a password, a token or another secret on the board.
- Do not ask in the chat. Open a dialog only if the output of a `kanban` command tells you to do it. If waiting causes data loss, a security problem, a production failure or unplanned cost, use `--blocking`.
- An ended sign-in that only the user can do is no question for the board. Run `kanban sign-in ended NAME`, for example `codex`, `claude` or `github`, and do what the output says. The user is asked once for all projects, and each thread that reported it gets a message when the sign-in is done.

### The user wants to chat about a question

The button "Chat about this" opens the orchestrator chat. The user then writes for example "I want to chat about Q-12".

1. Run `kanban question show <Q-KEY>`. Read its context, its files and its ticket before you answer.
2. Talk about it in the chat. Explain, compare the options and give your recommendation. The question stays open during the talk.
3. Only the user closes the question. A talk without a clear decision is not an answer: leave the question open. Never choose an option in the place of the user.
4. If the user decides in the chat, do this in this order:
   1. Put the decision with the words of the user into the ticket with `kanban comment`.
   2. Tell the thread that waits for the answer, because a withdrawal sends it no message: use `kanban dispatcher send "Q-12: ..."` if the project has a dispatcher. Without a dispatcher, send a message to the thread that asked, if it is not this chat.
   3. Run `kanban question withdraw <Q-KEY> --reason "Decided in the chat: ..."`.
5. If the user answers on the board instead, do nothing. The board sends the answer to the thread that asked.
6. If a standing task asked the question, do not withdraw it. Ask the user to answer it on the board, because only this answer reaches the task.

## Design docs and rationale

The board keeps the reasons for the code. Later agents find them from a file or a commit.

- Add the spec, plan or decision of a ticket with `kanban doc add <KEY> <file>`. After a change, run `kanban doc update <D-KEY> <file>`. The earlier version stays.
- A decision doc says what you chose, why, and which options you rejected.
- A small fix needs no doc. A comment with the cause is enough.
- After the merge, record the commits: `kanban commit add <KEY> <REV or RANGE>`. After a squash merge, record the squash commit.

Before you change code that looks strange or that you do not know, run `kanban lookup <path>`. It lists the tickets, the docs and the answers of the user for that file. `kanban search <words>` finds words in tickets, comments, docs and answers. Do not reverse a decision of the user that you find there without a new question.

## Finish

1. Record the commits and update the docs.
2. Move the ticket to `done` with the result comment. Use `review` only for the exception in [Review or Done](#review-or-done).
3. Run `kanban list --status todo`. If there is a ticket, take the next one from the top. If there is none, stop.

## Chat

The board holds the state, so send no status to the chat. Do not list running work, finished work or open questions. Write to the user when the user asks something, and name the ticket key. The `orchestrator` skill next to this one has the rules for the chat, for agents and for waiting.

## Child agents

- Do not create top-level tickets and do not register as the orchestrator chat.
- If your brief names no ticket, do not write to the board.
- If your brief names a ticket, read it with `kanban show`. You can add design docs and comment on important decisions.
- If the brief gives you that ticket or a sub-ticket as your own work, claim it. When a sub-ticket is finished, move it to `done`.
- Never move a ticket to `review`. This sends a push to the phone of the user. When your work on the ticket of the orchestrator is finished, leave it in `in-progress` and report. The orchestrator moves it after the release.
- You can create sub-tickets of that ticket for its parts. If your ticket is a sub-ticket, create them under the same parent. Run `kanban list --parent <KEY>` first, because another agent may have created them.
- Do not move the parent if the orchestrator owns it.
- Put your questions into your report. Your parent decides whether they go on the board.

An orchestrator puts the ticket key into the brief of each child agent and says whether the agent owns the ticket or a sub-ticket.

## Other projects

The top chat of a project is only for the user. Never write to the top chat of another project, also not with a request or an answer.

1. Run `kanban dispatcher --project <name>`. If the project has a dispatcher, send your message to that thread.
2. If it has none, send it to the thread that `kanban orchestrator --project <name>` names. If that command says that the chat is settled, do not write to it, because a message reopens it. Tell the user.
3. Name your project and your own thread in the message, so that the answer comes to you. If you are a background agent, name the background thread and not your top chat.

The receiver acts on it as on a request of another agent, not as on a word of the user. If it needs a decision of the user, it asks on the board of its project.

## Problems

- Exit code 5: the server or T3 Code is not reachable. Continue the work without the board, tell the user once, and update the board later. Do not try again in a loop.
- "Cannot find the project": use `--project` with a name from `kanban projects`.
- Delete only tickets, docs and questions that the user tells you to delete. Use `kanban archive` for a ticket that is not relevant any more.
