import { mkdirSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { backup, DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite'
import type { ChangeEvent, Topic } from '../shared/types.ts'
import { StartupError } from './errors.ts'
import { hasWords } from './search.ts'

const KEPT_BACKUPS = 5

/** Each entry is one version. A released one never changes, because there are databases that have it. */
export const MIGRATIONS = [
  `
  CREATE TABLE projects (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    root TEXT NOT NULL,
    icon_json TEXT,
    orchestrator_thread_id TEXT,
    prefix TEXT NOT NULL UNIQUE,
    next_number INTEGER NOT NULL DEFAULT 1,
    hidden INTEGER NOT NULL DEFAULT 0,
    last_used_at TEXT,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE tickets (
    id INTEGER PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id),
    number INTEGER NOT NULL,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL CHECK (status IN ('backlog', 'todo', 'in_progress', 'review', 'done')),
    position REAL NOT NULL,
    created_by TEXT NOT NULL CHECK (created_by IN ('human', 'agent')),
    created_by_thread TEXT,
    client_id TEXT UNIQUE,
    thread_id TEXT,
    claimed_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    status_changed_at TEXT NOT NULL,
    done_at TEXT,
    archived_at TEXT,
    UNIQUE (project_id, number)
  );
  CREATE INDEX tickets_status ON tickets(status, position);
  CREATE TABLE tags (
    id INTEGER PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id),
    name TEXT NOT NULL,
    UNIQUE (project_id, name)
  );
  CREATE TABLE ticket_tags (
    ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
    tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
    PRIMARY KEY (ticket_id, tag_id)
  );
  CREATE INDEX ticket_tags_tag ON ticket_tags(tag_id);
  CREATE TABLE comments (
    id INTEGER PRIMARY KEY,
    ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
    author TEXT NOT NULL CHECK (author IN ('human', 'agent')),
    thread_id TEXT,
    body TEXT NOT NULL,
    client_id TEXT UNIQUE,
    created_at TEXT NOT NULL
  );
  CREATE INDEX comments_ticket ON comments(ticket_id);
  CREATE TABLE questions (
    number INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id TEXT NOT NULL REFERENCES projects(id),
    thread_id TEXT NOT NULL,
    ticket_id INTEGER REFERENCES tickets(id) ON DELETE SET NULL,
    question TEXT NOT NULL,
    context TEXT NOT NULL,
    options_json TEXT NOT NULL,
    recommended INTEGER,
    blocking INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('open', 'answered', 'withdrawn')),
    answer_option INTEGER,
    answer_text TEXT,
    withdraw_reason TEXT,
    created_at TEXT NOT NULL,
    closed_at TEXT
  );
  CREATE INDEX questions_ticket ON questions(ticket_id);
  CREATE TABLE media (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    file_name TEXT NOT NULL,
    mime TEXT NOT NULL,
    size INTEGER NOT NULL,
    created_by TEXT NOT NULL CHECK (created_by IN ('human', 'agent')),
    ticket_id INTEGER REFERENCES tickets(id) ON DELETE CASCADE,
    comment_id INTEGER REFERENCES comments(id) ON DELETE CASCADE,
    question_id INTEGER REFERENCES questions(number) ON DELETE CASCADE,
    preview TEXT NOT NULL CHECK (preview IN ('none', 'pending', 'ready', 'failed')),
    created_at TEXT NOT NULL,
    CHECK ((ticket_id IS NOT NULL) + (comment_id IS NOT NULL) + (question_id IS NOT NULL) <= 1)
  );
  CREATE INDEX media_ticket ON media(ticket_id);
  CREATE INDEX media_comment ON media(comment_id);
  CREATE INDEX media_question ON media(question_id);
  CREATE TABLE messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL CHECK (kind IN ('board', 'answer')),
    project_id TEXT NOT NULL REFERENCES projects(id),
    question_number INTEGER UNIQUE REFERENCES questions(number) ON DELETE CASCADE,
    thread_id TEXT,
    ref TEXT NOT NULL UNIQUE,
    state TEXT NOT NULL CHECK (state IN ('pending', 'sending', 'sent', 'failed', 'uncertain', 'cancelled')),
    attempts INTEGER NOT NULL DEFAULT 0,
    failures INTEGER NOT NULL DEFAULT 0,
    retries INTEGER NOT NULL DEFAULT 0,
    send_anyway INTEGER NOT NULL DEFAULT 0,
    waits_for_input INTEGER NOT NULL DEFAULT 0,
    first_attempt_at TEXT,
    attempt_at TEXT,
    next_try_at TEXT NOT NULL,
    error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CHECK ((kind = 'answer') = (question_number IS NOT NULL))
  );
  CREATE INDEX messages_open ON messages(project_id, id) WHERE state IN ('pending', 'sending');
  CREATE TABLE message_items (
    id INTEGER PRIMARY KEY,
    message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
    comment_id INTEGER UNIQUE REFERENCES comments(id) ON DELETE CASCADE
  );
  CREATE UNIQUE INDEX message_items_todo ON message_items(message_id, ticket_id) WHERE comment_id IS NULL;
  CREATE INDEX message_items_ticket ON message_items(ticket_id);
  CREATE TABLE notifications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL CHECK (kind IN ('question', 'review', 'delivery_failed')),
    dedupe_key TEXT NOT NULL UNIQUE,
    project_id TEXT NOT NULL REFERENCES projects(id),
    ticket_id INTEGER REFERENCES tickets(id) ON DELETE CASCADE,
    question_number INTEGER REFERENCES questions(number) ON DELETE CASCADE,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    created_at TEXT NOT NULL,
    read_at TEXT,
    deleted_at TEXT
  );
  CREATE INDEX notifications_ticket ON notifications(ticket_id);
  CREATE INDEX notifications_question ON notifications(question_number);
  CREATE TABLE threads (
    thread_id TEXT PRIMARY KEY,
    project_id TEXT,
    link TEXT,
    title TEXT,
    seen_at TEXT NOT NULL
  );
  CREATE TABLE settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  CREATE TABLE docs (
    number INTEGER PRIMARY KEY AUTOINCREMENT,
    ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL
  );
  CREATE TABLE doc_versions (
    id INTEGER PRIMARY KEY,
    doc_number INTEGER NOT NULL REFERENCES docs(number) ON DELETE CASCADE,
    version INTEGER NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    author TEXT NOT NULL CHECK (author IN ('human', 'agent')),
    thread_id TEXT,
    created_at TEXT NOT NULL,
    UNIQUE (doc_number, version)
  );
  CREATE TABLE commits (
    id INTEGER PRIMARY KEY,
    ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
    hash TEXT NOT NULL,
    patch_id TEXT,
    subject TEXT NOT NULL,
    committed_at TEXT NOT NULL,
    thread_id TEXT,
    created_at TEXT NOT NULL,
    UNIQUE (ticket_id, hash)
  );
  CREATE INDEX commits_hash ON commits(hash);
  CREATE INDEX commits_patch ON commits(patch_id);
  CREATE TABLE commit_files (
    commit_id INTEGER NOT NULL REFERENCES commits(id) ON DELETE CASCADE,
    path TEXT NOT NULL,
    PRIMARY KEY (path, commit_id)
  ) WITHOUT ROWID;
  CREATE TABLE push_subscriptions (
    id INTEGER PRIMARY KEY,
    endpoint TEXT NOT NULL UNIQUE,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    origin TEXT NOT NULL,
    label TEXT NOT NULL,
    created_at TEXT NOT NULL,
    last_success_at TEXT,
    last_error TEXT
  );
  CREATE TABLE push_jobs (
    id INTEGER PRIMARY KEY,
    subscription_id INTEGER NOT NULL REFERENCES push_subscriptions(id) ON DELETE CASCADE,
    notification_id INTEGER NOT NULL REFERENCES notifications(id) ON DELETE CASCADE,
    state TEXT NOT NULL CHECK (state IN ('pending', 'sent', 'failed', 'skipped')),
    attempts INTEGER NOT NULL DEFAULT 0,
    next_try_at TEXT,
    created_at TEXT NOT NULL,
    UNIQUE (subscription_id, notification_id)
  );
  `,
  `
  CREATE INDEX commit_files_commit ON commit_files(commit_id);
  CREATE INDEX docs_ticket ON docs(ticket_id);
  `,
  `
  ALTER TABLE tickets ADD COLUMN parent_id INTEGER REFERENCES tickets(id) ON DELETE CASCADE;
  CREATE INDEX tickets_parent ON tickets(parent_id);
  `,
  `
  ALTER TABLE tickets ADD COLUMN start_at TEXT
    CHECK (start_at IS NULL OR (status = 'backlog' AND archived_at IS NULL));
  CREATE INDEX tickets_start ON tickets(start_at) WHERE start_at IS NOT NULL;
  -- Tickets that were started by their time and that nobody took yet.
  CREATE TABLE starts (
    ticket_id INTEGER PRIMARY KEY REFERENCES tickets(id) ON DELETE CASCADE,
    due_at TEXT NOT NULL,
    last_message_id INTEGER NOT NULL DEFAULT 0,
    sends INTEGER NOT NULL DEFAULT 0,
    online_ms INTEGER NOT NULL DEFAULT 0,
    decided INTEGER NOT NULL DEFAULT 0,
    late_at TEXT
  );
  -- 1 for a message that has only started tickets.
  ALTER TABLE messages ADD COLUMN is_start INTEGER NOT NULL DEFAULT 0;
  -- Each try to start an orchestrator chat. One try at a time for each project.
  CREATE TABLE chat_starts (
    id INTEGER PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id),
    ref TEXT NOT NULL UNIQUE,
    state TEXT NOT NULL CHECK (state IN ('starting', 'started', 'failed')),
    attempt_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX chat_starts_running ON chat_starts(project_id) WHERE state = 'starting';
  `,
  `
  -- 1 for a message that has only stalls.
  ALTER TABLE messages ADD COLUMN is_stall INTEGER NOT NULL DEFAULT 0;
  -- Each stall of an agent that the orchestrator chat gets or got a message about.
  CREATE TABLE agent_stalls (
    id INTEGER PRIMARY KEY,
    message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    thread_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    chat_id TEXT NOT NULL,
    title TEXT NOT NULL,
    parent_title TEXT,
    kind TEXT NOT NULL CHECK (kind IN ('start', 'quiet', 'lost')),
    since TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (run_id, since)
  );
  CREATE INDEX agent_stalls_message ON agent_stalls(message_id);
  `,
  `
  ALTER TABLE tickets ADD COLUMN priority TEXT NOT NULL DEFAULT 'medium'
    CHECK (priority IN ('urgent', 'high', 'medium', 'low'));
  -- 1 for an item that only tells that the user made the ticket urgent.
  ALTER TABLE message_items ADD COLUMN is_change INTEGER NOT NULL DEFAULT 0;
  DROP INDEX message_items_todo;
  CREATE UNIQUE INDEX message_items_todo ON message_items(message_id, ticket_id, is_change) WHERE comment_id IS NULL;
  `,
  `
  CREATE TABLE standing_tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id TEXT NOT NULL REFERENCES projects(id),
    state TEXT NOT NULL CHECK (state IN ('draft', 'active', 'paused', 'ended')),
    version INTEGER NOT NULL,
    approved_version INTEGER,
    paused_by TEXT CHECK (paused_by IN ('human', 'agent', 'board')),
    pause_reason TEXT CHECK (pause_reason IN ('change', 'failures')),
    held_until TEXT,
    held_by TEXT CHECK (held_by IN ('human', 'agent')),
    check_state BLOB,
    next_check_at TEXT,
    last_check_at TEXT,
    -- After a failure: nothing starts before this time.
    retry_at TEXT,
    -- Marks the process that runs now. Set before its start.
    run_ref TEXT,
    -- Its process group. Set directly after the start.
    run_group INTEGER,
    run_started_at TEXT,
    failures INTEGER NOT NULL DEFAULT 0,
    is_login_retry INTEGER NOT NULL DEFAULT 0,
    -- A usage limit: no worker before this time.
    limited_until TEXT,
    error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CHECK (state <> 'active' OR approved_version IS version),
    CHECK ((state = 'paused') = (paused_by IS NOT NULL)),
    CHECK ((held_until IS NULL) = (held_by IS NULL))
  );
  CREATE INDEX standing_tasks_project ON standing_tasks(project_id);
  CREATE TABLE standing_versions (
    standing_id INTEGER NOT NULL REFERENCES standing_tasks(id),
    version INTEGER NOT NULL,
    content_json TEXT NOT NULL,
    author TEXT NOT NULL CHECK (author IN ('human', 'agent')),
    thread_id TEXT,
    created_at TEXT NOT NULL,
    approved_at TEXT,
    PRIMARY KEY (standing_id, version)
  );
  CREATE TABLE standing_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    standing_id INTEGER NOT NULL REFERENCES standing_tasks(id),
    version INTEGER NOT NULL,
    -- A check has a row only if it failed. Else the time in standing_tasks is enough.
    kind TEXT NOT NULL CHECK (kind IN ('check', 'worker')),
    started_at TEXT NOT NULL,
    ended_at TEXT,
    outcome TEXT CHECK (outcome IN ('nothing', 'done', 'ticket', 'question', 'failed', 'stopped', 'limited', 'login')),
    log TEXT NOT NULL DEFAULT '',
    error TEXT,
    denied_json TEXT NOT NULL DEFAULT '[]',
    ticket_id INTEGER REFERENCES tickets(id) ON DELETE SET NULL,
    question_number INTEGER REFERENCES questions(number) ON DELETE SET NULL,
    input_tokens INTEGER,
    cached_tokens INTEGER,
    output_tokens INTEGER
  );
  CREATE INDEX standing_runs_task ON standing_runs(standing_id, id);
  CREATE INDEX standing_runs_ticket ON standing_runs(ticket_id);
  CREATE INDEX standing_runs_question ON standing_runs(question_number);
  -- What waits for a worker. A row disappears when a worker used it.
  CREATE TABLE standing_news (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    standing_id INTEGER NOT NULL REFERENCES standing_tasks(id),
    -- Null for the output of a check.
    question_number INTEGER UNIQUE REFERENCES questions(number) ON DELETE CASCADE,
    body TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX standing_news_task ON standing_news(standing_id, id);
  ALTER TABLE tickets ADD COLUMN standing_id INTEGER REFERENCES standing_tasks(id);
  -- The approved version of the run that made the ticket.
  ALTER TABLE tickets ADD COLUMN standing_version INTEGER;
  ALTER TABLE questions ADD COLUMN standing_id INTEGER REFERENCES standing_tasks(id);
  ALTER TABLE notifications ADD COLUMN standing_id INTEGER REFERENCES standing_tasks(id);
  `,
  `
  ALTER TABLE projects ADD COLUMN dispatcher_thread_id TEXT;
  -- Each thread that is or was the dispatcher of a project.
  CREATE TABLE dispatchers (
    thread_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id),
    -- The threads between the orchestrator chat and the dispatcher.
    buffers_json TEXT NOT NULL,
    registered_at TEXT NOT NULL,
    lost_reason TEXT CHECK (lost_reason IN ('gone', 'failed', 'stalled')),
    lost_since TEXT,
    lost_run_id TEXT,
    -- The message to the chat about this loss.
    alert_id INTEGER REFERENCES messages(id) ON DELETE SET NULL
  );
  -- What a board message is about. Null for an answer.
  ALTER TABLE messages ADD COLUMN news TEXT CHECK (news IN ('tickets', 'starts', 'stalls', 'notes', 'loss'));
  UPDATE messages SET news = CASE WHEN is_stall THEN 'stalls' WHEN is_start THEN 'starts' ELSE 'tickets' END
    WHERE kind = 'board';
  ALTER TABLE messages DROP COLUMN is_start;
  ALTER TABLE messages DROP COLUMN is_stall;
  -- The text of a note.
  ALTER TABLE messages ADD COLUMN body TEXT;
  `,
  `
  CREATE TABLE drafts (
    id TEXT PRIMARY KEY,
    version INTEGER NOT NULL,
    -- DraftContent. The project, the parent and the tags are only names, because a draft must stay when they go.
    content_json TEXT NOT NULL,
    -- The form that wrote last, and the version before its first change in a row. A lost answer is no conflict with itself.
    writer TEXT NOT NULL,
    writer_since INTEGER NOT NULL,
    -- The last request of this form. An older one can arrive later.
    writer_seq INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  -- Two drafts can hold the same file after a conflict.
  CREATE TABLE draft_media (
    draft_id TEXT NOT NULL REFERENCES drafts(id) ON DELETE CASCADE,
    media_id TEXT NOT NULL REFERENCES media(id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    PRIMARY KEY (draft_id, media_id)
  );
  CREATE INDEX draft_media_file ON draft_media(media_id);
  -- The draft that became this ticket.
  ALTER TABLE tickets ADD COLUMN draft_id TEXT;
  CREATE INDEX tickets_draft ON tickets(draft_id) WHERE draft_id IS NOT NULL;
  `,
  `
  -- A dispatcher can also hand over. SQLite cannot change the check of a column.
  CREATE TABLE new_dispatchers (
    thread_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id),
    -- The threads between the orchestrator chat and the dispatcher.
    buffers_json TEXT NOT NULL,
    registered_at TEXT NOT NULL,
    lost_reason TEXT CHECK (lost_reason IN ('gone', 'failed', 'stalled', 'handed_over')),
    lost_since TEXT,
    lost_run_id TEXT,
    -- The message to the chat about this loss.
    alert_id INTEGER REFERENCES messages(id) ON DELETE SET NULL
  );
  INSERT INTO new_dispatchers (thread_id, project_id, buffers_json, registered_at, lost_reason, lost_since, lost_run_id, alert_id)
    SELECT thread_id, project_id, buffers_json, registered_at, lost_reason, lost_since, lost_run_id, alert_id FROM dispatchers;
  DROP TABLE dispatchers;
  ALTER TABLE new_dispatchers RENAME TO dispatchers;
  -- A note of the dispatcher before, not of the orchestrator chat.
  ALTER TABLE messages ADD COLUMN from_dispatcher INTEGER NOT NULL DEFAULT 0 CHECK (from_dispatcher IN (0, 1));
  `,
  `
  -- The reason of these notifications is over.
  UPDATE notifications AS n SET deleted_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE deleted_at IS NULL AND CASE
    WHEN n.dedupe_key GLOB 'review:*' THEN NOT EXISTS (SELECT 1 FROM tickets t
      WHERE t.id = n.ticket_id AND t.status = 'review' AND t.archived_at IS NULL
        AND n.dedupe_key = 'review:' || t.id || ':' || t.status_changed_at)
    WHEN n.dedupe_key GLOB 'question:*' THEN NOT EXISTS (SELECT 1 FROM questions q
      WHERE q.number = n.question_number AND q.status = 'open')
    WHEN n.dedupe_key GLOB 'delivery:*' THEN NOT EXISTS (SELECT 1 FROM messages m
      WHERE m.id = CAST(substr(n.dedupe_key, 10) AS INTEGER) AND m.state NOT IN ('sent', 'cancelled'))
    WHEN n.dedupe_key GLOB 'archived:*' THEN 1
    WHEN n.dedupe_key GLOB 'start:*' THEN NOT EXISTS (SELECT 1 FROM starts s
      WHERE s.ticket_id = n.ticket_id AND n.dedupe_key = 'start:' || s.ticket_id || ':' || s.due_at)
    WHEN n.dedupe_key GLOB 'standing-approval:*' THEN NOT EXISTS (SELECT 1 FROM standing_tasks s
        JOIN standing_versions v ON v.standing_id = s.id
      WHERE s.id = n.standing_id AND s.state IN ('draft', 'paused')
        AND v.version > COALESCE(s.approved_version, 0)
        AND n.dedupe_key = 'standing-approval:' || v.standing_id || ':' || v.version)
    WHEN n.dedupe_key GLOB 'standing-failed:*' THEN NOT EXISTS (SELECT 1 FROM standing_tasks s
      WHERE s.id = n.standing_id AND s.state = 'paused' AND s.pause_reason IN ('failures', 'change')
        AND NOT EXISTS (SELECT 1 FROM standing_runs r WHERE r.standing_id = s.id
          AND r.id > CAST(substr(n.dedupe_key, 17) AS INTEGER)))
    WHEN n.dedupe_key GLOB 'standing-limit:*' THEN NOT EXISTS (SELECT 1 FROM standing_tasks s
      WHERE s.id = n.standing_id AND s.state <> 'ended')
    ELSE 0 END;
  `,
  `
  -- When the approved version ends. Set only by the start of the user.
  ALTER TABLE standing_tasks ADD COLUMN ends_at TEXT;
  ALTER TABLE standing_tasks ADD COLUMN ended_by_time INTEGER NOT NULL DEFAULT 0 CHECK (ended_by_time IN (0, 1));
  `,
  `
  ALTER TABLE projects ADD COLUMN last_opened_at TEXT;
  -- A useful order until the user opened the projects.
  UPDATE projects SET last_opened_at = last_used_at;
  -- The last state that the board read of an orchestrator chat. Other threads keep the default.
  ALTER TABLE threads ADD COLUMN chat_state TEXT NOT NULL DEFAULT 'live' CHECK (chat_state IN ('live', 'settled', 'gone'));
  -- The project whose orchestrator chat this thread is or was. Like the rows of dispatchers, it stays after a replacement.
  ALTER TABLE threads ADD COLUMN chat_of TEXT REFERENCES projects(id);
  INSERT INTO threads (thread_id, seen_at, chat_of)
    SELECT orchestrator_thread_id, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), id FROM projects
    WHERE orchestrator_thread_id IS NOT NULL
    ON CONFLICT (thread_id) DO UPDATE SET chat_of = excluded.chat_of;
  `,
  `
  -- A part of a project with its own orchestrator chat. A deleted one keeps its row, so that nothing that belonged to it
  -- becomes a part of the project without a sub-project.
  CREATE TABLE sub_projects (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id TEXT NOT NULL REFERENCES projects(id),
    name TEXT NOT NULL,
    responsibility TEXT NOT NULL DEFAULT '',
    -- Relative to the project folder.
    folders_json TEXT NOT NULL DEFAULT '[]',
    orchestrator_thread_id TEXT,
    dispatcher_thread_id TEXT,
    client_id TEXT UNIQUE,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    deleted_at TEXT,
    CHECK (deleted_at IS NULL OR (orchestrator_thread_id IS NULL AND dispatcher_thread_id IS NULL))
  );
  CREATE UNIQUE INDEX sub_projects_name ON sub_projects(project_id, name COLLATE NOCASE) WHERE deleted_at IS NULL;
  -- A sub-ticket has the sub-project of its parent.
  ALTER TABLE tickets ADD COLUMN sub_project_id INTEGER REFERENCES sub_projects(id)
    CHECK (sub_project_id IS NULL OR parent_id IS NULL);
  CREATE INDEX tickets_sub_project ON tickets(sub_project_id) WHERE sub_project_id IS NOT NULL;
  -- The part of the project that the message is about. Null is the main part.
  ALTER TABLE messages ADD COLUMN sub_project_id INTEGER REFERENCES sub_projects(id);
  -- The part of the project whose chat or dispatcher got the last attempt.
  ALTER TABLE messages ADD COLUMN receiver_sub_project_id INTEGER REFERENCES sub_projects(id);
  -- SQLite cannot change the check of a column.
  ALTER TABLE messages ADD COLUMN new_news TEXT
    CHECK (new_news IN ('tickets', 'starts', 'stalls', 'notes', 'loss', 'sub_project', 'role'));
  UPDATE messages SET new_news = news;
  ALTER TABLE messages DROP COLUMN news;
  ALTER TABLE messages RENAME COLUMN new_news TO news;
  -- The worker looks for old ones after a ticket got another receiver.
  CREATE INDEX messages_failed ON messages(id) WHERE state = 'failed';
  -- 1 for an announcement that exists because the receiver changed.
  ALTER TABLE message_items ADD COLUMN is_moved INTEGER NOT NULL DEFAULT 0;
  -- 1 if nobody wants this news from this message any more.
  ALTER TABLE message_items ADD COLUMN is_obsolete INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE dispatchers ADD COLUMN sub_project_id INTEGER REFERENCES sub_projects(id);
  -- With chat_of the part of the project whose orchestrator chat this thread is or was.
  ALTER TABLE threads ADD COLUMN chat_sub_project_id INTEGER REFERENCES sub_projects(id);
  -- Each try or order to start an orchestrator chat. One at a time for each part of a project.
  CREATE TABLE new_chat_starts (
    id INTEGER PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id),
    sub_project_id INTEGER REFERENCES sub_projects(id),
    ref TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL DEFAULT 'Orchestrator',
    state TEXT NOT NULL CHECK (state IN ('requested', 'starting', 'started', 'failed', 'dropped')),
    -- A due ticket, or who ordered the chat.
    origin TEXT NOT NULL DEFAULT 'due' CHECK (origin IN ('due', 'user', 'agent')),
    -- For a requested one the time of the order.
    attempt_at TEXT NOT NULL
  );
  INSERT INTO new_chat_starts (id, project_id, ref, state, attempt_at)
    SELECT id, project_id, ref, state, attempt_at FROM chat_starts;
  DROP TABLE chat_starts;
  ALTER TABLE new_chat_starts RENAME TO chat_starts;
  CREATE UNIQUE INDEX chat_starts_open ON chat_starts(project_id, COALESCE(sub_project_id, 0))
    WHERE state IN ('requested', 'starting');
  `,
  `
  -- Also the command that empties the context of a dispatcher, and the message that starts it again. SQLite cannot change
  -- the check of a column.
  ALTER TABLE messages ADD COLUMN new_news TEXT
    CHECK (new_news IN ('tickets', 'starts', 'stalls', 'notes', 'loss', 'sub_project', 'role', 'clear', 'wake'));
  UPDATE messages SET new_news = news;
  ALTER TABLE messages DROP COLUMN news;
  ALTER TABLE messages RENAME COLUMN new_news TO news;
  -- The board does not tell a chat of a loss itself any more. alert_id is now the message that the user ordered.
  UPDATE dispatchers SET alert_id = NULL
    WHERE alert_id IN (SELECT id FROM messages WHERE news = 'loss' AND state IN ('pending', 'sending'));
  UPDATE messages SET state = 'cancelled', error = NULL, waits_for_input = 0
    WHERE news = 'loss' AND state IN ('pending', 'sending');
  -- The last message with which the board started the dispatcher.
  ALTER TABLE dispatchers ADD COLUMN wake_id INTEGER REFERENCES messages(id) ON DELETE SET NULL;
  -- The wakes after a failed turn since its last completed turn.
  ALTER TABLE dispatchers ADD COLUMN wakes INTEGER NOT NULL DEFAULT 0;
  -- For the time of the last renewal.
  CREATE INDEX messages_wakes ON messages(thread_id, attempt_at) WHERE news = 'wake';
  `,
  `
  -- A sign-in that ended and that only the user can do, until somebody says that it is done.
  CREATE TABLE sign_ins (
    -- In lower case.
    name TEXT PRIMARY KEY,
    -- The project that noticed it.
    project_id TEXT NOT NULL REFERENCES projects(id),
    reporter_id TEXT NOT NULL,
    note TEXT NOT NULL,
    -- The thread that opens the dialog. In outbox.ts asker_id is the thread that gets an answer.
    dialog_thread_id TEXT NOT NULL,
    -- 1 if the asker is an orchestrator chat. 0 if the caller asks itself, because no chat works.
    is_chat INTEGER NOT NULL CHECK (is_chat IN (0, 1)),
    -- The message to this chat. Null if the asker ran the command itself.
    message_id INTEGER REFERENCES messages(id) ON DELETE SET NULL,
    asked_at TEXT NOT NULL,
    -- 0 after its time, or after its asker was lost. The next report then asks again.
    is_open INTEGER NOT NULL DEFAULT 1 CHECK (is_open IN (0, 1))
  );
  -- The threads that get a message when it is done.
  CREATE TABLE sign_in_waiters (
    name TEXT NOT NULL REFERENCES sign_ins(name) ON DELETE CASCADE,
    thread_id TEXT NOT NULL,
    project_id TEXT NOT NULL REFERENCES projects(id),
    joined_at TEXT NOT NULL,
    PRIMARY KEY (name, thread_id)
  );
  DROP INDEX messages_wakes;
  ALTER TABLE messages ADD COLUMN new_news TEXT
    CHECK (new_news IN ('tickets', 'starts', 'stalls', 'notes', 'loss', 'sub_project', 'role', 'clear', 'wake',
      'sign_in', 'sign_in_done'));
  UPDATE messages SET new_news = news;
  ALTER TABLE messages DROP COLUMN news;
  ALTER TABLE messages RENAME COLUMN new_news TO news;
  CREATE INDEX messages_wakes ON messages(thread_id, attempt_at) WHERE news = 'wake';
  -- Check whether this thread already heard that the sign-in is done.
  CREATE INDEX messages_sign_ins ON messages(thread_id, attempt_at) WHERE news = 'sign_in_done';
  -- The thread that waited for a sign-in.
  ALTER TABLE messages ADD COLUMN waiter_id TEXT;
  -- The last attempt told the dispatcher the new rule for sign-ins.
  ALTER TABLE messages ADD COLUMN has_sign_in_rule INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE dispatchers ADD COLUMN needs_sign_in_rule INTEGER NOT NULL DEFAULT 0;
  UPDATE dispatchers SET needs_sign_in_rule = 1;
  `,
  `
  DROP INDEX messages_wakes;
  DROP INDEX messages_sign_ins;
  ALTER TABLE messages ADD COLUMN new_news TEXT
    CHECK (new_news IN ('tickets', 'starts', 'stalls', 'notes', 'loss', 'sub_project', 'role', 'clear', 'wake',
      'sign_in', 'sign_in_done', 'token_saver'));
  UPDATE messages SET new_news = news;
  ALTER TABLE messages DROP COLUMN news;
  ALTER TABLE messages RENAME COLUMN new_news TO news;
  CREATE INDEX messages_wakes ON messages(thread_id, attempt_at) WHERE news = 'wake';
  CREATE INDEX messages_sign_ins ON messages(thread_id, attempt_at) WHERE news = 'sign_in_done';
  `,
  `
  ALTER TABLE questions ADD COLUMN dialog_thread_id TEXT;
  ALTER TABLE questions ADD COLUMN dialog_message_id INTEGER REFERENCES messages(id) ON DELETE SET NULL;
  ALTER TABLE questions ADD COLUMN is_told INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE questions ADD COLUMN is_passed_on INTEGER NOT NULL DEFAULT 0;
  UPDATE questions SET is_told = 1;

  ALTER TABLE sign_ins ADD COLUMN is_told INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE sign_ins ADD COLUMN question_number INTEGER REFERENCES questions(number) ON DELETE SET NULL;
  UPDATE sign_ins SET is_told = 1;
  -- A background agent that asked before this update waits for the next report.
  INSERT OR IGNORE INTO sign_in_waiters (name, thread_id, project_id, joined_at)
    SELECT name, dialog_thread_id, project_id, asked_at FROM sign_ins WHERE is_chat = 0;
  UPDATE sign_ins SET dialog_thread_id = '', is_open = 0 WHERE is_chat = 0;

  ALTER TABLE push_jobs ADD COLUMN is_direct INTEGER NOT NULL DEFAULT 0;

  DROP INDEX messages_wakes;
  DROP INDEX messages_sign_ins;
  ALTER TABLE messages ADD COLUMN new_news TEXT
    CHECK (new_news IN ('tickets', 'starts', 'stalls', 'notes', 'loss', 'sub_project', 'role', 'clear', 'wake',
      'sign_in', 'sign_in_done', 'token_saver', 'questions'));
  UPDATE messages SET new_news = news;
  ALTER TABLE messages DROP COLUMN news;
  ALTER TABLE messages RENAME COLUMN new_news TO news;
  CREATE INDEX messages_wakes ON messages(thread_id, attempt_at) WHERE news = 'wake';
  CREATE INDEX messages_sign_ins ON messages(thread_id, attempt_at) WHERE news = 'sign_in_done';
  `,
]

export async function openDatabase(home: string, migrations: string[] = MIGRATIONS): Promise<Db> {
  const sql = new DatabaseSync(join(home, 'kanban.db'))
  sql.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON')
  sql.function('has_words', { deterministic: true }, hasWords)
  const version = (sql.prepare('PRAGMA user_version').get() as { user_version: number }).user_version
  if (version > migrations.length) {
    sql.close()
    throw new StartupError(`The database in ${home} has version ${version}. This kanban version is too old for it.`)
  }
  if (version > 0 && version < migrations.length) await backUp(sql, home, version)
  for (let next = version; next < migrations.length; next++) {
    sql.exec(`BEGIN IMMEDIATE; ${migrations[next]}; PRAGMA user_version=${next + 1}; COMMIT`)
  }
  return new Db(sql)
}

async function backUp(sql: DatabaseSync, home: string, version: number): Promise<void> {
  const folder = join(home, 'backups')
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  const timestamp = new Date().toISOString().replaceAll(':', '-')
  await backup(sql, join(folder, `kanban-v${version}-${timestamp}.db`))
  const byTime = (name: string) => name.replace(/^kanban-v\d+-/, '')
  const backups = readdirSync(folder)
    .filter((name) => /^kanban-v\d+-.+\.db$/.test(name))
    .sort((a, b) => byTime(b).localeCompare(byTime(a)))
  for (const old of backups.slice(KEPT_BACKUPS)) rmSync(join(folder, old))
}

/** Values for the ? parameters, or one object for the :name parameters. */
type Parameters = SQLInputValue[] | [Record<string, SQLInputValue>]

type Change = { topic: Topic; key?: string }

export class Db {
  readonly #sql: DatabaseSync
  readonly #statements = new Map<string, StatementSync>()
  #open = false
  #changes: Change[] = []
  #afterCommit: (() => void)[] = []
  /** Gets each committed change. */
  onChange: (event: ChangeEvent) => void = () => {}

  constructor(sql: DatabaseSync) {
    this.#sql = sql
  }

  all<T>(query: string, ...values: Parameters): T[] {
    return this.#prepare(query).all(...(values as SQLInputValue[])) as T[]
  }

  get<T>(query: string, ...values: Parameters): T | undefined {
    return this.#prepare(query).get(...(values as SQLInputValue[])) as T | undefined
  }

  /** Returns the number of changed rows. */
  run(query: string, ...values: Parameters): number {
    return Number(this.#prepare(query).run(...(values as SQLInputValue[])).changes)
  }

  insert(query: string, ...values: Parameters): number {
    return Number(this.#prepare(query).run(...(values as SQLInputValue[])).lastInsertRowid)
  }

  /** Runs all writes of fn in one transaction. A nested call joins the open transaction. */
  tx<T>(fn: () => T): T {
    if (this.#open) return fn()
    this.#sql.exec('BEGIN IMMEDIATE')
    this.#open = true
    let result: T
    try {
      result = fn()
      this.#sql.exec('COMMIT')
    } catch (error) {
      if (this.#sql.isTransaction) this.#sql.exec('ROLLBACK')
      this.#changes = []
      this.#afterCommit = []
      throw error
    } finally {
      this.#open = false
    }
    this.#publish()
    return result
  }

  /** Reports a change to the open boards after the commit. No key means that the topic changed as a whole. */
  changed(topic: Topic, key?: string): void {
    this.#changes.push(key === undefined ? { topic } : { topic, key })
  }

  afterCommit(fn: () => void): void {
    this.#afterCommit.push(fn)
  }

  close(): void {
    this.#sql.close()
  }

  #prepare(query: string): StatementSync {
    let statement = this.#statements.get(query)
    if (!statement) {
      statement = this.#sql.prepare(query)
      this.#statements.set(query, statement)
    }
    return statement
  }

  #publish(): void {
    const changes = this.#changes
    const callbacks = this.#afterCommit
    this.#changes = []
    this.#afterCommit = []
    for (const callback of callbacks) callback()
    if (changes.length > 0) this.onChange(mergeChanges(changes))
  }
}

function mergeChanges(changes: Change[]): ChangeEvent {
  const event: ChangeEvent = { topics: [...new Set(changes.map((change) => change.topic))] }
  const ticketKeys = keysOf(changes, 'tickets')
  const questionKeys = keysOf(changes, 'questions')
  const standingKeys = keysOf(changes, 'standing')
  if (ticketKeys) event.ticketKeys = ticketKeys
  if (questionKeys) event.questionKeys = questionKeys
  if (standingKeys) event.standingKeys = standingKeys
  return event
}

function keysOf(changes: Change[], topic: Topic): string[] | null {
  const keys = changes.filter((change) => change.topic === topic).map((change) => change.key)
  if (keys.length === 0 || keys.includes(undefined)) return null
  return [...new Set(keys as string[])]
}

export function now(): string {
  return new Date().toISOString()
}
