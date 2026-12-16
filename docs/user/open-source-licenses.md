# Open source licenses

syy3code includes third-party software and adapted assets. To read their license and attribution
notices:

- On web and desktop, open **Settings → About**, find **Open source licenses** under **Legal**,
  and select **View licenses**.
- On mobile, open **Settings → About syy3code → Open source licenses**.

The page lists the version when available, license identifier, and the parts of syy3code that include
or use the item. This also covers optional device tools that syy3code installs on demand instead of
bundling. Select a row to read the complete notice text. Use the search field to find a package,
version, license, or app component.

## LGPL and GPL source code

The following components distributed with syy3code are licensed under LGPL or GPL terms. The
corresponding source tarballs (verified against SHA-256 checksums, together with
`source-SHA256SUMS.txt`) are attached to each GitHub Release alongside the installer, and their
upstream repositories are listed below:

- **heic-to** `1.5.2` (`LGPL-3.0-or-later`):
  - Release attachment: `source-heic-to-1.5.2.tar.gz`
  - Upstream source: <https://github.com/hoppergee/heic-to/tree/v1.5.2>
  - Embedded `libheif` `1.22.2` (`LGPL-3.0-or-later`):
    - Release attachment: `source-libheif-1.22.2.tar.gz`
    - Upstream source: <https://github.com/strukturag/libheif/releases/tag/v1.22.2>
- **libatomic** (GCC Runtime Library, `GPL-3.0-or-later WITH GCC-exception-3.1`):
  - Bundled in Linux CLI archives and the Windows WSL runtime archive together with
    `lib/libatomic.so.1.LICENSE`, which contains the full GPL-3.0 and GCC Runtime Library Exception
    3.1 texts as well as the exact Ubuntu package version and Launchpad source URL for the bundled
    binary.
  - Release attachment: `source-libatomic-<package>_<version>.tar.gz` (matching the Ubuntu source
    package for the bundled binary).
  - Upstream GCC source: <https://gcc.gnu.org/git/gcc.git>

## Proprietary third-party SDKs

The following proprietary SDKs are bundled with syy3code and are governed by their vendors' terms
rather than an open-source license:

- **@anthropic-ai/claude-agent-sdk** `0.3.321` (`LicenseRef-Anthropic-Commercial`):
  © Anthropic PBC. All rights reserved. Governed by Anthropic's Legal Agreements
  (<https://code.claude.com/docs/en/legal-and-compliance>) and Commercial Terms of Service
  (<https://www.anthropic.com/legal/commercial-terms>).
- **@cursor/sdk** `1.5.0` (`LicenseRef-Cursor-Terms`):
  © Anysphere Inc. All rights reserved. Governed by Cursor's Terms of Service
  (<https://cursor.com/terms-of-service>).

## Trademarks and provider marks

Provider icons displayed in syy3code are used solely as nominative brand marks to identify the
third-party coding agents and model providers that syy3code connects to, without implying
endorsement. All trademarks, logos, and brand marks remain the property of their respective owners.
