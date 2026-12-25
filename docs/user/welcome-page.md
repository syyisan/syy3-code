# Welcome page

syy3code shows a Welcome page when you open a new installation. Existing
workspaces skip it. It shows what syy3code found on the computer you are using,
on one page: your agents, projects from your Claude Code, Codex, and Pi history,
and the phone app. Only an agent is needed to start chatting.

To see the page again, go to **Settings → About → Welcome page** and select
**Open**. Direct links, such as Settings, open normally before setup is done.

To import more projects later, go to **Settings → Projects** and select **Open**
next to **Import projects and their threads**. It scans the computer shown there
and opens the full project list. Choose another computer in Settings to import
from it.

The hosted app at app.t3.codes does not open the page. To add computers, use
**Settings → Environments**.

If syy3code cannot confirm the workspace during startup, it shows
**Still connecting** instead of opening the app. Select **Reload** to try again.

If syy3code cannot read your saved settings, it shows **Could not read settings**.
Select **Retry** after storage becomes available. Setup does not replace
unreadable settings with defaults.

## Agents

Claude Code, Codex, and Antigravity are always listed first, whatever their state. Other agents
found on the computer follow, ready ones on top. **Add more agents** lists every other agent
syy3code supports, A to Z.

**Set up** opens one agent and walks you through numbered steps. Only one agent is open at a time.

1. **Install** runs the vendor's own installer on the computer you are setting up. The agent's row
   names the vendor and the command first; the installer starts as soon as you select **Set up**,
   and it may also change your shell profile. The step is skipped when the CLI is already installed.
2. **Sign in**: press **Open** to open the vendor's sign-in page in a new tab. Nothing opens until
   you press it.
3. **Paste the code**: when the page shows a code, paste it and press **Finish**. On the same
   computer the page finishes the sign-in by itself, so there is no third step.

Codex on another device shows a code instead: copy it, then enter it on the page that **Open**
shows. **Other ways to sign in** lists other methods, such as an API key, and a terminal.
A Codex that uses a ChatGPT account connection signs in under **Settings → Providers** instead.
**Cancel** stops the agent's install or sign-in. Setting up an agent needs permission to manage
providers on that computer.

- **Set up all** installs every agent that is not ready at the same time, then opens them one by
  one. When one is ready, the next one opens. It leaves out agents syy3code is still checking.
- On a computer that cannot install or sign in for you, such as one with an older server, the step
  opens a terminal with the command typed in.
- **Turn on** enables another agent that is off on this computer, including one only
  some projects use. syy3code then checks whether it is installed and signed in.
- When syy3code knows an installed version does not work with it, **Update** opens
  the agent in **Settings → Providers**, which shows the version to use and updates it
  when it can.
- Other agents, and agents that could not load, open their page in
  **Settings → Providers**.
- **Browse** opens the ACP Registry for more agents.
- When an agent is not installed or not signed in, its banner in a chat offers **Set up**, which
  opens this page at that agent. Nothing runs until you select **Set up** there.

On the desktop app, when the folder of the `syy3code` command is not on your `PATH`,
**Add to PATH** adds one line to your shell's startup file.

The setup terminal uses the home directory and environment configured for the
provider instance. Sensitive values remain redacted in Settings and
terminal metadata while the terminal process can use them.

Projects and the phone open once one agent is ready. **Start** waits for that too. Select
**Start without an agent** to finish without one; projects you checked earlier are kept for the
next time you open the page.

## Phone

Select **Set up** and scan the code with your phone. It opens the App Store on an
iPhone and Google Play on Android. Then pair the app with a code from **Settings → Sharing & access**.

## Projects

syy3code finds directories that Claude Code, Codex or Pi has used. Git repositories
are listed first, newest activity on top. When the remote is on GitHub, the
group shows the repository as `owner/name`. Clones with the same remote share
one group. Directories that are not git repositories sit under "Other folders".

The page offers git repositories active within the last 30 days with at least
three conversations, already checked. Projects already in syy3code are not checked
again. Uncheck the box to start without them, or
select **Review all** to pick from everything found, with "Select all" and
"Select none". Linked worktrees of bare repositories
can be offered as separate projects. Conversations in other linked git worktrees
count toward their main checkout, so a repository is offered even if you only
worked in its worktrees. Codex scratch directories under `Documents/Codex` are
not offered.

Your home directory, the system temporary directory and `Downloads` are not offered
on their own. Add one as a project first, for example with `syy3code project add ~`,
and it appears in **Review all** with its conversations.

A large or malformed history can reach the scan limit. syy3code keeps the
projects it found and warns when projects or conversations may be missing.

Imported projects include Claude, Codex and Pi conversations active within the last
30 days. You can continue those conversations in syy3code. Pi is off by default:
open **Add more agents** and select **Turn on** next to Pi, and the page looks for
its sessions too. Pi sessions
are read from each enabled Pi provider's session directory, which follows
`PI_CODING_AGENT_SESSION_DIR` and `PI_CODING_AGENT_DIR` in its environment. A
Pi conversation imports its active branch, the one Pi reopens.

Conversation import is best effort. syy3code keeps the first user prompt and the
newest remaining visible user and assistant messages, with 200 messages total.
It omits tool activity and attachments. For Codex, it omits generated setup
context only when a canonical user event and a valid shared turn ID identify the
same user turn. Ambiguous legacy or response-only context stays in the imported
conversation so syy3code does not remove user text. For Claude, slash commands
and `!` shell commands appear as you typed them; their output, background task
notifications and interruption markers are left out, and a conversation that
only ran commands such as `/clear`, with no reply, is skipped. It reads one
conversation at a time and skips files larger than 4 GiB. It also skips a conversation when the
message text and metadata it keeps need more than 32 MiB of memory. Tool output
does not count toward that limit. It skips a conversation with more than 100,000
records every time, so opening the page again does not import it. It ignores
malformed records and conversations with no messages, such as a session opened
in an editor but never used. It skips unreadable or unparseable conversations.

Each import attempt reads up to 100 conversations and 4 GiB per project.
Conversations with no messages count toward the 4 GiB but not the 100. To
continue a large batch, open the Welcome page again and pick the project in
**Review all**. Completed conversations are not imported again. You can continue
without the remaining history.

If you continued an imported conversation outside syy3code, importing again adds
the new messages, as long as you have not sent a message in that thread here.

A thread you imported and then deleted stays deleted when you import the project
again. To bring one back, select **Review all**, open **Deleted threads in** the
project below the list, and select **Restore**. The thread returns with the
history of the original conversation. What you wrote in it with syy3code comes
back only as far as that conversation holds it. A conversation with no activity
in the last 30 days, or whose file is gone, is not listed. A thread that worked in
a separate folder (a worktree) cannot come back once that folder is gone;
syy3code shows how many there are. If the deletion is
still running, or a fork still shows the thread, syy3code says so and leaves it
deleted. It says the same when the file snapshots from before the deletion cannot
be removed, for example because a repository the thread changed has lost its
`.git` but its folder is still there.

You can start without importing. While an import runs, syy3code stays on the
Welcome page. If you quit, open the Welcome page again from **Settings → About**; the
projects you started stay checked.
