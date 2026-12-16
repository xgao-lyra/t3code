# Harbor Code

An unofficial Mac fork of [T3 Code](https://github.com/pingdotgg/t3code). Harbor Code is independent of T3 Tools, Inc. This branch supports the local server and its bundled browser interface. The original desktop shell, hosted web client, native phone apps, service installer and release pipelines are outside this build. Do not use those for this privacy setup.

## Start and stop

Double-click **Harbor Code.command** in Finder. Leave its Terminal window open. The launcher opens the local app in your default browser and sends a one-time pairing link through a private pipe. Treat that browser profile as having access to your Mac. If your browser is synced, consider a dedicated profile with sync and untrusted extensions disabled.

Press **Control-C** in that window to stop. Double-click again to restart. Closing a browser tab alone leaves the server running. If you need a new local pairing, restart the launcher. Only run one instance. The default listener is `127.0.0.1:39831`.

For a fresh checkout of the **harbor** branch on macOS, run `./harbor/build` first. It downloads Node and pnpm into the ignored `.harbor-tools` directory, installs the locked server and browser dependencies, and builds both. It uses the Mac’s Git and standard command-line tools. Keep enough free space for dependencies and the build. Do not use the upstream GUI installers or the hosted app.

## Data

Harbor uses `~/Library/Application Support/Harbor Code/userdata`. Your original `~/.t3` is separate. For a one-time migration, before the first launch, quit both apps and run `/usr/bin/python3 harbor/import.py` from the checkout. **Skip this if already imported.** It refuses an existing destination. Original project paths still point to the same working folders. Edits there affect your real files.

The importer verifies a stable copy of the database, its pending SQLite writes and attachments, then makes a dated backup under `~/Library/Application Support/Harbor Code/Backups`. Keep this private. It contains the original database, including old authentication records. Only the working copy drops old sessions, pending effects, linked environments, schedules and automatic work, and marks unfinished runs interrupted. It does not copy the original settings, logs, secrets directory, browser data or external provider history. The importer targets the reviewed V2 schema and stops on unrecognized versions.

## What connects

- The Mac serves the page and authenticates devices. Analytics delivery, feedback uploads, cloud sign-in, T3 Connect, relay, remote model-manifest refresh, upstream self-update and network trace, log and metrics exports are disabled in the supported build. Browser connections are limited to the server that served the page. External images, cross-origin previews and using multiple server origins in one tab may fail.
- AI providers still receive requests, prompts, files and project context through their own tools and accounts. Existing credentials and provider histories may be shared with those tools. Provider discovery, login, model checks and updates, Git hosts, external integrations, and commands run by agents can make connections. The server’s domain checks are a backup for known T3 names, not a firewall for other processes, proxies, direct IP addresses or future domains.
- Local logs, browser storage and backups may contain private material. Avoid posting logs, credentials or pairing links. Do not point a custom provider or proxy at a T3 service.

## Pair an iPhone or another browser

Remote access starts off. Use Safari with the page served by your Mac. Do not use the upstream phone app or hosted page.

1. For another device on a trusted private network, stop the default launcher. Run `./Harbor\ Code.command --lan` from the checkout. This listens on all IPv4 interfaces and filters incoming connections to private networks. A private address alone does not authenticate a client.
2. On the Mac, use **Settings → Sharing & access** to create a direct pairing link for the reachable Mac address. Open it privately in Safari. A link containing 127.0.0.1 points to the phone itself. Grant only the access you need. A full session can run commands on your Mac.
3. Revoke paired sessions in the same settings. Stop the server and launch normally to return to Mac-only listening. Stopping the listener alone does not revoke sessions.

Direct LAN uses unencrypted HTTP. A network observer could capture a pairing link, session or prompts. Do not forward port 39831 on a router. Prefer an existing trusted encrypted private network, or an HTTPS reverse proxy restricted to paired devices with WebSocket support. A private VPN such as Tailscale adds software and a network operator. An SSH tunnel can carry traffic through an existing SSH connection and needs a client on the phone. An internet-facing tunnel adds an intermediary and requires careful access controls. The launcher does not install, start or configure any of them.

## Get updates safely

- **origin** is your GitHub fork. **upstream** is the original repository. **main** tracks the original code. **harbor** contains the privacy changes.
- Double-click **Sync Upstream.command** to download the latest original code and fast-forward the fork’s main branch. The script is configured for this checkout’s GitHub owner. It stops if the histories diverge. It does not replace your installed build or run new upstream code.
- To adopt these changes, ask Codex to merge `upstream/main` into `harbor`, inspect new network paths, repeat the privacy and pairing tests, run `./harbor/build` and push `harbor` to `origin`. Avoid automatic merges of unreviewed code. A clean Git merge alone cannot verify privacy.

The upstream [MIT license](LICENSE) and [branding policy](TRADEMARK.md) remain in the repository.
