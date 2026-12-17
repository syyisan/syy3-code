# Network calls syy3code makes

syy3code sends no product analytics, crash reports, traces, Clerk auth beacons, Expo OTA pings, or
background upstream catalog/price fetches anywhere. Nothing leaves your machine except the traffic
you or your tools explicitly initiate:

- **Provider traffic**: your prompts, replies, and file context go to the model providers you
  configure (Anthropic, OpenAI, local servers, and so on), under their own privacy policies.
- **Explicit update / release lookups**: if you explicitly trigger a provider CLI update check,
  syy3code queries your configured npm registry. If you open the update-track dialog, the server
  reads `latest.yml` or `nightly.yml` from the update feed below.
- **Desktop app updates**: the packaged Windows app reads the manifest for your update track
  (`latest.yml` for Stable or `nightly.yml` for Nightly) and its `.sig` file from
  `https://github.com/syyisan/syy3-code/releases/download/update-feed/`
  (GitHub redirects the download to its file storage) shortly after launch, every hour,
  shortly after your computer wakes, and when you check for updates. A failed automatic check is
  retried once. Before each of those checks it also reads the list of withdrawn
  versions, `deprecations.json` and `deprecations.json.sig`, so it can warn you about your version
  and skip a withdrawn update. It downloads an installer from that version's GitHub Release only when
  you choose to download an update. Set `T3CODE_DISABLE_AUTO_UPDATE=1` to keep all update checks off, including
  these and any custom feed.

Diagnostics such as process CPU and memory history, server logs, and local crash logs stay on your
devices until you copy or share them yourself.
