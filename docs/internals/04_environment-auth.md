# Environment authentication

The environment issues its own sessions and enforces their capabilities. Cloud identity and relay
credentials belong to a separate trust boundary, described in [T3 Connect](./06_t3-connect.md). A relay
token is never an environment login. See [SECURITY.md](../../SECURITY.md) for the overall threat
model.

## Scoped sessions and delegation

- **Narrowing only.** Pairing delegates a set of scopes. Exchanging a bootstrap credential can
  narrow a grant, never widen it. Client labels and device metadata have no authorization role.
- **`access:write` hands out what the session holds and revokes anything.** Every route that
  returns a credential to the caller requires `access:write` and every scope that credential
  carries: a pairing link, an MCP sign-in approval, a link code from a linked environment, and a
  guest link (which reads a thread). Revoking is not capped by the caller's scopes. Admitting a
  T3 Connect device is not delegation; see [T3 Connect](./06_t3-connect.md).
- **Why the default grant includes management scopes.** `terminal:operate` and
  `orchestration:operate` already grant OS-user execution (which can invoke `t3 auth session issue`),
  so withholding access or relay management from the default grant would not be a real boundary.
  Narrower clients receive explicit scopes.
- **No recoverable secrets in read models.** Only the creation response returns a raw pairing
  credential; access listings expose metadata only.
- **DPoP binding.** Browser cookies, bearer tokens, and DPoP tokens share the scoped session model.
  DPoP binds tokens to a client proof key; an invalid proof must fail rather than fall back to
  bearer auth. Plain paired DPoP sessions, the startup pairing link's included, renew in place so
  live sockets and Sharing & access rows stay stable; T3 Connect and CLI sessions never self-renew
  so revoking/unlinking cuts them off. The desktop app holds the host's local bootstrap secret and
  replaces an expiring or revoked local session automatically.
- **WebSocket tickets and per-RPC authorization.** Bearer and DPoP clients mint short-lived tickets
  over authenticated HTTP so long-lived tokens never appear in socket URLs. DPoP RPC tickets stay
  proof-key bound at upgrade. A successful handshake grants no extra authority: every RPC declares
  and checks its required scope in [`RpcAuthorization.ts`](../../apps/server/src/auth/RpcAuthorization.ts).
- **Secret references need `providers:manage`.** A request that names a secret for the server to
  read needs `providers:manage` on top of its method's scope, whether the reference is saved in
  settings or used once, as in a secret request answered with a reference. Typed values need only
  the method's scope. Clients hide the secret provider picker from sessions without it.
- **Jira Cloud settings use the environment's secret store.** As with other issue trackers,
  changing the connection or its project bindings takes `settings:write`. The client reads
  connection status and binding metadata for issue links. The account email and token stay on the
  server after submission. Jira signs requests only to the account's configured HTTPS
  `<site>.atlassian.net` origin, with TLS verification and redirects disabled. Jira issue links
  select a matching configured account. Issue content and attachments cannot choose a request
  destination for the credential.
- **Project scripts need `orchestration:operate`.** The host runs a saved project script itself,
  on worktree creation and on settle, so saving one needs `orchestration:operate` on top of
  `settings:write`, whether it arrives in a settings patch or a project update. - **A scheduled task's gate script needs `terminal:operate` to set and Full access to run.** The
  server runs it as its OS user, outside the agent's sandbox. Setting or changing one needs
  `terminal:operate` on top of the task's `orchestration:operate`. Clients send a task back whole,
  so the save compares the script with the stored task inside its transaction; keeping the same
  script or removing it needs nothing more. A new entry point that saves tasks for a client must
  pass the same `guard` as [`ws.ts`](../../apps/server/src/ws.ts). MCP `schedule_task` cannot set
  one. The script can call files in the worktree that the agent may write, so each run reads the
  mode the agent would run in, the thread's for a bound task. Below Full access, or under a
  managed `maxRuntimeMode` below it, neither the script nor the agent runs and the run is recorded
  as failed.
- **A project's own MCP servers need `providers:manage`.** Changing a server a project defines,
  including removing it or resetting the project's settings with `null`, chooses a command to run.
  Clients send a project's settings back whole, so the server compares them with the settings the
  save replaces, under the write lock. `requiredScopesForServerSettingsPatch` sees only the patch
  and cannot tell: a new entry point that calls `updateSettings` for a client must pass the same
  `guard` as [`ws.ts`](../../apps/server/src/ws.ts).
- **MCP tools that touch MCP servers need full access in both directions.** An update chooses a
  command to run, and a read shows commands, arguments and addresses, so a thread below full access
  and work from a limited link get neither. A kept secret is bound to where it was entered for. The
  settings write enforces that for headers and OAuth clients only, so
  [`mcpServers.ts`](../../apps/server/src/mcp/toolkits/environment/mcpServers.ts) also refuses to
  carry an environment variable's secret to another command or other arguments.
- **Backward-compatible scope evolution.** Token exchange intersects requested scopes with the
  pairing grant, dropping retired/unknown names and failing before consuming a link if none remain.
  Stored grants are never expanded when scopes split. Auth responses preserve legacy `scopes`
  alongside exact `permissions` so older clients and servers stay compatible.

- **`remoteTransportPolicy` is checked once, in front of the router.**
  [`transportPolicy.ts`](../../apps/server/src/auth/transportPolicy.ts) holds every request and
  upgrade to it before a route is looked up, so a route must not check it again and a new one needs
  nothing. It runs before authentication because it judges how a peer arrived, not who it is. The
  few routes that answer on every transport are named there, each with its reason. A second HTTP
  listener would need the same layer.

## Non-standard principals

- **Guest links are not sessions.** [GuestShareService](../../apps/server/src/guest/GuestShareService.ts)
  issues HMAC tokens bound to one share in the thread projection—never `SessionStore` rows—so no
  RPC, WebSocket, or MCP route can accept one. Closing, replacing, or archiving the share revokes
  every token. Guest routes also require T3 Connect to still serve the link's hostname (never rely
  on the request `Host` header alone).
- **MCP clients (`mcp-client`) are a separate audience.** Outside agents authenticate on `/mcp` via
  PKCE OAuth ([McpOAuth](../../apps/server/src/auth/McpOAuth.ts)), with stateless client
  registration so unauthenticated callers cannot grow server state. Users grant read-only access or
  a runtime-mode ceiling rather than raw scopes. Every non-`/mcp` HTTP and WebSocket route rejects
  `mcp-client` sessions (except the read-only thread relay and client-pairing routes restricted to
  [peer links](./05_remote.md#peer-links)). Every MCP tool must statically declare its access level in
  [`McpToolAccess.ts`](../../apps/server/src/mcp/McpToolAccess.ts), and thread-only tools must still
  refuse outside callers in handlers—hiding from tool listings is only discovery. A workflow run
  picks its own modes, so only a caller at the broadest mode a thread may run in here (full access,
  or an administrator's ceiling below it) can start or change runs, change what workflows store, or
  read webhook paths. Narrower callers can still read runs.
- **`/mcp/up/<server>` accepts only a provider session's own credential.** It relays an agent to an
  HTTP MCP server T3 signed in to and adds the token on the last hop, so the agent's config, T3's
  logs and its errors must never carry the token or the server's headers
  ([McpGatewayHttp](../../apps/server/src/mcp/McpGatewayHttp.ts)). Outside MCP clients, linked
  environments and guests have no way in, and a thread started by a link below full access gets no
  route, nor does what it delegates or forks. A route is a promise from when the session was
  prepared: settings, the thread's switches and its origin are checked again before every request
  leaves, and a change to any of them ends the streams it no longer allows. A sign-out is not such a
  change, so whatever calls `McpClientOAuth.signOut` must also call `McpGateway.serverChanged`.
- **`/mcp/up/~<id>` runs a command, so only the session it was made for may call it.** The route
  ends with that session, its credential, or a change to the server's definition, and ending it must
  end the process and what that started
  ([ClaudeStdio](../../apps/server/src/orchestration-v2/Adapters/ClaudeStdio.ts)). The command gets
  what Claude would have given it. Where that depends on rules only Claude knows, such as its MCP
  allow lists or whether a project's `env` is trusted, Claude starts the server itself. The saved
  tool list must never hold one of the server's secrets.
- **T3's MCP sign-ins belong to the environment, not to who started them.** Starting, finishing and
  ending one takes `providers:manage`, and a thread the gateway doesn't serve can neither start one
  nor be shown one. A sign-in is stored under who
  defines the server, its name, address and client, which nothing can list later, so
  [`McpSignInCleanup`](../../apps/server/src/mcp/McpSignInCleanup.ts) forgets it by comparing
  settings as they change. A new way to remove or move a server must go through settings, and
  a client only saves the change: signing out first would lose the sign-in when the save fails.
- **An agent keeps signing in the servers it always did.** A thread's Sign in card goes to T3 only
  for a server T3 already relays or signed in to, one with an OAuth client in settings (agents never
  get it), or one whose agent has no sign-in. The owner is fixed when the sign-in starts
  ([McpSignIn](../../apps/server/src/mcpApps/McpSignIn.ts)).
- **A project's worktree layout commands run only as a person approved them.** The commands come
  from the project folder's `t3.json` and run as the server's OS user, so each runs only after a
  client session holding `terminal:operate` approved its exact text for that project.
  [`TaskFolders`](../../apps/server/src/workspace/TaskFolders.ts) is the only place they run and
  checks the approval, managed policy, and who asked at every run. Recording an approval is a
  client RPC only: `t3code/no-layout-command-approval-writes` keeps the write side out of every
  other module, MCP tools included. For an agent's own worktree request, a thread below Full access
  gets neither these commands nor the project's setup script, approved or not. The asking thread's
  modes are read when each is about to run, a thread recorded above the administrator's
  `maxRuntimeMode` is not in Full access, and neither is an asking thread that can no longer be
  read. A command that waited for another one's turn is checked again, who asked, file and
  approval, before it starts; one refused then ran nothing, so the project's `remove` does not run
  for it either.
- **A repository's push hooks run for an agent below Full access only as a person approved
  them.** `pull_request_create` pushes as the server's OS user, and Git would run the checkout's
  `pre-push` and `reference-transaction` hooks, which the agent may have written. By the rule
  above for who is in Full access, a thread below it gets every Git command of that call with
  hooks off (`GitVcsDriver.RepositoryHooks`), except the push itself once a person approved the
  hooks by a digest of their contents. Hooks are the files in the hooks directory and the ones
  Git's configuration defines (`hook.<name>.command` with `hook.<name>.event`, which Git 2.54 and
  later run, read from every configuration file Git reads and whatever those include). Off means
  `-c core.hooksPath=/dev/null` on the command line, which every supported Git honors, and
  `hook.<name>.enabled=false` for each configured hook. Those names are read again before every
  command but the few in [`hooklessGitCommands`](../../apps/server/src/vcs/hooklessGitCommands.ts),
  forms that start no other program. Reading only is not enough to be there: `show-ref` can start
  hooks, by fetching a commit a partial clone lacks. The driver reads the hooks again as its
  last step before starting that push. If they are not the approved ones, nothing is pushed and
  the person is asked about the hooks as they are now; if none is left to run, the push goes ahead
  with hooks off and no request. A hook file or a setting that cannot be read (anything but a
  missing file) fails the push: unknown never counts as no hook.
  The approved push gets a hooks directory of its own for as long as it runs, made under
  `push-hooks` in the server's state directory (outside every checkout, and not the system temp
  directory), holding one launcher per approved hook that starts the hook by its own path (so
  husky's `$0`-relative lookups still work); a file that appears among the repository's hooks
  during the push is not run, and every configured hook but the approved ones is disabled. Git
  skips a hook file it may not execute and pushes without it, so before Git starts the driver
  writes one more script there the same way and runs it. Unless that script ran and exited 0
  (the directory is on a `noexec` mount, the run was refused, or it did not end in time), nothing
  is pushed and the tool says the hooks could not be started. That is checked for the launchers
  only: a hook the launcher cannot start in turn fails the push in Git, as any failing hook does.
  Windows has no such permission and is not checked. The digest covers what it names and no more: each configured
  hook's name, command and the points of the push that start it, each hook file Git starts and, where that file is the shim husky 9
  and Vite+ install (`. "$(dirname "$0")/h"`), the runner `h` beside it and the script of the
  hook's name one directory up, such as `.husky/pre-push`. A named file edited after that last
  read and before Git starts it runs as edited, as does a configured hook added in that time.
  Only hooks are limited: other programs Git's configuration can name for a push, such as
  `core.sshCommand`, a credential helper or a remote helper, run as configured.
  The tool asks by MCP elicitation
  ([`McpClientInput`](../../apps/server/src/mcp/McpClientInput.ts)): a sessionless client is
  answered with the request and calls the tool again with the reply, so a handler that asks must
  be safe to run from the start twice. It reads that reply before any push
  (`McpClientInput.answered`): a decline pushes nothing, whatever the hooks are by then. A call
  asks at most three times; the request's state carries the count, so it holds across a
  sessionless client's calls. A client that cannot be asked gets the push with hooks off.
  The Claude and Codex adapters never answer a request syy3code's own tool made, whatever the
  turn's runtime mode and whatever was allowed for the session: it always reaches the person.
  In those threads the approval is the person's answer in the app, not the client's reply. The
  request is kept with the thread's MCP session under an id of its own and the state it was
  asked for; the adapter, which receives the person's pending-request response, leaves the
  answer with the thread's requests that ask that message; and the tool pushes only when the
  request the reply names (by the id in its state) holds an approval for that state. That reads
  the request once and ends it. A reply of "accept" for a request the person did not approve,
  or one that is gone because the server restarted or the thread's session was replaced, pushes
  nothing: the tool fails saying syy3code has no approval from the person, and the next call
  asks again. A decline or cancel in the reply pushes nothing whatever the app recorded.
  For a client syy3code shows no request for (an outside MCP client that declared elicitation,
  or a provider whose adapter does not pass on the person's answer), the client's reply is all
  there is and is taken as the person's answer.
  What those files go on to run, such as a package script or a file they source, is not part of
  the digest, so an approval is for the named files and not for everything the push executes.
- **Peer-link client pairing.** Only a full-access peer link may mint a one-time client pairing on
  the linked environment (since full-access agents can already run `t3 auth pairing create`). The
  linked side enforces this itself, and the operation stays a human-triggered RPC/HTTP route rather
  than an MCP tool. The same route mints a code that links another environment at a chosen access
  level, and the linking side's RPC requires the caller to hold that level's scopes.

### Desktop frontend selection

The [native picker](../../apps/desktop/src/window/DesktopFrontendPicker.ts) authorizes code and future edits to run with the desktop bridge and the existing app origin. Keep this decision outside renderer IPC, synced settings, deep links and agent tools. The desktop preference pins a canonical build folder or a development server origin and worktree public key. A URL alone cannot establish which checkout now owns a port, on loopback too, so every new key needs the fingerprint confirmation.

The [Vite plugin](../../apps/web/vite/desktopFrontend.ts) keeps its signing key outside the served tree. The [desktop proxy](../../apps/desktop/src/electron/FrontendServer.ts) verifies fresh proofs for the connection and assets before serving them on the desktop origin. Vite hot reload notifications use the normal WebSocket, so use a trusted network. After a disconnect, the desktop keeps the override and reconnects only to the same pinned key. Once it installs the new instance, new requests reject the old one; per-request challenges already stop replayed proofs. The renderer can check whether an override is active and restore the bundled frontend. Only the native picker can select a new source.

### Reusable dev credential

Web development servers can accept a fixed `T3CODE_DEV_AUTH_TOKEN` across worktrees and ports on one
hostname (see the [development runbook](../operations/00_development.md#reusable-dev-credential)). It
grants administrative access and is ignored by desktop and non-development servers.

Each environment hashes the value into its own database record and keeps independent SQLite state,
signing keys, and revocation state. Normal credentials always take precedence: a rejected normal
credential never falls back to the reusable dev credential.

## The environment is the filesystem boundary

Projects are organizational boundaries, not filesystem sandboxes. `filesystem:read` permits reading
any file the server's OS user can read (for example, artifacts an agent writes in a temp directory,
or a folder a worktree links in from outside it). Writes stay inside the workspace root, symlinks
included; see [`WorkspaceFileSystem.ts`](../../apps/server/src/workspace/WorkspaceFileSystem.ts).

Signed asset URLs are bearer credentials for a single canonical file, rechecked by device/inode
identity on serve ([`AssetAccess.ts`](../../apps/server/src/assets/AssetAccess.ts)). They never
grant access to sibling files, with one exception: the URL of an HTML page opened from a workspace
also serves the files that page loads (styles, scripts, images, media, fonts and other pages) from
the page's own folder and the folders below it. It serves no hidden file, and no file that a link
in that folder points to outside it. Because `filesystem:read` is checked only at mint time, an
issued URL remains valid until it expires even if the session or grant is revoked.

A plugin's frame gets the same kind of credential, limited to that plugin's own files and sidecar
([`m3PluginRoute.ts`](../../apps/server/src/m3PluginRoute.ts)). A frame's navigation cannot send the
client's authorization, and a plugin must never hold it: plugin code comes from any repository the
user installs. The frame therefore has an opaque origin, set by both the `sandbox` attribute and the
response, because in a browser its page would otherwise share the server's origin and cookies.
Unlike an asset URL, it stops working when the session that listed the plugin ends.
