# Threads from older syy3code versions

On your first V2 launch, syy3code copies the V1 database, `state.sqlite`, into `statev2.sqlite`
in the same data directory and migrates the copy. Your threads appear automatically, with full
transcripts imported as needed. You do not need to run an import command.

V1 continues using its original database while V2 uses the copy. The database import can run while
V1 is open. Opening V2 again resumes your V2 history. The copy happens only once: later conversations
and changes in either version do not sync to the other. Settings, attachments, and workspace files
remain shared.

The V2 desktop app uses a separate browser profile, so browser cookies and caches do not carry
over from V1. You may need to sign in again to websites opened inside the app. On its first launch,
the V2 desktop app copies stashed prompts, unsent drafts, layout, and theme from V1. Anything you
change in V2 afterwards stays in V2.

The migrated thread keeps its title, project, provider and model selection, permission and
interaction modes, branch or worktree, archive state, settlement state, snooze and pin state, and
linked pull request. syy3code also brings over user and assistant messages, their timestamps, and
supported attachments. Large histories may appear in stages while the server imports transcripts.

The migration does not recreate the old provider's live session. It also does not convert old run
records, checkpoints and diffs, tool activity, approval history, or proposed plan history into the
new format. These items may be absent from a migrated timeline even though the conversation text is
present.

## Continuing a migrated thread

The first new message starts a fresh provider session. syy3code selects intact user and assistant
messages using the same [handoff budget](./portable-handoffs.md) as a provider switch. Omitted text
remains in the thread and can be retrieved by the agent. The migration retains its separate
32,000-character recovery excerpt; neither that excerpt nor the handoff replaces the full imported
transcript.

Before continuing a long or important thread, read the recent transcript and include any older
requirements the agent still needs in your next message. Starting a new thread and pasting a short
handoff is also a good choice when the old conversation contains conflicting instructions.

## Import conversations from T3 Code

You can add conversations from T3 Code to syy3code at any time, including ones you started after
syy3code first copied your T3 Code data. Quit syy3code, or stop its server, then run:

```sh
syy3code import-history
```

It looks for T3 Code on this computer (`~/.t3`), and for databases syy3code set aside because it
could not open them. You can also name a T3 Code folder or a database file:

```sh
syy3code import-history /path/to/copy/statev2.sqlite
```

The command shows how many threads, messages, and attachments it would add, and asks before it adds
them. Add `--dry-run` to only look, which also works while syy3code is running. Add
`--project <folder>` to bring over one project.

- **T3 Code keeps its data.** The import reads a temporary copy, which needs about twice the
  database's size in free disk space. With `--dry-run`, the copy goes to your system's temporary
  folder instead of the syy3code data folder.
- **Threads arrive settled**, in the project that uses the same folder. A project you do not have yet
  is added. If its folder is no longer on this computer, its threads are skipped.
- **Only conversations and attachments come over.** Tool activity, checkpoints, queued messages,
  scheduled tasks, subagent threads, side chats, branches, and worktrees do not. Nothing starts
  running, and your next message in a thread begins a fresh provider session.
- **Running it again is safe.** Threads that are already here stay as they are, so new messages added
  to them in T3 Code do not come over. Threads you deleted here do not come back. If an import stops
  partway, run it again to continue.
- **A database from a newer T3 Code** than this syy3code knows is refused. Update syy3code, then retry.

If syy3code runs as a [background service](./background-service.md) on Linux, stop it with
`systemctl --user stop syy3code.service` first, and start it again afterwards with
`syy3code service restart`.

## Keeping a recovery copy

syy3code does not currently have a whole-thread export command. Before a major server update, stop
the server and copy its `userdata` directory to a safe location. The default is
`~/.syy3code/userdata`; a server started with `--base-dir <path>` uses `<path>/userdata`.

If a migrated transcript is missing from the app, keep that copy unchanged. You can inspect the
old transcript without starting a server against it:

```sh
sqlite3 -readonly /path/to/recovery-copy/state.sqlite
```

At the SQLite prompt, list recent legacy threads:

```sql
.headers on
.mode tabs
SELECT thread_id, title, updated_at
FROM projection_threads
ORDER BY updated_at DESC;
```

Then print one transcript, replacing `<thread-id>` with the value from the first query:

```sql
SELECT role, text, created_at
FROM projection_thread_messages
WHERE thread_id = '<thread-id>'
  AND role IN ('user', 'assistant')
ORDER BY created_at, message_id;
```

Open only the copied database. Do not edit it or point a newer or older server at your recovery
copy. If the affected environment is remote, make and inspect the copy on the machine that runs
that environment.
