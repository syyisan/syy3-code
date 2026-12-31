# Network calls syy3code makes

syy3code sends no product analytics, crash reports, traces, Clerk auth beacons, or Expo OTA pings, and
does not download model catalogs or price lists of its own. It does make some calls without asking,
such as the update checks below.

- **Provider traffic**: your prompts, replies, and file context go to the model providers you
  configure (Anthropic, OpenAI, local servers, and so on), under their own privacy policies.
  syy3code also asks them for your sign-in status, models, and usage limits.
- **Provider CLI update checks**: on by default. When the server starts, and from time to time while
  you use the app, it looks up the latest version of each installed provider CLI from the source it was
  installed from: the npm registry, Homebrew, or the vendor's release server, such as
  `releases.openai.com` or `downloads.claude.ai`. Turn this off in **Settings → Maintenance →
  Provider update checks**. An update is installed only when you ask, unless you turned on
  [automatic updates](./updating.md#update-providers).
- **Desktop app updates**: the Windows app and the Linux AppImage read the manifest for your update
  track (`latest.yml` for Stable or `nightly.yml` for Nightly; `latest-linux.yml` or
  `nightly-linux.yml` on Linux) and its `.sig` file from
  `https://github.com/syyisan/syy3-code/releases/download/update-feed/`
  (GitHub redirects the download to its file storage) shortly after launch, every hour,
  shortly after your computer wakes, and when you check for updates. A failed automatic check is
  retried once. Before each of those checks it also reads the list of withdrawn
  versions, `deprecations.json` and `deprecations.json.sig`, so it can warn you about your version
  and skip a withdrawn update. The update comes from that version's GitHub Release when you choose to
  download it, or in advance on [a machine that is always on](./updating.md#update-everything-at-once).
  Set `T3CODE_DISABLE_AUTO_UPDATE=1` to turn off the desktop app's own update checks, including any
  custom feed.
- **Background service updates**: on a machine that is always on, the service asks `api.github.com`
  for the newest release every hour and downloads it in advance. It does not read
  `T3CODE_DISABLE_AUTO_UPDATE`; only a [managed policy](./managed-policy.md#updates) with updates
  `off` stops it.
- **Git and pull requests**: syy3code fetches from the remotes of repositories you have open and reads
  the status of their pull requests from your code host.
- **Translation**: off by default. With **Translate automatically** on, the pull requests and issues
  you open are sent to the provider of your translation model when they are in another language.
  What you write there is sent only when you choose to translate it before posting. See
  [Translate pull requests and issues](./source-control.md#translate-pull-requests-and-issues).
- **MCP server icons**: when you open **Settings → Tools**, or a thread that used one of the MCP
  servers you added, the environment asks that server's address for `/favicon.ico`, without its
  headers or keys. If there is none, it asks the main domain, such as `example.com` for
  `mcp.example.com`, but not for an internal name or an IP address. It keeps the answer for up to 6 hours. Switched-off servers are not asked.

Other features connect when you set them up or use them, such as webhook notifications, cloud voice
input, linked environments, and installing a provider CLI. Your agents and their tools make their own
connections.

Diagnostics such as process CPU and memory history, server logs, and local crash logs stay on your
devices until you copy or share them yourself.
