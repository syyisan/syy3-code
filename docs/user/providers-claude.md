# Claude

syy3code uses Claude Code's login and configuration. Start with the default provider
for one account; [provider setup](./install.md#providers) covers installation and
shared provider settings.

## Set up Claude Code

Select **Set up** next to Claude Code on the [Welcome page](./welcome-page.md#agents), or open
Claude Code in **Settings → Providers**. syy3code installs Claude Code with Anthropic's installer
if it is missing, then starts Claude Code's own sign-in.

- Sign-in happens at claude.ai in your browser. syy3code never asks for your Claude password.
- **Another device**: claude.ai shows a code after you sign in. Paste it into syy3code.
- **Sign-in method**: choose **Claude subscription** or **Anthropic Console**.
- You can still run `claude auth login` yourself, or choose **Other ways to sign in**, then **Use a
  terminal**.

## Separate accounts or configurations

Use a separate Claude config directory for each account. This also works for named
presets that need different Claude settings or a router connection.

Keep your existing account in the default directory. On the environment's machine,
create the second login:

```bash
mkdir -p ~/.claude_personal
CLAUDE_CONFIG_DIR=~/.claude_personal claude auth login
```

Add another Claude instance in **Settings > Providers**:

| Instance        | Binary path | CLAUDE_CONFIG_DIR path |
| --------------- | ----------- | ---------------------- |
| Claude Work     | `claude`    | Leave empty            |
| Claude Personal | `claude`    | `~/.claude_personal`   |

On mobile, tap **Add Claude account** in **Settings > Providers** and enter a name and the
config folder. The login itself still happens on the environment's machine.

An empty config-directory setting uses Claude Code's normal configuration. The
custom setting changes `CLAUDE_CONFIG_DIR`, leaving `HOME` and the system keychain
location intact. Use the same variable for the login command. Setting `HOME`
instead can put credentials where this provider will not find them.

Check the account reported in provider settings after signing in. Existing
threads can switch only between Claude instances with the same config directory.
Separate account directories stay isolated, including their local conversation
state. Claude does not have Codex's shared-home and shadow-home arrangement.

For presets that differ only in API keys or endpoints, use the instance's
**Environment variables**. Variable assignments do not belong in **Launch arguments**.

File paths in the `--settings` and `--append-system-prompt-file` launch arguments
can start with `~` for the home directory of the machine running syy3code. Any
other relative path is read from the thread's project folder, or its worktree.

Claude Code's verbose mode can stay enabled when you use Claude for text generation, including
thread titles, branch names, commit messages, and pull request descriptions. On a remote connection,
syy3code uses the Claude configuration on the connected server.

## Compact long conversations

Set **Auto-compact after** in the Claude provider settings to an integer between
`100000` and `1000000`. For example, `300000` asks Claude to summarize at about
300,000 tokens. This changes when compaction happens, not the model's context
window. Leave it empty for Claude Code's default.

You can also send `/compact` in an existing conversation. Claude Code also
compacts automatically. To see context usage, see
[commands and skills](./composer.md#commands-and-skills).

When you return to a large thread after Claude's prompt cache expires, a
**Compact** chip with the thread's token count shows
next to the send button. While it is on, Enter summarizes the history first, then
sends your message. Click the chip to switch it to **Keep** and keep the full
history for that message. The mobile app shows the same chip, labelled with the
token count: tap it to keep the full history for that message. The cache lasts about an hour on a Claude
subscription and 5 minutes with an API key, Bedrock, or Vertex. See [commands and skills](./composer.md#commands-and-skills) for using
composer commands.

**Settings → Labs → Background compaction** lets syy3code prepare a summary on a copy
of the conversation while Claude works, and switch to it between turns. Each summary
[counts toward Claude usage](https://code.claude.com/docs/en/settings-reference#precomputecompactionenabled),
even if you never use it. Set `"precomputeCompactionEnabled": false` in Claude's settings
to skip background summaries and keep automatic and manual compaction. While a server the
agent started is running, such as a dev server or a database, Claude compacts the
conversation in place, because switching to the copy would stop that server.

**Compact idle threads** in **Settings > Providers > Advanced** controls this for threads
over 200,000 tokens. Each Claude provider's settings can override it:

- **When you return** shows the **Compact** chip described above. This is the default.
- **Before the cache expires (beta)** tries to compact an idle thread shortly before its
  prompt cache expires, while the history is still cached.
  The compaction appears in the thread as a `/compact` turn sent by syy3code.
  If the window is missed, such as when you enable this mode after the cache has
  expired or the server restarts before compaction runs, it falls back to
  **When you return**. Switch the chip to **Keep** to keep the full history for that message.
  After a scheduled task continues a thread, syy3code sends `/compact` right away when the next
  scheduled run in the same conversation comes after the cache expires. Runs started by a
  webhook do not trigger this.
- **Never** skips idle compaction and Claude's resume prompt. **Auto-compact after**
  still applies, and you can still compact by hand.

## Usage limits

If your Claude subscription runs out of usage mid-turn, the thread shows which
limit was reached and the remaining wait when Claude provides a reset time.
Claude Code holds the turn until that window reopens, so it can keep showing as
working. Wait for the reset, or stop the turn and continue later. The warning's
timestamp shows when the displayed wait started.

## Steering

A steer waits until Claude finishes the tool calls it is running, then Claude reads it
in the same turn. The message shows as unread until then. If Claude drops it before
reading it, the message is sent as the next turn, after any messages queued before it.
If Claude exits or the server restarts first, the message waits in the queue in that
same place until you resume it. If you press Stop, syy3code shows a notice with the text
of any steer Claude had not read.

## Skills

Claude skills come from the config directory's `skills` folder and the project's
`.claude/skills` folder. If both define the same name, the config-directory copy
wins. Skills disabled in Claude's settings do not appear in the composer.

Use `$` in the composer to select a skill. Enabled installed Claude plugins,
and plugins synced from your claude.ai account, also contribute skills under
names such as `plugin:review`. Skills your claude.ai organization provides appear
under names that start with `anthropic-skills:` once Claude Code has synced them to the
machine. They are hidden when `syncClaudeAiSkills` is `false` in your user Claude settings,
and a local skill cannot take the `anthropic-skills` name. Skills marked `disable-model-invocation` can
still be started by you. Invoke those one per message: Claude directly runs only
the last named skill and may try to start earlier ones through its Skill tool,
which refuses skills reserved for manual invocation.

## Task lists

To show Claude task lists in the web and desktop apps, add
`CLAUDE_CODE_ENABLE_TODO_TOOLS=1` under **Variables** in the Claude instance's
**Environment** section in **Settings > Providers**. Each update shows as a Tasks
row in the thread; open it to see every step.

## Auto mode

**Auto** on a Claude thread is Claude Code's own auto mode. `disableAutoMode` in Claude's managed,
user, or project settings turns it off: syy3code then shows **Auto** as unavailable in that project,
and a thread already set to it asks about each action. See [Permission modes](permission-modes.md).

## Sign in to an MCP server

When an MCP server you added to Claude needs you to sign in, the thread shows a notice with
**Sign in**, once per session; on mobile, tap the notice. Approve access on the page it opens. Your
browser then goes to a page that may not load, especially when Claude runs on another machine:
copy that page's address, paste it into syy3code, and choose **Finish sign-in**. Claude keeps the
sign-in and reconnects the server. Connectors you added on claude.ai are signed in on claude.ai,
so syy3code doesn't ask about them. Signing in needs permission to manage providers.

## Claude in Chrome

Claude threads can use the Claude in Chrome extension, which works in your own
Chrome with its sign-ins. syy3code sessions load it only when asked: add `--chrome`
to **Launch arguments** in the Claude instance's settings in **Settings > Providers**.
It applies to sessions that start after you save. Set up the extension as you would
for Claude Code first; see Claude Code's [Chrome guide](https://code.claude.com/docs/en/chrome).

The instance must be signed in with `/login` on a direct Anthropic plan. Instances
that use an API key or a `claude setup-token` token don't get it, even with
`--chrome`, and neither do third-party providers such as Amazon Bedrock. Claude Code
doesn't support it in WSL.

## OpenRouter

Create a Claude instance with its own config directory, such as
`~/.claude_openrouter`, and keep **Binary path** set to `claude`. In that instance's
**Environment variables**, use:

| Variable               | Value                                     |
| ---------------------- | ----------------------------------------- |
| `ANTHROPIC_BASE_URL`   | `https://openrouter.ai/api`               |
| `ANTHROPIC_AUTH_TOKEN` | Your OpenRouter API key, marked Sensitive |
| `ANTHROPIC_API_KEY`    | An explicitly empty value                 |

If that Claude config directory has a cached Anthropic login, run `/logout` in a
Claude Code session using that directory before starting the router setup. Cached
login credentials can conflict with the router token.

Select the model you want in syy3code. For an OpenRouter model outside the built-in
list, open that Claude instance in **Settings > Providers** and add its full model
ID with **Add custom model**. Then select it in the chat model picker.
`ANTHROPIC_DEFAULT_*_MODEL` variables map Claude Code aliases such as `sonnet`; they
do not replace the explicit model ID selected in syy3code. Custom models may have
fewer effort, thinking, or context controls than built-in models.

Verify the model used in OpenRouter's activity dashboard. For current compatibility
requirements, use the
[OpenRouter Claude Code guide](https://openrouter.ai/docs/cookbook/coding-agents/claude-code-integration).

## Other routers

A local router uses an ordinary Claude provider instance. Give it a separate
config directory and put the router's endpoint and credential variables in that
instance's **Environment variables**. The router must run where the environment
can reach it. Follow the [Claude Code Router instructions](https://github.com/musistudio/claude-code-router)
for its installation and routing configuration.

### CLIProxyAPI

To keep Claude's prompt cache working through a
[CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) hub:

1. Add `t3-code`, the name syy3code sends, to
   `upstream.claude.header-defaults.native-entrypoints` in the hub's config. Without it, the hub
   rewrites syy3code's requests, and a thread can write most of its conversation to the cache
   again.
2. Then add `ENABLE_PROMPT_CACHING_1H=1` to the Claude instance's **Environment variables**.
   Without it, the cache lasts 5 minutes instead of 1 hour.
