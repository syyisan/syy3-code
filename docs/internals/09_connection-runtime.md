# Connection runtime

Web, desktop, and mobile share one connection owner per environment in `packages/client-runtime`.
Platform code supplies storage, credentials, network signals, and lifecycle events; React views
consume the runtime. Keeping retry and session ownership here prevents competing reconnect loops.

## One transport retry owner

- The [supervisor](../../packages/client-runtime/src/connection/supervisor.ts) is the sole owner of
  transport retries. Endpoint resolution and opening an RPC session are single attempts. Transient
  failures use jittered, capped exponential backoff that resets only after a connection stays up;
  offline and auth failures wait for an explicit wakeup.
- Foregrounding, network changes, explicit retries, offline reports, and a request the socket
  leaves unanswered probe the established session rather than blindly reconnecting (OS offline
  reports are often wrong, especially for loopback). Only a failed probe replaces the socket. A
  socket that died during sleep can give no close event, and a desktop window can stay visible
  across sleep, so desktop reports Electron's resume event as a long suspension. Ordinary
  visibility changes still give a busy host time to answer.
- A client that sends `ackWindow` may answer several stream chunks with one Ack, but only after this
  socket's own server config advertises `wsAckWindow`: a descriptor read earlier can describe a
  server that was since rolled back, and a server that expects every Ack would stall. Terminal
  streams keep one Ack per chunk. Released clients and servers both rely on which streams those are
  ([`SOCKET_BYTE_WINDOWED_STREAMS`](../../packages/shared/src/socketFrameParts.ts)), so changing the
  set needs a new negotiation.
- The [registry](../../packages/client-runtime/src/connection/registry.ts) scopes connections by
  environment. An involuntary disconnect keeps the registration and cached projections; explicit
  removal closes the scope and clears credentials, caches, and drafts. Cloud-account changes apply
  only to relay registrations and must never discard directly paired environments.

## HTTP authorization vs. socket lifetime

RPC sockets authenticate at upgrade, while HTTP requests pull current credentials from the
[authorization service](../../packages/client-runtime/src/authorization/service.ts). Never tear down
a healthy socket because an HTTP refresh failed—renewal failure belongs to the HTTP operation. Live
sockets whose access token nears expiry renew in place on the same session so open conversations are
not interrupted. Session listings retain unrevoked connected sessions after credential expiry so
active connections stay manageable without extending the credential's lifetime.

## Transport health and data freshness are separate

- An open socket does not mean the environment is usable. The RPC session waits for initial server
  configuration, and shell and thread subscriptions maintain their own sync state. Never label a
  failed subscription "reconnecting" when the transport is healthy.
- Cached projections stay readable offline, but must never imply a live connection or overwrite
  newer live data on reconnect.
- **Shell snapshots are intentionally partial.** Servers omit idle subagent children and older
  settled threads on demand; left-out rows load via thread-family, shelf, and search queries. A
  missing shell row therefore never proves a thread is deleted—code that deletes data or worktrees
  on absence must verify with the family or server first. A `thread.removed` item proves it only
  when marked `deleted`: archiving a thread sends one too.

## Machines that are often offline

- A server measures its own uptime and sets
  [`alwaysOn`](../../packages/contracts/src/environment.ts) on its descriptor. `false` marks a
  machine that is often offline, such as a laptop. Clients read it from the cached server
  configuration, because the answer matters most while the machine does not answer. The
  measurement does not depend on T3 Connect, which this fork disables.
- Code that waits for every environment, or reports one that fails to connect, must skip an
  `alwaysOn: false` machine that is connecting or retrying, as long as another machine is
  connected or can connect. Treat an absent value as always on. Blocked connections (sign-in,
  version), a device that is offline itself, and environments the user opened stay as they are.
  `leftOutEnvironmentIds` in
  [presentation.ts](../../packages/client-runtime/src/state/presentation.ts) decides this.
- The machine that serves the app (the primary) is never left out, even when it is a laptop.
- Work that picks a machine once and never looks again, such as opening a link, must also give a
  left-out machine a few seconds to finish its first connection. Without that, a link opened at
  startup lands on whichever machine answers first. `allReachableShellsLiveAtom` in
  [shell.ts](../../apps/web/src/state/shell.ts) does this; the first screen does not wait.
- Leaving a machine out only ends the wait. Its connection keeps retrying and its cached rows
  stay. Code that treats a missing row as deleted, such as clearing a saved sidebar scope, must
  still wait for every machine.
- Automatic update downloads do the opposite with an absent value: they run only on `true`,
  because a wrong guess spends a traveler's data.

## Subscriptions, caching, and mutations

- [Thread detail](../../packages/client-runtime/src/state/threads.ts) separates subscription
  lifetime from cache lifetime: mounted consumers share one live stream (stopping when the last
  unmounts), while a short-lived cache retains state and its replay cursor for fast back navigation.
- Commit cached state and replay cursor together only after an update completes. Cancellation must
  not advance the cursor past applied data, and an old scope must not overwrite a newer scope's
  cache.
- A replay cursor is a sequence number plus the `eventLogId` it came with. A database restored from
  a backup hands out the same numbers again, so a number alone can name a history the server no
  longer has. Keep, save and send the two together; the server answers a pair it does not hold
  with a snapshot.
- Durable subscriptions follow replacement sessions automatically. Reconnection never auto-replays
  mutations—retry and idempotency belong to each operation.
