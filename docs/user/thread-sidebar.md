# Working with threads

Use a new thread for a separate task. Choose **New worktree** when its code changes
need a separate branch and working directory. Threads in the same checkout share its
branch, so syy3code refuses a branch switch there while one of them is working.

## Resize or hide the sidebar

On web and desktop, drag the sidebar's right edge to resize it. Continue left past its minimum
width to preview hiding it, then release to keep it hidden. Dragging back right before releasing
shows it again and continues resizing.

Move the mouse to the middle of the left window edge to find a handle. Drag it right or click
it to show the sidebar again. Dragging back to the edge before releasing hides the preview
and leaves it hidden. The sidebar toggle and shortcut still keep it open.

To hide the sidebar links to Pull requests, Issues, or Usage, open **Settings → General →
Sidebar → Navigation entries** and clear the ones you do not use. The choice is saved on the
device you change it on. Settings always stays in the sidebar, so you can turn a link back on from
the same menu, or use its reset button to show them all.

## Choose what thread rows show

On web and desktop, open **Settings → Appearance → Sidebar thread rows → Customize** to pick what
each thread's card shows, and where. Rows look as they always have until you change something here.

- **Move an item**: Drag it to another place or line. With the keyboard, focus an item and use the arrow keys: left and right within its line, up and down to another line.
- **Hide an item**: Drop it on **Hidden**. Branch and running subagents start there. The title always shows.
- **Icon only**: The menu on Environment and Branch leaves out the name, which still shows on hover. The menu on the title lets a long one wrap to a second line.
- **Row height**: **Fit each thread** drops lines a thread has nothing for. **Same height** keeps every card the same size.

A thread's status takes the place of its time. If you hide the time, the status still shows at the
end of the top line. Marks such as the pin, an unsent draft, and a low-memory warning always show.

With **Boring sidebar (group by project)** and two-line rows, folder threads follow the same choice
under their title. Threads in a group, one-line folder rows, and **Snoozed** and **Settled** keep
their own arrangement and only leave out what you hide.

**Reset** brings back the original rows. Each device keeps its own choice.

## Filter the thread list

On web and desktop, open **Projects** beside Search. With more than one environment, expand
**All environments** and uncheck the ones to hide. Their drafts and search results are hidden too.
If a hidden thread needs your approval or answer, the filter button shows how many are waiting.
Check **All environments** to show everything again.

syy3code remembers the choice on this device, and new environments appear by default. If you hide
the last environment that contains your selected project, the filter switches to **All projects**.
If you uncheck every environment, the project comes back when you select an environment that
contains it.

## Start a thread

On web and desktop, **New thread** opens the project picker when you have more than one
open project in the default or project-grouped sidebar. Archived projects don't count. **Shift-click** to start in
the current project, or use a project's own new-thread action. A new thread carries
your model and mode selections, unless the destination project has its own model default.
Its branch and workspace mode come from your configured defaults. To continue in
an existing worktree, use **New thread in this worktree** from the branch toolbar.
While the sidebar is filtered to one project, the sidebar's **New thread** button
starts the thread in that project instead of asking which project to use.

On mobile, **New thread** starts in the current thread's project, or else in the
project the thread list is filtered to, or else in the last project you opened
or chose on that device. If none is available, the project picker opens. Turn
off **Settings → General → Use last project** to choose a project every time.
When you pick a project that is on more than one machine, the thread starts on
a connected one if any is connected.

When you change a new thread's project, syy3code stays in the current environment
if that project exists there. Otherwise it selects an environment that has it.

### Start without a project

A thread does not need a project. To start one without a project, click **or
start without a project** under a new thread's heading, pick **No project** from
the project menu in that heading or from **New thread in...** in the command
palette, or press `mod+alt+n`. On mobile, pick **No project** from the project
list. It starts on your current machine; before sending, pick another machine
from the machine menu to move it there. To move a draft into a project, pick the
project in the heading.

Each thread without a project works in its own folder under `~/.syy3code/scratch` (the
`scratch` folder of your T3 data directory), named after its date, the first words
of its first message, and a short id, like
`2026-09-25-convert-these-pngs-to-webp-a1b2c3d4`. Deleting a thread keeps its
folder, so the files the agent wrote stay until you delete them. Branch, worktree, and diff controls stay hidden because
these folders are not Git repositories. This is unavailable when the data
directory itself sits inside a Git checkout.

When the work grows into something real, pick **Turn into project** from the
thread's menu. The thread's folder becomes a project where it is, so nothing
moves and the agent keeps working in the same place. Other threads in that folder
move with it. Rename the project in its settings, and use **Initialize Git** to
get branch and diff controls.

### Start in the background

In a desktop browser or the desktop app, press `Cmd+Enter` on macOS or `Ctrl+Enter`
on Windows and Linux to start a new thread and immediately open another draft. The
next draft keeps the workspace mode and base branch you selected. With **New
worktree**, each background submission creates its own worktree.

### Send and go to the next thread

In an existing idle thread, the same `Cmd+Enter` or `Ctrl+Enter` sends the message
and opens the next thread in the list. After the last thread it opens a new thread.
If your send shortcut already requires `mod+Enter`, add `Shift`.

To send the same prompt to several models on web or desktop, **Shift-click** models
in a new thread's model picker to add or remove them. A regular click returns to a
single model. Choose a base branch and send. Each selection starts a separate thread
and worktree while you stay in the new thread composer. This requires a Git project.

### Cancel a worktree's setup

Cancelling while a new worktree is being set up removes the worktree and its branch. If it already
holds work, such as an edited file, a commit, or an ignored file like `.env`, including one inside a
submodule, the thread keeps the worktree and a note in the thread says why. Files a setup script
wrote count too, except `node_modules`. If the worktree folder is already gone, its branch still
stays while it has commits found nowhere else.

## Move a thread on the same machine

Choose **Move to project…** from an idle thread's menu or the command palette. The thread keeps its conversation and link. The next message runs in the destination project folder. Files stay in the folder where you left them.

If a turn fails because its workspace folder is missing, T3 pauses sending and shows recovery options at the end of the conversation. If you restore the folder yourself, use **Check again** to re-enable sending.

If the server could not recreate a thread's missing worktree, the same options appear with the reason, such as the branch being checked out somewhere else, or other files already being in the worktree's place. Sending stays available: fix the cause, then send a message or choose **Resume** to try again.

- **Change project folder** opens the folder picker on the thread's machine. Threads that use the project folder pick up the new path. For a thread in a missing worktree, **Choose folder** changes that thread's workspace.
- **Continue without project** moves only this thread to an empty folder managed by T3 Code. Use **Move to project…** when you want to attach it to a project again.

## Pin and reorder threads

Pin a thread from its menu to keep it above your active work.

On web and desktop, unpinning, settling, snoozing, and archiving a thread each show
a notification with **Undo** for five seconds. Undo restores the thread's previous
state, including its pinned position, and reopens an archived thread you were
viewing. Discarding an unsent draft from the sidebar works the same way: Undo brings
back its text and attachments. `mod+z` triggers the most recent Undo, even from the composer; see
[Keybindings](./keybindings.md#commands-with-special-behavior).

On web and desktop, you can also drag files from your computer onto any thread or draft row:
it opens and the files are attached in its composer, ready for
your next message. The same per-message file limits apply as when attaching
files directly; see [Attach files](./composer.md#attach-files).

On web and desktop, pinning or unpinning a thread keeps the sidebar at your current
scroll position instead of following the thread to its new place in the list.

Pinning does not prevent automatic settlement. Settling a thread removes its pin.

On web and desktop, drag a thread between sections to change its state. Drag a thread up into
the pinned section to pin it at the spot you drop it; drag a pinned thread down into the active
list to unpin it. Dragging a thread onto the **Settled** header settles it, and dragging a settled
thread into the active list un-settles it. A snoozed thread can be dragged out of the snoozed
shelf, which wakes it, but threads cannot be dragged into the shelf because snoozing needs a wake
time. Dragging a pinned thread out of the pinned section does not ask for unpin confirmation.
Pinned and active boundary labels appear only while dragging, without moving the rows. The
other rows slide aside to show where the thread will land. When you cross into another section,
the dragged thread shows the action the drop performs, with its icon: **Pin**, **Unpin**,
**Settle**, **Un-settle**, or **Wake**. Its status and hover actions hide during the drag. A pinned
thread keeps its pin only while it stays in the pinned section; once it leaves, the badge takes
over. Reordering within the same section shows no badge. When there are no pins, drag to the top
edge to pin a thread. Section labels stay readable for the whole drag, and the section the
thread is over takes the accent color. Section labels also
identify empty sections and a collapsed settled shelf.

Drag within the pinned or active section to change its order. Other rows slide aside to show the
spot where the thread will land. Drops into either section keep the position you choose. On
mobile, open a thread's menu and choose **Arrange threads**. Drag a handle within or between
**Pinned** and **Active** to reorder, pin, or unpin. Drop onto the **Settled** divider to
settle a thread. The dragged card shows the action before you release it. Expand **Snoozed**
or **Settled** to drag a parked thread back into either live section. Each drop saves; close the sheet to return to the thread list.
**Move up** and **Move down** are also available in the thread menu. The server
saves the order, so it survives a refresh and appears on your other connected devices.

On web and desktop, the list also animates section changes made with thread actions such as
**Pin**, **Settle**, and **Snooze**. These transitions respect your system's reduced-motion
preference. While dragging, rows follow the insertion gap without replaying a second transition
after the drop.

New threads appear above the active threads you have arranged. **Return to time order** in a thread's
menu clears its active position. Settling clears a thread's active
position, so using **Un-settle** returns it to the top. Pinning and snoozing preserve its active
position until you move it again. Thread activity does not change the order while the
[Working section](#fold-working-threads-beta) is off. The settled shelf
continues to use settlement time.

If dragging is unavailable for one environment, update the syy3code server running in that
environment. Pinned and active reordering require server support. Threads from older servers keep
their default order until the server is updated.

To generate a fresh title from the conversation, open a thread's menu and choose
**Regenerate title**. The action is unavailable while title generation is in progress
or when the connected environment needs a server update.

To change how titles are written, add **Thread title instructions** in **Settings → Threads →
Text generation**, under Advanced, such as a length limit or an identifier to put first. They apply to new and
regenerated titles. Select a project to give it its own instructions.

Agents connected through syy3code can use the same server-owned metadata workflow to
rename a thread, regenerate its title, or link and unlink a pull request. These changes
appear on web, desktop, and mobile without requiring the originating browser to remain
open.

### Fold working threads (beta)

Threads that are working or waiting on work they will resume from move into a collapsed
**Working** section below the active list.
That includes subagents, watched pull requests with checks still running, Claude monitors and
`sleep` timers, and background commands or other monitors the agent says it is waiting on. A dev server or other process an agent leaves running does not keep a thread
there. A thread returns to the top of the active list when it finishes, fails, or needs an approval or
answer. The Working section lists the thread you last sent work to first. Pinned threads stay in
the pinned section. Threads in a group (beta) stay with their group in Active or Pinned.

This is on by default. Turn it off with **Settings → General → Working section** on web and desktop,
or **Settings → General → Working section** on iOS and Android. Each device keeps its own
choice.

While this is on, the active list is ordered by when each thread last came back to you. On web and
desktop, drag a thread to keep it at another spot. Only the threads you drag hold their place; the
rest stay in time order around them. A dragged thread that works again returns to the top like any
other. To undo a drag, open the thread's menu and choose **Return to time order**. Select several
threads to return them together. On an older syy3code server, a thread you drag goes
back to its place by time.

Positions you saved with this off do not change the order here. They return when you turn it off.

### Thread groups (beta)

Enable **Settings → Labs → Thread groups** for each machine. The setting belongs to the machine, so web, desktop, and mobile all follow it. A group keeps threads with a shared goal together in the sidebar. Its threads can be in different projects and on different machines.

**Add to group** and **Move to group** hide a group once all its threads are settled. Reopen a thread to list the group again. Typing a listed group's name joins it. Typing a settled group's name creates a separate group.

- **Add threads** (web/desktop): Open **Add to group** in a thread's menu and pick a group, or choose **New group…** to name one. Select several threads first to add them together. **Remove from group** takes a thread out.
- **Start a thread in a group** (web/desktop): Choose **New thread in group** in the group's **⋯** menu. It opens a draft that joins the group when you send it. When the group's threads are in more than one project or on more than one machine, pick where the thread starts. The draft is separate from the project's normal new-thread draft.
- **Where groups list** (web/desktop): In **Pinned**, **Active**, and **Snoozed**, groups list above ungrouped threads. With **Boring sidebar (group by project)** on, active groups list above the project folders, and their threads leave their folders. Threads in a group cannot be dragged, and a thread cannot be dropped inside a group: use **Add to group**, **Move to group**, or **Remove from group** instead.
- **Threads an agent starts**: When a thread starts another thread, the new thread joins its group. If the first thread has no group, both join a new group named after it. This also applies to a thread started on a linked machine when both machines have the setting on. A fork joins the group of the thread you forked, and a thread with no group joins a new group with its first fork. Subagents, side chats, delegated tasks, and workflow steps do not join groups, and a thread one of them starts gets no new group. A thread you take out of a group stays out. If you take the first thread out, the next thread it starts joins a new group with it. On web and desktop, a thread that an agent started lists indented under the thread that started it, while both are in the same section of the group; otherwise it lists with the others.
- **Ask an agent**: Agents can read each thread's group and add or remove threads, on this machine and on linked machines. Ask one to organize your threads, or schedule a task that keeps them organized. Agents can also choose an icon for a group.
- **What each row shows**: Only the details that differ between the group's threads: machine, model, pull request, or project. Details that all threads share are left out.
- **Act on the group** (web/desktop): Right-click the group's heading or open its **⋯** menu. It ungroups the group's threads, or opens **Edit group** to change its name, icon, and color. Pin, settle, reopen, snooze, and wake act on the threads under that heading. **Unpin group** in **Pinned** unpins every pinned thread in the group, also threads in other projects and snoozed threads. Snoozed threads stay snoozed. A group with threads in more than one section has a heading in each. Each thread still has its own menu and hover controls. **Settled** lists a large group one page at a time: a count such as **10+** means more of the group's settled threads are below **Show more**.
- **Collapse**: Click a group's heading to fold its threads under it. The thread you have open stays visible. Groups in **Snoozed** and **Settled** start folded. A folded heading shows a dot when one of its threads needs you, failed, finished unread, or is working. Every heading counts the group's pull requests. Each device remembers which groups you folded.
- **Order**: A group stays in place while its threads run, ask for input, or finish, also with the **Working** section on. The first thread in the group lists first, and new threads join below the others. Snoozed and settled threads stay in their sections.
- **Snoozed groups**: A thread you add to a group whose open threads on that machine are all snoozed is snoozed with them, until the latest wake time set when it joins. Settled and archived threads do not count, and a thread that waits on you stays awake.

To tint each group's heading and threads with the group's icon color, turn on **Settings → Labs → Group color background** on web and desktop. Each device keeps its own choice.

While the setting is off for a machine, its threads list as normal threads on every device, and its agents cannot see or change groups. The threads keep their groups, which show again when you turn the setting on. A group with threads on several machines shows only the threads from machines that have it on.

Mobile shows groups. Create and edit them on web or desktop. Threads on a machine with an older server cannot join a group until you update it. Rename and ungroup do not reach archived threads, or older settled threads this device has not loaded.

### Group threads by project (beta)

Turn on **Settings → Labs → Boring sidebar (group by project)** on web and desktop to put active
threads in a folder for each project. Pinned projects come first. A project with no active
threads has no folder unless it is pinned or you pick it in the project filter. An archived
project's folder comes last and shows only while it has active threads. Click a folder to open or
close it. A closed folder shows how many threads it holds, and a dot when one of them
needs you. Use the pen button on a folder, or right-click it, to start a thread in that project.
Pinned threads stay above the folders, and Snoozed and Settled stay below them. In this mode you
can drag a thread onto the composer to mention it, but not reorder it within the sidebar, and the
Working section is off. Drop a thread on another project's folder to open **Move to project…** with
that project chosen. Each device keeps its own choice.

On web and desktop, set **Settings → General → Project order** to **Manual**, then drag a
project folder onto another folder to move it and its threads. Pinned projects stay above
unpinned projects.

## Settle finished work

Choose **Settle thread** from its menu to move finished work out of the active list
without deleting the conversation. **Un-settle thread** restores it to active work
and prevents automatic settlement until new activity resumes the usual rules.
Manually settling an idle thread dismisses unanswered async questions without
sending an answer or restarting the agent. Settling also closes the thread's
terminals that wait at an idle prompt, and keeps their output. A terminal that
runs a command, such as a dev server, stays open unless its action has **Stop this action
when the thread settles** enabled in Settings > Projects > Actions. You can also set
`"stopOnSettle": true` on a `t3.json` action and import it there. Start the command through
that action so T3 can stop its terminal and child processes. Commands started through an
agent's own shell tools are managed by the provider.

You can settle or snooze a thread while its environment is offline. The thread shows
**Pending** (**Waiting to sync** on mobile), and the change is sent when the environment
reconnects. Undo, Un-settle, or Wake before then cancels it. If the thread changed there in
the meantime, the environment's state wins and your change is dropped. A thread with a
pending settle cannot be snoozed until it syncs.

To reclaim disk space from settled work, turn on **Run in the thread's worktree when the
thread settles** for one of the project's actions, or set `"runOnSettle": true` on a
`t3.json` script, for example `cargo clean`. It runs each time a thread in its own
worktree settles, manually or automatically, even if a terminal there still runs a
command such as a dev server. Threads in the project's main checkout skip it. Settle
scripts run one at a time across the server. Its terminal closes when the command
succeeds and stays open when it fails. A project can have one such action, and one that runs
when a worktree is created; to run several commands, combine them in one action.

On web and desktop, press a thread's **Settle** button and drag up or down to
settle every thread in that section between it and the one you release on.
The **Un-settle** and **Wake** buttons work the same way in their sections.
Press `Escape` while dragging to cancel.

By default, environments settle inactive threads after seven days and settle
threads whose pull request merged. A closed pull request can also settle an idle
thread. An empty thread's inactivity counts from when it was created.
Work in progress, pending questions or approvals, and background work the agent
is waiting on prevent automatic settlement. An open pull request does not prevent inactivity
settlement unless you turn on **Keep threads with a PR** in **Settings → Threads**,
but an old closed or merged pull request does not settle work you
resumed after it closed. Your own messages count as resuming, and so does a
message an agent sends with `t3_thread_send` or `syy3code thread send`. A turn that finished
background work or a pull request watch starts on its own does not.

To keep one thread out of the settled shelf no matter how long it sits idle, open its menu,
choose **Auto-settle behavior**, and pick **Never**. The current option is checked. Pick
**Follow settings** to return to the rules in **Settings → Threads**. While those rules are off,
a thread on **Follow settings** does not settle automatically either. Manual settle, snooze, and
archive still work while it is set to **Never**.

Change these rules in **Settings → Threads**.
They continue to run when your apps are closed. On web and desktop, choose an environment at the
top to change only its rules, or **All environments** to update connected environments together.
Mixed values show where the selected environments disagree. Mobile applies these
rules to connected environments that support shared settings. Offline environments
and older servers keep their previous values. Changing a rule does not reopen
already settled threads.

### Settle or archive

Settle is for work that is done for now. A settled thread stays in the sidebar's Settled
section and in search, and a message to it, from you, an agent, or a scheduled task, makes it
active again. Archive is for work you want out of the way. An archived thread leaves the
sidebar and search and shows only in **Settings → Archive**, where you can unarchive or
delete it. It refuses new messages, including ones from agents and scheduled tasks, until you
unarchive it. Removing a project deletes its threads either way.

A scheduled task that posts into one thread keeps running after you archive that thread, and
each run fails. Settle the thread instead, or move or pause the task in **Settings → Scheduled
tasks**.

## Link a pull request

The server finds the PR for each unsettled thread's saved branch, even when your
apps are closed. Settled threads keep their saved links. Update the server if
automatic branch links do not appear.

On web and desktop, right-click a pull request link in a thread and choose
**Link to thread** to select a different PR. Use **Unlink from thread** on the
same link to return to the branch PR, if one exists.

Merging or closing a PR can settle the thread if you opened it there, checked it out there, or linked
it yourself. This also applies to other PRs in the same stack. If the agent links an unrelated PR, you
can track its status without its merge or closure settling the thread. While any linked PR is open,
merging or closing another PR cannot settle the thread.

An agent can also launch a dedicated thread to review a PR. That PR is linked to the new thread from
the start, so merging it settles the review thread, even in a separate worktree. **Un-settle thread**
brings the thread back. A fork of that thread keeps the PR link but not the review role, and asking
for a review in an existing thread does not give it one.

## Find and reference work

On web and desktop, open the command palette with `Cmd/Ctrl+K` to search threads
across connected environments by title, branch, pull request, or project.
Threads you open often or recently rank higher, and for three weeks the thread
you last picked for a query ranks higher when you type that query again.
Threads whose messages contain all your words appear below, under **In
messages**, and open at the matching message. Message search needs at least
one word of three or more letters, or two for Chinese, Japanese, and Korean.
Put a search in double quotes, such as `"missing position files"`, to find only
titles and messages that hold those words together, exactly as typed.
Search leaves out subagents, side chats, workflow steps, tasks another environment
delegated, and threads you moved to another environment. Open those from their parent
thread or the sidebar.
On mobile, the thread list search also lists message matches and opens them at
the matching message; on an iPad with a keyboard, `Cmd+K` opens the same
palette.

The sidebar's thread search keeps the last 10 searches. Select the clock button
beside the search field to run one again, or **Clear search history** to remove
them all. A search is saved when you clear it, open a result, or press Enter with
no results. The history stays in this browser or desktop app and is not sent to
any server.

Use **Settings → Keybindings** to find or customize shortcuts for searching files
and copying a thread reference. A copied reference uses the thread's pull request
link when available, otherwise a link to the thread, which opens it from anywhere
you paste it and pastes into a composer as a thread chip (see
[sharing a thread](./prompt-links.md#share-a-thread)). To copy the thread even
when it has a PR, choose **Copy link** from its context menu, or **Copy
thread** from its long-press menu on mobile.
**Copy other → Thread ID** copies the bare ID for scripts and the `syy3code` CLI. See
[keybindings](./keybindings.md) for custom configuration.

## Inspect agent work

**Limited** means the provider stopped on a usage or rate limit. The conversation
keeps the provider's explanation. Retry after the limit resets, or switch to
another provider instance.
Press **Resume** in an empty composer to continue a limited or interrupted turn
manually when the provider supports native continuation, or send a message to continue.
Do this when the provider reports no reset time, because nothing continues the turn on its own.
Queued messages stay saved while the limit blocks the thread. They run after
the continuation finishes. If the queue was held by a restart, resume it then.

When the provider reports a reset time, choose **Resume at reset** to schedule a
continuation. You can cancel it from the thread. Enable **Resume after
usage limits** in **Settings → Threads** to schedule limit stops by default.
The environment must be running when the reset arrives; it resumes overdue
continuations after a restart. The setting leaves out a workflow step's turn, which its workflow
handles itself; choose **Resume at reset** on its thread if you want it to go on. Stopping the thread, sending a new message,
archiving, or settling it prevents a pending continuation from starting.
Settling or archiving a thread also stops the automatic continuations of the subagents it started.
A **Resume at reset** you chose on a subagent yourself still applies.
If the provider refuses a scheduled resume without giving a new reset time,
syy3code retries after 2, 5, and 15 minutes, then stops. Choose **Cancel auto-resume** or stop the thread
to cancel the next retry.

Choose **Snooze until reset** to hide the thread until its allowance returns.
Snooze and auto-resume are independent: snooze alone wakes the thread without
sending a message; enabling both wakes and continues it. While a thread is snoozed
indefinitely, auto-resume waits until you wake it. **Wake now** cancels
the snooze. Enable **Snooze until limits reset** in thread behavior settings to
snooze limit stops by default. Providers without a reset time offer manual
retry and the normal snooze choices.

On web and desktop, follow subagents alongside other work in the conversation.
Expand the work duration to see folded subagents and their completion notices.
The duration excludes time the parent spent idle waiting for a subagent.
Select a subagent in the conversation or in **Agents** to open it beside the
thread you are in. See
[Open a thread beside the one you are in](#open-a-thread-beside-the-one-you-are-in).

To see every subagent of a thread in one list, running and finished, open
**Subagents** from the right panel's **+** menu, the panel button beside
**Lineage** in the thread details, or **Show subagents** in the command palette.
Click a row to open that subagent, and use the arrow at the top of its tab to go back to the list.

The tab can also open on its own when a subagent starts: turn on **Open subagents,
pull requests, and changes panels proactively** in Settings. Once you close the
panel, it stays closed until another subagent starts. Subagents that have already
finished don't open it. If you close only the tab, it doesn't return during that
turn. While you are in a side chat, it opens behind that tab.

On mobile, open a subagent from its conversation card or **Agents**. On iOS
layouts with an inspector, its thread opens beside the parent. Maximize it to
fill the screen; close the full-screen view to return to the parent and inspector.
Stop on a thread also stops the subagents it delegated to.
Before archiving the parent, wait for its delegated tasks to finish or cancel them.
Archiving a finished subagent's own thread also takes it off the parent's **Agents** and
**Subagents** lists on web and desktop. Unarchive it to list it again.

Subagent threads started by the agent can't take messages; message the parent
thread instead. When such a subagent needs an approval or an answer, the parent
thread asks for it.

Expand a tool call in the conversation to see its full command and output.
Summaries shorten shell wrappers and can still describe the latest call after it
finishes; the call's own result shows its status.

On web and desktop, the thread details card lists the local servers that the
thread's terminals or its Claude agent started, with their ports. Not every one
serves a web page. A server the agent started stays listed after the agent's
turn ends.
Select a server to open it in the browser panel. **Stop** ends the server's job
and keeps the agent, the terminal, and syy3code running. Stop needs terminal
access to the environment and is not available on Windows.

To choose what the thread details card shows, right-click the card or open
**Settings → Appearance → Thread details**. Hidden rows keep their keyboard
shortcuts, such as Open in editor and project scripts. **Reset to default** brings
back the standard rows.

**Agent tasks** is hidden by default. Turn it on there to list the agent's
current task list in the card, with each step marked not started, running, or
completed. It shows the newest list in the thread; steps of a run that has
already ended are not shown as running.

## Open a thread beside the one you are in

On web and desktop, a subagent, a side chat, and a
[thread on a linked machine](remote-access.md#read-a-linked-machines-threads)
all open the same way. Click one to open it as a tab in the right panel, so the
thread you are in stays in view. Hold ⌘ (Ctrl on Windows and Linux) while you
click, or middle-click, to open it in the main view instead. With the keyboard,
Enter and ⌘/Ctrl + Enter do the same. Right-click for **Open in side panel** and
**Open in main view**.

To make the main view the place a plain click opens them, set **Settings → Chat →
Open subagents and side chats in** to **Main view**. The modifier then opens
the side panel.

From a tab, **Open in main view** at the top of the tab, or in the tab's
right-click menu, moves it to the main view. The bottom of the view depends on
the thread: a side chat or a subagent you delegated has a composer, a subagent
the agent started is read-only, and a thread on a linked machine is read-only
with **Connect to interact**.

Other thread links open in the main view as before.

On mobile these threads open in the inspector on layouts that have one, where
Maximize fills the screen, and full screen everywhere else.

## Pop a thread out into its own window (beta)

In the desktop app, enable **Settings → Labs → Thread pop-out windows**. Then choose **Pop out into window** from the thread's title menu, its right-click menu in the sidebar, or the command palette. You can also bind a key to `thread.popout`. The thread opens in its own window, so you can keep it on another screen while you work in the main window.

- A pop-out shows one thread with its thread details, terminal, and right panel. Files, diffs, pull requests, and commands you open or run there stay in that window. It has no thread list.
- To bring a thread back, choose **Return to main window** from the pop-out's title menu, or **Bring back here** in the main window. Closing the pop-out also returns the thread, and leaves the main window where it is. A running turn and open terminals continue.
- When you follow a link to another thread from a pop-out, its own window comes forward if it has one. Otherwise, the thread opens in the main window. A quote takes you to the quoted text in the window that shows it.
- New threads, Settings, and the command palette open in the main window. The pop-out stays open.
- A browser tab that the desktop app hosts stays in the main window. Its tab in the pop-out offers **Return to main window to view browser**. Side chats and other threads opened as right-panel tabs show again when the thread returns.
- Pop-outs close with the main window.

## Side chats

A side chat lets you ask a question about a thread without adding to it. It starts
with what the thread knows, and the thread keeps working while you ask.

On web and desktop, start a message with `/side` or `/btw`, then your question.
You can also choose **New side chat** in the command palette, assign a shortcut
to that command, or choose **Side chat** from the right panel's **+** menu. The
side chat opens as a tab there, with its own composer. Side chats do not show in the
sidebar. Find one again under **Side chats** in thread details, where it opens
[like a subagent does](#open-a-thread-beside-the-one-you-are-in).

To ask about a passage on web and desktop, select text in an assistant message or
an HTML preview in the chat and choose **Ask in side chat**. A new side chat opens
with the selection quoted in its composer. Nothing is sent until you send it, and
the parent thread's draft stays as it is.

A side chat starts in the same folder with the parent thread's permissions and
model. On web and desktop, set a **Default side chat model** in **Settings →
syy3code**. It is saved on that device. If you have more than one environment, the
setting says which one's models it lists. If the model is unavailable on the
connected server, the side chat uses the parent's model.

On web and desktop, put a model mention before the question to pick a model for one
side chat, for example `/side @claude-opus-5-6 Is this result correct?`. If the name
you type matches several models or none, the side chat does not start and your message
stays in the composer, so you can pick the model from the `@` menu. When several
accounts offer the same model, its full name uses the parent thread's account. To
mention something other than a model, write your question first.
You can change the model and reasoning level in the side chat's composer.

To use what you learned, choose **Add to chat** at the top of the side chat, or type
`@` and a word from its title in the thread's composer. The thread's message gets a
link to the side chat, and the agent reads as much of it as it needs. This works
while the thread is busy, once you have sent a message in the side chat. An agent on
an external OpenCode server cannot read the link, so put the details in your message
instead.

Closing a side chat you never sent a message in deletes it. To put one you used
away, choose **Archive** at the top of the side chat. It closes the tab and leaves the
**Side chats** list. You cannot archive a side chat while it is working or waiting for
delegated tasks; wait for it to finish. Archived side chats show under
**Settings → Archived threads**, marked **Side chat**, where you can unarchive one to
list it again or delete it for good. If the thread itself is archived, its **Side chats**
list still shows the archived ones.

A side chat row shows a status only when it has something to say: starting, running
(including while subagents or background work it started are still going), queued,
waiting for you, failed or stopped. An idle side chat you have already answered shows
none.

Deleting a thread also deletes its side chats. Archiving a thread also archives its
side chats and stops their work, and unarchiving the thread brings them back.

On web and desktop, send a first message, then choose **Promote to thread** to
continue the conversation in the main view. The promoted thread appears in the sidebar and stays there if you
archive or delete the parent.

Side chats stay in their original project. To continue in another project, choose
**Fork from this response** under a reply, then move the new thread. On web and
desktop, **Context from** links back to the thread that supplied the side chat's context.

On mobile, a thread lists its side chats above the composer. Tap one to open it and
answer its questions.

## Snooze until later

To change the choices in the snooze menu, open **Settings → Threads → Snooze options**.
Each option is a duration, such as 3 hours, or a time on a day, such as 9:00 PM
tomorrow. A weekday means the next one after today. Menus list the options soonest
first and hide a today option after its time passes. Saved with **All environments**
selected, the options apply to every connected environment, and the mobile app uses them too.

Choose **Snooze → Custom…** from a thread's menu to pick a date and time in your
local time zone, or a duration in minutes, hours, or days. Durations start when
you confirm; one day means 24 hours. On web and desktop, you can also snooze
several selected threads together. **Snooze → Indefinitely** keeps a thread snoozed until
you wake it; it still comes back early in the cases below. Choose **Wake thread** to bring a
thread back early.

A snoozed thread keeps working and stays hidden until its wake time, even while
its agent wakes itself for background work. It comes back early for an approval,
a new question, background work that starts waiting on you (such as a sign-in only you can
finish), a failed run, or a message or answer you send. You can snooze an existing
question and answer when the thread wakes; the question stays unanswered.
