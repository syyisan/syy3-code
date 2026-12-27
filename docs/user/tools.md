# MCP servers and skills

syy3code can add MCP servers to agent sessions and hide skills from supported agents. Use **Settings → Providers** in an environment's settings to add or edit a server. You can also edit the environment's `<syy3code-home>/userdata/settings.json`.

If the file isn't valid JSON or holds a value T3 Code can't read, T3 Code runs on default settings
until the file is fixed. The server log says where in the file the problem is, without the value.

Changes to these settings apply from a thread's next message, and the conversation continues. A
thread whose agent still has background work running, such as a dev server, keeps the old settings
until that work ends. **Restart agent session** in the command palette applies them without waiting.
An agent that can't resume a conversation keeps the old settings until its session is reopened.

## MCP servers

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
their values move to the environment's secret store. In Settings, mark secrets with
`"sensitive": true` to store them there. Keep `"valueRedacted": true` and the blank value to keep an
existing secret, or enter a new value to replace it. Renaming a variable, or switching a server
between a command and a URL, asks for its value again.
Set `"enabled": false` on a server to
switch it off without removing it. The names `t3-code` and `t3-code-direct` are taken by T3 Code's
own servers.

These servers are added alongside the ones loaded from the agent's own configuration. Claude,
Codex, Cursor, OpenCode 1.x and ACP agents such as Grok, Kiro and Antigravity can receive them.
An ACP agent that lacks URL transport support receives only command-based servers. OpenCode 1.x
receives servers on instances started by syy3code. OpenCode 2, Muse Code and Pi are unsupported.

## Skills

`"disabledSkills": ["grill-me"]` hides those skills from agents on the environment. Use each skill's
exact name. Claude, Codex and OpenCode 1.x apply skill switches.

## Per project

`projectSettingsOverrides`, keyed by project id, changes these for one project:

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
