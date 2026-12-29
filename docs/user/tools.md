# MCP servers and skills

syy3code can add MCP servers to agent sessions and hide skills from supported agents. Set up servers
in **Settings → Tools**. You can also edit the environment's
`<syy3code-home>/userdata/settings.json`, which is where skills are hidden.

If the file isn't valid JSON or holds a value T3 Code can't read, T3 Code runs on default settings
until the file is fixed. The server log says where in the file the problem is, without the value.

Changes to these settings apply from a thread's next message, and the conversation continues. A
thread whose agent still has background work running, such as a dev server, keeps the old settings
until that work ends. **Restart agent session** in the command palette applies them without waiting.
An agent that can't resume a conversation keeps the old settings until its session is reopened.

## MCP servers

In **Settings → Tools**, pick the environment and select **Add server**. A server is either a command
the environment runs or a URL. Its switch turns it off without removing it.

Commands, arguments and URLs stay readable in settings, so don't put a key or token in them. Use an
environment variable or a header instead, and leave **Secret** checked: the environment then stores
the value separately and never shows it again. When you edit the server, leave the value blank to
keep it, or type a new one to replace it. Moving a server to a different site asks for its secrets
again, because they were entered for the old address.

If a server is changed or removed elsewhere while you edit it, syy3code doesn't save over that. Close
the form and open it again to start from the current server.

Editing servers needs permission to manage providers and to change settings. Without it, the page
shows the servers and says why they can't be changed.

### Ask an agent to set one up

An agent can add, change, switch off or remove a server for you, for every project or just one. It
asks for a key in a private card, and the environment stores the key without showing it to the agent.
Only a thread with full access, outside plan mode, can do this or list the servers. Work started from
a linked environment without full access can't.

If the agent moves a server to another site, or changes its command or arguments, it has to ask for
the stored keys again.

### When a command server starts

Claude starts a command server when it first uses one of its tools. The first session gets the list
of tools from the server, and later sessions in the same folder reuse that list for up to four
hours, so they don't start the server just to read it. The list is read again whenever the server
starts, and when its program is updated. A server whose list has several pages, or contains one of
its own secrets, isn't remembered and starts with every session. Turn off **Secret** for ordinary
values such as `debug`, because any tool description can contain them.

Each session has its own process. It stops when the session ends, after a day without use, and when
you change, remove or switch off the server. If the server exits on its own, the next call starts it
again. If it fails to start, use **Restart agent session** in the command palette once you have fixed it.

If a server must run from the beginning, such as one that watches files or opens a port, edit it and
turn on **Start with every session**. A project's own server has its own choice; select the project
first.

Other agents start command servers with every session. So does Claude for:

- servers from its own config
- a project that sets `env` in its Claude settings
- Claude settings that allow or deny specific MCP servers, or an administrator who manages them
- launch arguments that change which servers, plugins or settings Claude loads

### Server icons

**Settings → Tools** and the tool calls in a thread show the icon of a server's website. syy3code
looks for `/favicon.ico` at the server's own address, then at its main domain, such as `example.com`
for `mcp.example.com`. It sends none of the server's headers, sign-in, path or keys. A server without
one in either place keeps the plain look. So does a server that runs as a command, has a variable in
its URL, uses `http://` on another machine, or is off, in the environment or in the project you are
looking at. An icon that wasn't found is looked for again after 10 minutes.

### Sign in to a server

Some servers, such as Linear or Notion, want you to sign in. **Settings → Tools** says so next to the
server, and every agent in the environment then uses your one sign-in.

1. Select **Sign in**. The dialog shows which page you will sign in on. Select **Open sign-in page**
   and approve access.
2. Your browser then goes to an address that starts with `http://127.0.0.1` and usually says the page
   can't be reached. That is expected: the address holds what syy3code needs to finish.
3. Copy the whole address from the address bar, paste it into the dialog, and select **Finish
   sign-in**.

You have 10 minutes. If the address isn't accepted, select **Start over**: only the page you opened
last works, also when you started the same sign-in in another window or on another device.

**Sign out** is in the same place. Signing in or out applies from an agent's next message. Changing a
server's address or removing it signs you out of it. Sign in to a project's own server with that
project selected, and to the environment's servers with **All projects** selected.

An agent that starts without a server's sign-in says so in the thread, and you can sign in from
there. Claude and Codex then keep that sign-in to themselves. To sign in for every agent, use
**Sign in** next to the server in the list of MCP servers. **Don't ask again** stops that notice in new threads, on all your devices, until you sign in.
**Ask again**, on the notice or next to the server in **Settings → Tools**, brings it back. For a
server from the agent's own config, the notice has **Turn off** instead.

If the service makes you register an app first, as Google does, edit the server and choose **Your
own** under **OAuth client**. Register a desktop app with the service, then enter its client ID and,
if it has one, its client secret. The secret is stored like the other secrets and never shown again.

- **Can't sign in** means the server's address isn't `https://`, the server uses an environment
  variable that isn't set, or its URL has a variable in it. To use a sign-in, write the URL without
  variables. Headers, the client ID and the client secret can still use them.
- **Untrusted certificate** is common with a company's own server. Set `NODE_EXTRA_CA_CERTS` to the
  certificate authority's PEM file where syy3code runs, then restart syy3code.

Signing in needs permission to manage providers, and an administrator can turn it off.

### When a server doesn't start

Agents carry on without an MCP server that fails to start. **Settings** then shows a warning mark,
and **Settings → Tools** lists the server under **Needs attention** with the reason. Sign in, fix
the server or select **Turn off** there. The mark goes away once you open the list. Until then the
thread shows the failure too, with a link to the list. The server leaves the list when it starts in
a thread, when you turn it off or change it, or when syy3code restarts.

Claude and Codex report these failures. Other agents don't, so theirs aren't listed. A failure in a
subagent stays in its thread. Without permission to manage providers, you see the failures in the
thread instead of in **Settings**.

### Copy servers from your agents

**Found in your agents**, below the environment's servers, lists the MCP servers in the agents' own
configs on that environment: Claude, Codex, Cursor, Kiro, Antigravity and fx. Select **Add** to check
a server and copy it, so every agent gets it. syy3code never changes the agents' files, and listing a
server doesn't start it.

- Secrets in environment variables and headers are copied into the environment's secret store. They
  are never shown. Leave a value blank to copy it, or type a new one.
- What looks like a key in the command, arguments or URL is not copied. The form shows a `${NAME}` in
  its place, and you set that environment variable where syy3code runs. Check that no other key is
  left there, because settings keep those fields readable.
- If you change the command or its arguments in the form, enter the secrets again.
- `${NAME}` references are copied as written. The form warns when the agent reads one differently.
- Settings syy3code has no place for, such as timeouts, a working folder or sign-in details, are left
  out. The form names them.
- A server that is off in every agent that has it is added switched off.

The agent keeps its own copy, so it can end up with the server twice. If you only want one, turn the
agent's own off with the switch in this list. The switch works in syy3code only, for Claude and
Codex. Other agents always start their own servers, and Codex can't leave out a server with a dot in
its name, so those have no switch.

Servers in a repository's own files, such as `.mcp.json`,
aren't listed, and servers that use SSE can't be added.

### In the settings file

Add servers under `mcpServers`, keyed by name. A name starts with a lowercase letter and uses only
lowercase letters, digits, `-` and `_`, up to 48 characters. Otherwise the JSON from a server's docs
works as written:

```json
{
  "mcpServers": {
    "playwright": { "command": "npx", "args": ["@playwright/mcp@latest"] },
    "linear": {
      "url": "https://mcp.linear.app/mcp",
      "headers": { "Authorization": "Bearer <token>" }
    }
  }
}
```

To keep a key out of the file, name an environment variable in the command, arguments, URL, `env`
values or headers, as `${NAME}`, `${NAME:-default}` or `${env:NAME}`:

```json
{
  "mcpServers": {
    "github": {
      "url": "https://api.githubcopilot.com/mcp/",
      "headers": { "Authorization": "Bearer ${GITHUB_TOKEN}" }
    }
  }
}
```

syy3code fills in variables when an agent session starts, from the environment syy3code runs in. On
macOS and Linux it then looks in your login shell, so a variable set in your shell profile works for
the desktop app too. A server that names a variable that isn't set is left out of the session, and
the thread shows a warning with the server and the variable. Set the variable, use **Restart agent
session** in the command palette, then send a message. If you set it outside your shell profile,
restart syy3code first.

Environment variables and headers entered this way stay in the file until any setting is saved, then
their values move to the environment's secret store. `${NAME}` works in the form in Settings too.
Set `"enabled": false` on a server to switch it off without removing it. The names `t3-code` and `t3-code-direct` are taken by T3 Code's
own servers.

These servers are added alongside the ones loaded from the agent's own configuration. Claude,
Codex, Cursor, OpenCode 1.x and ACP agents such as Grok, Kiro and Antigravity can receive them.
An ACP agent that lacks URL transport support receives only command-based servers. OpenCode 1.x
receives servers on instances started by syy3code. OpenCode 2, Muse Code and Pi are unsupported.

## Skills

`"disabledSkills": ["grill-me"]` hides those skills from agents on the environment. Use each skill's
exact name. Claude, Codex and OpenCode 1.x apply skill switches.

## Per project

Select a project in **Settings → Tools** to add servers only its agents get, or to switch one of the
environment's servers off or on just there. A project server with the same name as one of the
environment's replaces it in that project. If the environment runs an older version of syy3code, the
page asks you to update it first.

In the settings file, `projectSettingsOverrides`, keyed by project id, does the same, and also covers
skills:

```json
{
  "projectSettingsOverrides": {
    "<project id>": {
      "mcpServers": {
        "linear": { "enabled": false },
        "tracker": { "command": "tracker-mcp" }
      },
      "disabledSkills": { "grill-me": false, "prepare-pr": true }
    }
  }
}
```

A server with a command or URL is added to the project, replacing an environment server of the same
name. One with only `"enabled"` switches an environment server off or on for the project. Under
`disabledSkills`, `true` hides a skill in the project and `false` brings back one the environment
hides.

## Per thread

Open **Thread tools** in the chat header after the current turn finishes. For each configured MCP
server or available skill, choose **On**, **Off**, or **Default**. Default follows the project's
settings. Your choices apply to the next turn and are carried over when you resume or fork the
thread. Switches the thread's agent doesn't support are disabled, and only that agent's skills are
listed. The button is missing when the environment's server is too old to support thread tools.
