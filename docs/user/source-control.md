# Source control

syy3code integrates with GitHub, GitLab, Forgejo, Gitea, Bitbucket Cloud, Bitbucket Data Center, Azure DevOps, GitCafe, TanStack
Source, and Cursor Origin to clone and publish repositories, create pull requests, and review changes.

## Review turn changes

A turn's changed files and diff show only the turn's own work. When a turn pulls, merges, or
rebases, the files Git brought in are left out. A file stays in the list when the turn edited it,
committed it, or fixed a conflict in it. Use the branch comparison to review everything that changed
against your base branch. Restore still returns the complete saved workspace.

In a [project with several repositories](multi-repo-projects.md),
the Diff pane shows every repository the turn changed. Use the repository picker next to the source picker to narrow the diff to one of
them. Paths in the diff start at the thread's folder, so the same file name in two repositories
stays apart. This works when the project folder itself is not a Git repository; the branch
comparison and uncommitted changes read one repository at a time, chosen from the same picker.

The thread details panel lists each repository the thread has changed, most recent first, with its
branch and uncommitted changes. Expand one to commit, push, or open a pull request in that
repository; a pull request opened there, or already open for its branch when a turn ends, is linked
to the thread. **Other repositories...** adds any other repository of the project to the list until you
reload. In a worktree thread of a project with several repositories it adds a worktree of that
repository to the thread instead; see [Worktree threads](multi-repo-projects.md#worktree-threads). A
worktree thread of a single repository does not offer it.

On web and desktop, open the Diff pane source picker and choose **Commits** to review one local
commit at a time. The list shows the newest 100 commits in the branch comparison. A merge commit
shows its changes against its first parent.

A commit link from a supported code host opens in the Diff pane when the thread's repository has
that commit locally, on any branch. Otherwise a pull request commit link opens the pull request. Other
commit links follow your **Open links in** setting; on web, when that opens a new tab, syy3code first
shows an **Open link** button. Command/Ctrl+Click always opens the link in your browser. Commit links follow the **Open pull requests in syy3code**
setting in **Settings → Diffs & pull requests**.

## Connect an account

Install Git and configure authentication on the machine running your syy3code server. For a remote
environment, do this on the remote machine. After signing in, open **Settings → Source control & issues**
and choose **Rescan**.

### GitHub

syy3code talks to GitHub's API directly and only needs a token. Any of these works, in this
order of precedence:

1. A token saved in **Settings → Source control & issues → GitHub**. It is kept in the server's secret
   store, and works without the GitHub CLI.
2. `GH_TOKEN` (`GH_ENTERPRISE_TOKEN` with `GH_HOST` for GitHub Enterprise Server) in the
   server's environment.
3. [GitHub CLI](https://cli.github.com/) 2.81.0 or newer, signed in with `gh auth login`.

If `gh` is signed in to several accounts or hosts, expand **GitHub** in the same place to pick
the account each host uses or turn a host off. A saved token or `GH_TOKEN` takes precedence
over that choice; a host turned off stays off either way.

#### Use another GitHub account for some repositories

When `gh` is signed in to more than one account on a host, you can choose the one used for an owner
or a single repository, such as a work account for your company's repositories. In
**Settings → Source control & issues → GitHub**, choose **Add override** and pick an owner or a
repository of your projects, then its login. A project's own settings have the same choice for its
repository. A repository's own override comes before its owner's; everything else uses the default
account.

An override covers the pull requests and issues syy3code reads and changes for you, including when an
agent uses syy3code's own pull request and issue tools. It does not change which account is used by
`git` and `gh` commands that agents or terminals run, or by cloning, pushing, and pulling. Set those
up with Git and `gh` on the server as before.

The chosen login is the only one used for those repositories, even when a token is saved or
`GH_TOKEN` is set. If it is signed out, their pull requests and issues show an error until you sign
in with `gh auth login` again or change the override; syy3code does not switch to another account.
This needs GitHub CLI 2.40.0 or newer. Forks are separate repositories: a pull request's fork is
read as the account chosen for the fork, or the default account.

Older servers do not offer overrides. Update the server to use them.

For GitHub Enterprise, sign in with `gh auth login --hostname YOUR_HOST`. syy3code treats a
custom server name as GitHub once it has a credential for that host.

### Forgejo and Gitea

Install [Forgejo CLI (`fj`)](https://codeberg.org/forgejo-contrib/forgejo-cli) or
[Gitea CLI (`gt`)](https://gitea.com/gitea/cli) on your syy3code server.
Sign in with `fj --host https://your-server auth add-token` or `gt auth login`.
Repeat for each server you use, including Codeberg.

syy3code prefers a matching `fj` login and falls back to `gt` when `fj` is unavailable
or has no login for that server. Once an account is selected, failed actions stay on that
account. Settings shows the detected CLI. Forgejo and Gitea share one integration entry.
Servers hosted under a URL subpath, such as `https://example.com/forgejo`, use `gt` because
fj does not preserve the subpath when checking its account.

When cloning or publishing, use a full repository URL to select a specific server.
You can use `owner/repo` when only one fj or `gt` server is configured. With multiple `fj` servers,
use the full URL. If you have multiple `gt` accounts on one server, select the active one with
`gt auth switch`. Git push and clone also need Git credentials or an SSH key
for that server.

With several `gt` servers and no `fj` login, `owner/repo` and newly published repositories go to
`gt`'s default server.
Choose it with `gt config set default_host https://your-server`. Graphite's CLI is also named `gt`;
syy3code does not use it for Forgejo or Gitea.

If an SSH remote uses a different host name than the server's web address, run
`gt config set ssh_host <ssh-host> --host https://your-server`.

### GitLab

Install [GitLab CLI](https://gitlab.com/gitlab-org/cli), then sign in:

```bash
glab auth login
```

Images and videos uploaded to a private project's merge requests load through this login on GitLab
17.4 and later. Older versions show them as unavailable.

### Bitbucket Cloud

Open **Settings → Source control & issues**, expand **Bitbucket**, and enter one of:

- **Access token**: a token created in the settings of one repository, project, or workspace. It can
  only reach what it was created for. Give it read and write access to repositories and pull
  requests. For agents to read the logs of a failed pipeline, also give it read access to Pipelines;
  to run the pipeline again, write access too. To publish new repositories, use a workspace access
  token with the `repository:admin` scope.
- **Atlassian account email** and **API token**: an Atlassian API token for your account. It can
  reach every repository you can. **Create an API token** under the field opens Atlassian's token
  page with the scopes syy3code uses and a 30-day expiry already selected. The scopes are
  `read:user`, `read:workspace`, `read:repository`, `write:repository`, `admin:repository` (only
  needed to publish new repositories), `read:pullrequest`, `write:pullrequest`, `read:pipeline`
  (lets agents read the logs of a failed pipeline), and `write:pipeline` (lets them run it again),
  each ending in `:bitbucket`. A token created without the pipeline scopes keeps working for
  everything else. Use the same scopes for a token you set in the server's environment.

A field saves when you leave it, and applies right away. The access token wins when both are saved.
Credentials are saved on the environment's server, so select a remote environment to configure
it. Saved tokens can't be viewed again; enter a new one to replace it, or choose **Remove** to clear
everything saved for Bitbucket.

If no credentials are saved, syy3code falls back to these variables in the server's environment.
Restart the server after changing them:

```bash
export T3CODE_BITBUCKET_ACCESS_TOKEN="your-access-token"
# or
export T3CODE_BITBUCKET_EMAIL="you@example.com"
export T3CODE_BITBUCKET_API_TOKEN="your-token"
```

For a background service, put these `KEY=VALUE` entries in
[`service.env`](./background-service.md#configure-the-service-environment)
under syy3code home, then run `syy3code service restart`. Service installation and updates
preserve that file.

### Bitbucket Data Center

In **Settings → Source control & issues → Bitbucket Data Center**, select the environment that can
reach your server. Enter the address you use to open Bitbucket, including its port and context path,
such as `https://git.example.com:8443/bitbucket`. An address without a scheme uses HTTPS. For a
private certificate authority, set `NODE_EXTRA_CA_CERTS` on the syy3code server and restart it.
Only use an explicit `http://` address on a network you trust, since it sends the token in cleartext.

In Bitbucket, create a personal token under **Manage account → HTTP access tokens**. Give it
repository read access to view pull requests and repository write access for the actions your
account can take. Then enter it in **HTTP access token** and select **Rescan**. Each environment
connects to one Data Center server. Changing the server address clears the saved token, so enter a
token for the new address. Select **Remove** to clear the connection.

Use `PROJECT/repository` for a project repository or `~user/repository` for a personal one.
Git clone and push use the environment's Git credentials. Private attachments open in Bitbucket
using your browser session. After a pull request changes, refresh it and review the current version
before merging or declining it. Use an updated web or desktop client for version-checked actions.

### Azure DevOps

Install [Azure CLI](https://learn.microsoft.com/en-us/cli/azure/), add the DevOps extension, and sign in:

```bash
az extension add --name azure-devops
az login
```

### GitCafe

Install the GitCafe CLI and sign in:

```bash
bun install -g @gitcafe/cli
cafe auth login --host https://git.cafe/api
```

Alternatively, open **Settings → Source control & issues**, expand **GitCafe**, and enter a token. It is
kept in the server's secret store, applies right away, and is used before `CAFE_TOKEN` and the
`cafe` login. Or set `CAFE_TOKEN` in the server's environment and restart it. Both tokens are only
sent to `git.cafe`; `CAFE_TOKEN` follows `CAFE_HOST` if you set it. Repositories on
`staging.git.cafe` need their own login with `--host https://staging.git.cafe/api`.

Line comments are not available for GitCafe pull requests yet. GitCafe issues are read-only: you can
browse, filter, and link them to a thread, but comment on or change them on GitCafe.
Merging a stack lands it through GitCafe, and updating a branch restacks the layers above it.

### TanStack Source

Install the TanStack Source CLI and sign in:

```sh
curl -fsSL https://source.tanstack.com/install | sh
src auth login --web
```

Alternatively, open **Settings → Source control & issues**, expand **TanStack Source**, and enter a token
from `https://source.tanstack.com/settings/tokens`. A saved token is used before `SRC_TOKEN`, which is
used before the `src` login. With several `src` logins, pick the account there too.

Pull requests show the runs of TanStack Source CI with their logs, and update live while open. An
agent can open a private pull request on a public repository when you ask for one: its branch goes
to the repository's private companion and never to the repository itself. Issues
can be listed, filed, edited, commented on and closed. Reactions and picking reviewers or assignees
from a list are not available yet.

### Cursor Origin

Install the [Origin CLI](https://cursor.com/docs/origin/cli) and sign in. Signing in also sets up Git
credentials for `origin.cursor.com`:

```bash
curl -fsSL https://downloads.cursor.com/origin/install.sh | sh
origin auth login
```

If cloning or pushing asks for a username, run `origin auth setup-git` to point Git at the CLI's
credentials again. Origin repositories use HTTPS and are published privately. Repositories mirrored
from GitHub keep their pull requests on GitHub; open those from the GitHub remote.

## Start, clone, or publish a project

To start from nothing, choose **New project** in the command palette (`Cmd/Ctrl+K`), or
**New project** under **Add Project** on any client, and type a name. syy3code makes a Git
repository in `~/.syy3code/projects` (the `projects` folder of your T3 data directory) with a README,
an icon, and a first commit, then opens a new thread in it. Until the project has a thread, new
threads work in its folder, even when your default is a new worktree. The folder is named after the project,
like `pinball-stats` for "Pinball Stats". Turn on **Create private repository on GitHub** to also
publish it. If Git has no name or email on that machine, the project is created without the
first commit.

Use **Add Project** in the command palette (`Cmd/Ctrl+K`) to clone a repository. Choose a hosting
provider or paste a Git URL, then choose where to save it. Only GitHub is listed at first. To list
another provider here and in **Publish Repository**, turn on its switch under
**Settings → Source control & issues**. A branch or file page copied from GitHub,
GitLab, GitCafe, Codeberg or Bitbucket also works: syy3code clones that repository's default branch.
On other hosts, paste the repository's clone URL. The project opens right away while the
clone runs in the background: you can write your first prompt, and sending waits until the files
are in place. A toast tracks progress and lets you cancel; if the clone fails, retry it from the
toast or from the banner above the composer. When the host refuses the machine's SSH key, syy3code
clones over HTTPS with Git's credentials for that host instead, and the project's remote uses the
HTTPS URL. When GitHub refuses the sign-in for an HTTPS URL, syy3code tries SSH instead, and the
project's remote uses the SSH URL.

To lay clones out like [ghq](https://github.com/x-motemen/ghq), turn on **Clone into host folders**
under **Settings → Threads** (or **Source control** on mobile). Clones then default to
`<host>/<owner>/<repo>` under **Add project starts in**, so set that to `~/ghq` to share ghq's
folders. You can still change the destination before cloning.

For a local Git repository without a remote, **Publish Repository** creates a hosted repository,
adds it as `origin`, and pushes your commits. If there are no commits yet, it creates the remote;
make your first commit before pushing.

## Create a pull request

Use a thread's Git actions to commit, push, and create a pull request. syy3code can generate commit
messages, review titles, and descriptions from your changes. Descriptions also draw on the work in
the thread, including the checks it ran.

To hide the Git actions row on web and desktop, right-click the thread details card or open
**Settings → Appearance → Thread details**, and turn off **Git actions**.

Select **Cancel** during **Push** or **Commit & push** to stop it. Completed commits stay, and a push
the remote already accepted is not undone, so the push may already have finished. You can push again
afterwards.

An existing fork PR can appear beside the branch even if you pushed without setting an upstream.
If its badge is missing because several remotes hold that branch, set the branch's upstream to
the intended remote with `git branch --set-upstream-to=<remote>/<branch>`.

Choose how commit messages and pull request titles and descriptions are written in
**Settings → Source control & issues → Commits & pull requests**. **Repository conventions** uses the
project's instructions and recent commit subjects. **Custom instructions** applies your own
instructions to commits and pull requests.

## Review and merge

Open **Pull requests** to review changes and comments, request reviewers, check out a branch,
or merge. You can edit review titles and descriptions and your own comments where the host allows it.
Where you can edit a description, you can also tick its checkboxes from the Summary tab
(the Overview tab on mobile).
GitLab calls these merge requests.

A merge or review applies to the commits you opened the pull request on. When someone pushes
meanwhile, the web and desktop apps offer **Load new commits**; until you do, a merge or review is refused and your
review draft is kept. Merging from a thread's pull request row, or from the list, lands the head that
row had when you confirmed.

Save a filter setup with **Views → Save current view** on the Pull Requests page. For example, choose
**Reviewing** (**Your review** on mobile) and save it as "PRs Requesting My Review". Choose a saved view to restore its search,
filters, sort order, and server/project scope. After changing filters, use **Update saved view** to
keep the changes, or save another view. You can also rename or delete views from the same menu.
Saved views stay in the browser or app where you created them and do not sync across devices.

A link to part of a pull request opens that part: a comment or review is marked in the activity, a
changed-line link opens the file at those lines, a checks link opens the checks, and a commit link
opens that commit's changes. On web and desktop, hovering a comment or commit link previews it.

On mobile, **Pull requests** lists reviews across your connected environments. Open a review
to read its description, activity, commits, and changed files. Line comments stay as drafts
until you submit the review. **Work on PR** opens a chat with the review attached; sending
the first message prepares a worktree from the review's branch.

Previously loaded lists, review details, guides, and diff pages remain readable on mobile
without a connection, including after restarting the app. Saved content refreshes when the
environment reconnects; submitting changes requires a connection.

Enable **Remove agent credits when merging** in Settings → Source control & issues to remove recognized
agent co-author and generated-by lines from GitHub merge and squash commit messages. Human
co-authors stay credited. The setting is off by default and projects can override it. It also
applies to auto-merge, but not merge queues or native stack merges. Original commits keep their
messages, so merge and rebase can still retain agent credits in those commits.

On web and desktop, hold **Shift** in the GitHub pull request list for quick actions.
To close several, press **Close**, drag across the rows in the same group, and release.
Press **Escape** before releasing to cancel. Failed closes stay in the list so you can retry them.

GitHub, GitLab, Forgejo, Gitea, and Azure DevOps support auto-merge while checks are outstanding.
GitHub also supports approving waiting fork workflows and opening a revert pull request for a merged
change.
In a GitLab project with merge trains, merging or turning on auto-merge puts the merge request on
the train instead of merging it at once. Merging is refused while the merge request is not ready for
the train; turn on auto-merge to have it join when it is. Turn off auto-merge to take it off again.
Joining a train needs GitLab 15.6 or later. If agent credits would have to be removed from the
commit message, the merge is refused, because a merge train cannot change it.

Pull request sharing is off by default. In Settings → Environments → Pull request sharing (Pull
request routing under Environments on mobile), choose **Read PRs** or **Read and act** for each
environment you trust to share its source control access.
Enable both the original environment and the environment answering its requests on this client.
**Read and act** can use broader permissions than the original environment's credential;
only enable it for environments you control and trust. Changing a saved endpoint or removing an
environment clears its permission.

Review details, linked PR status, and permitted review actions can then use another connected
environment signed in to the same account on the same host. Each needs a project on that host.
A connected local environment is preferred for actions and can answer slow or failed reads.
Browsers and mobile clients need a paired environment to use its GitHub credentials.
Credentials stay on their machines. Previously verified credentials remain usable for routing
for ten minutes during a GitHub outage; new credentials must be verified first. An action with
an uncertain result is never automatically retried elsewhere. Listings, diffs, and checkout or
PR creation from Git actions continue to use the project's environment.

For Azure DevOps, use the host website to change comments. Bitbucket Cloud does not support reopening a
declined pull request.

### Review guides

Review guides are in beta. Turn on **Review guides** in Settings → Source control & issues to add the
**Guide** tab to pull requests on that server. On mobile, move between stops with **Next**
and the back button; a stale guide offers a rewrite and hides excerpts that no longer match
the current change.

The **Guide** tab gives you a tour of a pull request without reading it line by line: stops
through the change in reading order. Each stop points at the lines worth reading, and a stop marked
**Look closely** has a call only a maintainer can make. Mechanical changes such as renames and
snapshots are grouped at the end, and every changed file appears somewhere on the tour.
Conversations already resolved in review are left out. For a pull request in a stack, the guide
covers that layer only, and may point out what a lower layer introduced or what a higher one uses.

Choose **Write guide** to have the review guide model from Settings → Source control & issues read the
change in a temporary checkout; without one set, the source control writer model is used. Nothing
in the checkout is changed, and a large pull request takes a few minutes; you can go elsewhere in
the app. On web, you are told when the guide is ready; on mobile, return to the guide to check
its progress. Claude and Codex can write guides. Claude writes them with your user settings, but
tool approvals in those settings do not apply: it reads files and runs `git diff`, `git log` and
`git show`, nothing else. The guide is
kept for everyone using this server. To write it again, for example after a push or after changing
the model or instructions, choose **Rewrite guide** from the pull request's **⋯** menu.

On web, while reading a stop, select lines in an excerpt to add a comment to your review or ask an agent
about them; comments wait with the ones from the **Code** tab until you send the review. Choose a
suggested question, or **Ask about this stop**, to open a thread that already knows which stop you
are on. **Finish review** on the last stop opens the review with everything you collected.

Agents can write guides too: ask one to prepare guides for a set of pull requests, and it starts
them for you. Each is read through the project whose checkout has that repository.

To shape guides to your taste, write **Review guide instructions** in Settings → Source control & issues,
such as what to show first or what to skip; projects can override them. They change emphasis and
ordering, not the guide's layout or which files it covers.

### Mark files as viewed

Tick a file off in the **Code** tab once you have read it and it collapses; the toolbar keeps a
running count. A tick belongs to the pull request rather than to a commit, so scoping the tab to a
single commit keeps them. A file pushed to after you cleared it comes back marked **Changed**.

On GitHub these are GitHub's own viewed marks, so a review carries between syy3code and github.com
in either direction. Forgejo, GitLab, Bitbucket, Azure DevOps, and Cursor Origin expose no record
syy3code can read, so the server you are connected to keeps them instead: they follow you across the
apps connected to that server, but the host's own site will not show them, and the count reads **viewed in syy3code**.

On mobile, open a changed file and mark it viewed from its header. Viewed files collapse,
and their marks follow the same rules as on web and desktop.

## Troubleshooting

- **Not authenticated:** run the provider's login command on the server, then rescan. For Bitbucket,
  check the credentials saved in Settings → Source control & issues, or confirm the running server received
  the environment variables.
- **GitHub sign-in cannot be verified:** update GitHub CLI to at least 2.81.0, or save a token in Settings → Source control & issues.
- **Push fails despite a connected account:** check the Git remote's credentials. SSH and HTTPS
  remotes can require separate setup from the hosting provider's API access.
- **A background fetch cannot authenticate, but `git fetch` works:** these fetches never prompt, so
  syy3code clears `GIT_ASKPASS` for them. If a helper that never opens a dialog or waits for input
  supplies your credentials, set `T3CODE_GIT_PRESERVE_ASKPASS=1` in the server's environment (for the
  background service, in [`service.env`](./background-service.md#configure-the-service-environment)).
- **A review cannot load:** open it on the host website while resolving connectivity, permissions,
  or rate limits.

## Linked pull requests

A thread can hold several pull requests, including reviews from another repository on the same host.
Use **Link pull request** in the command palette or **Linked items** panel, or right-click a
pull request link in the conversation. Creating a pull request from Git actions links it automatically,
and so does an agent creating one with `gh pr create` or `glab mr create`. Agents can link other
pull requests with the `link_pull_request` tool. For a custom review URL, give the agent the full URL,
repository path, and numeric review ID. Without a supported hosting integration, the link is saved
but its status cannot be tracked.

Agents can also read, open, update, reply on, and merge pull requests in the thread's repository
through syy3code's own tools, which use the same sign-in as the Pull requests page. An agent merges
only the commit it last read: if someone pushed since, the merge is refused. On github.com an
agent can also land a GitHub stack in one merge, like **Merge stack** below. When it does that for
pull requests built on each other's branches that are not in a GitHub stack yet, syy3code first joins
them into one, using only pull requests linked to the agent's thread.

Use **Link pull request to thread** in the command palette to keep a pull request with the thread. From a review
on the Pull requests page, **Link to thread** lets you search for an active thread. The review header
also lists the threads that link to it, including archived threads, so you can return to their context.

Thread badges show a stack's layer count or the current review number with a count of additional
links. Clicking a badge with more than one review opens the **Linked items** panel. On mobile, the Git overview lists linked reviews and their stacks; tap a review to open it.
Linking and unlinking are available in the web and desktop clients.

The **Linked items** panel lists every review and groups stacks. Unlink a review from its
row menu. An unlinked stack layer stays out of later syncs. Open linked reviews refresh on the server;
closed reviews refresh periodically so reopening one on the host is detected. Merged reviews refresh
when requested. Settling a thread refreshes its open and closed reviews once; after that they stop refreshing until you unsettle it. With **Auto-settle merged threads** enabled, a thread can settle after every linked
review is terminal. An open or unsynced link keeps it active.

A paperclip marks an open review that is linked only for reference, because the agent linked it
without creating it here: merging it does not settle the thread. Point at a review's number, or at
its row in the thread details card, to read whether merging it can settle the thread. Nothing is
marked while **Auto-settle merged threads** is off.

Ask the agent to watch, monitor, or babysit a pull request and it calls `watch_pull_request`. While
the thread is active, the server checks the pull request every two minutes and wakes the agent when a
check fails or waits for a maintainer's approval, the required checks pass, the other checks finish after a failure, someone else comments or reviews, or the branch has a
conflict. On github.com it also wakes the agent, with GitHub's reason, when the merge queue drops
the pull request without merging it. Threads in a project that watch the same pull request share one check. On hosts such as Forgejo that
offer separate check results but no live updates, running checks are also read every 30 seconds. When nothing has changed for two hours, those reads
become less frequent, so the agent can learn of a result up to 10 minutes late. On GitHub, a check
first asks whether anything changed and reads the pull request only when it did, which keeps
watching inside GitHub's rate limit. Comments from your own account do not wake it. When the pull
request merges or closes, watching ends, and the agent is woken once unless it merged the
pull request itself, or closed it with the host's CLI. A reopened pull request needs a new watch. Watching also ends after 10 wakes in a row that bring only comments, after 8
failed reads in a row, or when you press Stop on the thread. A rate limit only pauses watching.
Settling or archiving a thread also ends all its watches. Unsettle the thread before starting a new
watch. Watching a pull request again does not repeat check or conflict news its last
watch already reported; unlinking the pull request clears that. Subagents cannot watch pull requests; the thread that delegated to them does. To start or stop
it yourself, use the row menu in the **Linked items** panel. In the thread details card, a
watched pull request shows an eye; click it to stop watching.

A watched thread counts as working while the pull request still has checks running, so it stays in
the **Working** section, including after the agent pushes a fix. Once every check has finished,
including review bots that report as checks, the thread returns to your inbox: what happens next is
up to a person. That includes a workflow waiting for a maintainer to approve it, which runs only
once someone does. If you ask the agent to act on the pull request itself, such as merging it once
a teammate approves, the thread stays in **Working** until the pull request merges or closes.
Checks that never finish, or a host that cannot be read, stop keeping the thread in **Working** once
nothing about the pull request has moved for six hours. The
watch stays on and still wakes the agent on new comments, failed checks or conflicts, and a watched
thread never auto-settles.

Cross-repository links use a project on the same host. Azure DevOps reviews require a project checked
out from the matching organization and repository.

## Issues

The Issues page lists the issues of every project whose remote is on GitHub, GitLab, Azure
DevOps, Forgejo or GitCafe, grouped per tracker account. Open it from the sidebar's utility row or with
**Open issues** in the command palette. Filter by open or closed, by your involvement
(assigned, opened by you, mentioning you), and by tracker. Under **Projects**, uncheck the
projects you do not want to see; the list remembers them, and a project you add later shows.
The search box asks the tracker itself where it can search. Press **Load more** at the end of a group to read further back.
The **Views** menu saves and restores a search, filter, and sort setup, as it does for pull
requests.

To list Linear issues beside a project's, connect Linear with an API key under
Settings → Source control & issues, then pick one or more teams for that project there. Pick
another team at any time to add it; uncheck every team to unbind the project. Each team's
issues appear in the Linear group of the issue list, sorted with the rest by last update, and
each can be loaded further on its own. Agents file new issues in the first team picked unless you name another bound team. To
connect another Linear workspace or user, add another account in the same place; each project
reads its teams through the account you picked them under.

To list Jira Cloud issues, open **Settings → Source control & issues → Issue trackers** on the
environment that hosts your project. Enter your Jira site (for example, `yourteam.atlassian.net`)
and the email of your Atlassian account. Create an API token without scopes in your
[Atlassian account](https://support.atlassian.com/atlassian-account/docs/manage-api-tokens-for-your-atlassian-account/)
and save it in the token field. Choose the Jira projects you want to list. Use **Add account** to
connect another Jira site, or disconnect an account to remove its bindings.

Comments on Jira Service Management issues start as **Internal note**. Choose **Reply to customer**
to send the current comment to the customer. Open Jira to view attachments or edit descriptions
that contain formatting the Markdown editor cannot preserve.

Select an issue to open it beside the list: description, comments, state changes, linked pull
requests, labels, assignees, and reactions. Linked pull requests open in the same panel. You can
comment, edit the title and description, change labels and assignees, react, and move it to
another state when the tracker and your account allow it. Where a GitHub repository has issue
statuses (Backlog, Todo, In progress, and so on), those are the states you move between, as a
Linear team’s or Jira project’s workflow states are; elsewhere you close or reopen, with a close reason where the
tracker records one. An issue read through a project that does not own its repository is shown read-only.

An issue can be kept with a thread the way a pull request can: open it beside the thread (issue
links in the conversation open there) and use **Link to this thread** in its header; **Unlink**
undoes it. Click the issue badge in the thread sidebar to see its issues and pull requests in
**Linked items**. Select an issue there to open it beside the thread. Agents link the issues they
work on with the `link_issue` tool.

Writing to a tracker over a remote connection requires the `source-control:write` scope.

## Translate pull requests and issues

Read pull requests and issues in your own language, whichever host or issue tracker they come from.
Turn on **Settings → Source control & issues → Translate automatically** to translate titles,
descriptions, comments, and review comments as you scroll to them. It is off by default. Text already
in your language stays as it is; this is decided on your device, without a model.

A translated text says **Translated** below it. **Show original** and **Show translation** switch
between the two. While a translation is being written, or when it fails, you see the original.
With automatic translation off, or for a text it left alone, choose **Translate** on that text.

Code, commands, links, images, mentions, references such as `#123`, checklists, and tables stay as
they are. Parts the model
missed are asked for once more. If some still could not be translated, the text says **Partly translated**.

A translation is only for reading. Editing, adding a comment to a chat, and what agents read all use
the original. Checkboxes can be ticked while the original is shown.

When you send a comment, reply, or review while a translation is shown, syy3code asks whether to
translate what you wrote into the language of the conversation, send it as written, or cancel. You can
pick another language, and you check and edit the translation before it is sent. A review's summary and
line comments are translated together or not at all. Your own text stays in the draft until it is
sent. You are not asked when you already wrote in that language. Comments that agents post are sent
as the agent wrote them.

**Your text goes to a model provider.** Translating sends the text to the provider of the translation
model, also for private repositories, and uses your plan or credits there. Choose the model and its
effort under **Translation model**; when that is off, the text generation model is used. A small model
is enough, and settings suggests ones you can use.

Each text is translated once for a language, model, and effort, then kept on the environment for up to 90 days,
so opening the page again costs nothing. To limit use, very long texts, and pages with a lot of text,
stop translating by themselves and wait for you to choose **Translate**. After a failure, such as a
used-up plan, syy3code waits 10 minutes before trying again by itself.

Older servers do not translate. Update the server to use it.

## GitHub stacks

The Pull requests page shows each PR's position in its GitHub stack. Open the stack badge in a
review to navigate its layers. **Merge stack** submits the selected pull request and every unmerged
layer below it to GitHub together, respecting branch rules and merge queues. The confirmation shows
the scope and merge strategy. GitHub rebases the remaining stack after merging.

**Rebase stack** updates remote branches from bottom to top without changing your local checkout.
It can rewrite history and restart checks. If a layer fails, earlier updates remain; resolve that
layer before retrying. GitHub may require manual conflict resolution after a lower layer is amended,
even when its changes look independent. Stack actions require an environment that supports them.
