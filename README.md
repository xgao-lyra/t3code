# Harbor Code

An unofficial Mac fork of [T3 Code](https://github.com/pingdotgg/t3code). Harbor Code is independent of T3 Tools, Inc. This branch supports a standalone Mac app with a native WebKit window and a local server, plus a separate browser launcher. The original desktop shell, hosted web client, native phone apps, service installer and release pipelines are outside this build. Do not use those for this privacy setup.

## Start and stop

Open **Harbor Code** from Applications or Spotlight. The Mac app includes its own runtime, server and web interface. It opens a dedicated window, starts the server on `127.0.0.1:39831` by default and pairs over a private channel. Quit with **⌘Q** or close the window to stop the server. **Harbor Code → Restart Harbor Code** keeps your current network setting. Finish active runs first.

To build a fresh copy on macOS, check out the **harbor** branch, install Xcode command-line tools if needed, and run these commands from the checkout.

```sh
./harbor/build
./harbor/desktop/build
open .harbor-tools
```

The first step downloads the pinned Node and pnpm versions into the ignored `.harbor-tools` directory, installs locked dependencies and builds the local client and server. The second step packages **Harbor Code.app** offline and verifies a local signature. It builds for your Mac’s architecture and OS and is not notarized for distribution. Quit your old copy before moving the new one into your personal Applications folder. The app does not require a checkout once installed.

**Browser alternative** — With the Mac app closed, double-click **Harbor Code.command** in the checkout. Leave its Terminal window open. Press **Control-C** there to stop. Closing a browser tab alone leaves the server running. Both launchers share the same data and port. Use only one at a time. Treat a paired browser profile as having access to your Mac.

## Data

Harbor uses `~/Library/Application Support/Harbor Code/userdata`. Your original `~/.t3` is separate. For a one-time migration, before the first launch, quit both apps and run `/usr/bin/python3 harbor/import.py` from the checkout. **Skip this if already imported.** It refuses an existing destination. Original project paths still point to the same working folders. Edits there affect your real files.

The importer verifies a stable copy of the database, its pending SQLite writes and attachments, then makes a dated backup under `~/Library/Application Support/Harbor Code/Backups`. Keep this private. It contains the original database, including old authentication records. Only the working copy drops old sessions, pending effects, linked environments, schedules and automatic work, and marks unfinished runs interrupted. It does not copy the original settings, logs, secrets directory, browser data or external provider history. The importer targets the reviewed V2 schema and stops on unrecognized versions.

## What connects

- The Mac serves the page and authenticates devices. Analytics delivery, feedback uploads, cloud sign-in, T3 Connect, relay, remote model-manifest refresh, upstream self-update and network trace, log and metrics exports are disabled in the supported build. Browser connections are limited to the server that served the page. External images, cross-origin previews and using multiple server origins in one tab may fail.
- AI providers still receive requests, prompts, files and project context through their own tools and accounts. Existing credentials and provider histories may be shared with those tools. Provider discovery, login, model checks and updates, Git hosts, external integrations, and commands run by agents can make connections. The server’s domain checks are a backup for known T3 names, not a firewall for other processes, proxies, direct IP addresses or future domains.
- Local logs, browser storage and backups may contain private material. Avoid posting logs, credentials or pairing links. Do not point a custom provider or proxy at a T3 service.

## Pair an iPhone or another browser

Remote access starts off. The Mac app remembers your choice across restarts and updates, even when you change networks. The window title shows **Private network access on** when enabled. Turn it off before joining an untrusted network. Use Safari with the page served by your Mac. Do not use the upstream phone app or hosted page.

1. For another device on a trusted private network, choose **Harbor Code → Allow Private Network Access…** and confirm the restart. With the browser launcher, start it with `./Harbor\ Code.command --lan` from the checkout instead. This listens on all IPv4 interfaces and filters incoming connections to private networks. A private address alone does not authenticate a client.
2. On the Mac, use **Settings → Sharing & access** to create a direct pairing link for the reachable Mac address. Open it privately in Safari. A link containing 127.0.0.1 points to the phone itself. Grant only the access you need. A full session can run commands on your Mac.
3. To limit access to this Mac again, choose **Harbor Code → Turn Off Private Network Access…** and confirm the restart. With the browser launcher, restart without `--lan`. Pairings stay saved until you revoke them in **Settings → Sharing & access**.

Direct LAN uses unencrypted HTTP. A network observer could capture a pairing link, session or prompts. Do not forward port 39831 on a router. Prefer an existing trusted encrypted private network, or an HTTPS reverse proxy restricted to paired devices with WebSocket support. A private VPN such as Tailscale adds software and a network operator. An SSH tunnel can carry traffic through an existing SSH connection and needs a client on the phone. An internet-facing tunnel adds an intermediary and requires careful access controls. Neither launcher installs or configures any of these routes.

## Get updates safely

- **origin** is your GitHub fork. **upstream** is the original repository. **main** tracks the original code. **harbor** contains the privacy changes.
- Double-click **Sync Upstream.command** to download the latest original code and fast-forward the fork’s main branch. The script is configured for this checkout’s GitHub owner. It stops if the histories diverge. It does not replace your installed build or run new upstream code.
- To adopt these changes, ask Codex to merge `upstream/main` into `harbor`, inspect new network paths, repeat the privacy and pairing tests, run both build commands above, replace the installed app and push `harbor` to `origin`. Avoid automatic merges of unreviewed code. A clean Git merge alone cannot verify privacy.
- See [harbor/FORK_MAINTENANCE.md](harbor/FORK_MAINTENANCE.md) for fork change boundaries, upstream wire-compatibility rules, and mobile client tradeoffs.

The upstream [MIT license](LICENSE) and [branding policy](TRADEMARK.md) remain in the repository.
