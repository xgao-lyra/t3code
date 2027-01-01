# Harbor Code Fork Maintenance

This document records the compatibility and maintenance boundaries for the `harbor` branch so future changes and upstream syncs do not break privacy guarantees or direct client compatibility.

## Core decision: treat the wire contract as upstream-owned

Harbor Code customizes the Mac app, web UI, privacy controls, and server internals, while keeping the **local HTTP/WebSocket wire protocol compatible with upstream T3 Code**.

Keeping that boundary gives us two benefits:
1. Merging `upstream/main` into `harbor` stays low-conflict.
2. Direct LAN clients—including the upstream App Store T3 Code mobile app if someone chooses to pair it over Wi-Fi—continue to work against a Harbor Code server without custom mobile patches.

## What can change freely

- **`apps/web/` and `harbor/`**: UI, branding, settings screens, layouts, the Mac WebKit shell, and launchers. Native mobile clients do not load the web bundle.
- **`apps/server/` internals**: Provider drivers and auth fixes, agent/worktree behavior, local persistence internals, telemetry/analytics removal, and outbound domain blocking ([apps/server/src/outboundHttp.ts](../apps/server/src/outboundHttp.ts)).
- **Disabling optional features cleanly**:
  - Omit optional flags from `capabilities` in [apps/server/src/environment/ServerEnvironment.ts](../apps/server/src/environment/ServerEnvironment.ts) (as Harbor does for `agentFeedback`, `triage`, `otlpEndpointCheck`, `npmReleaseLookup`, and `mcpHostedApproval`). Upstream clients check `capabilities.*` and hide unsupported features.
  - Enforce machine-level restrictions in [apps/server/src/policy/ManagedPolicy.ts](../apps/server/src/policy/ManagedPolicy.ts) (`connect: false`, `telemetry: false`, `updates: { mode: "off" }`).
- **Additive web-only endpoints or RPCs**: New RPC methods or HTTP routes only called by `apps/web` will be ignored by upstream mobile clients (they just will not render UI for those custom features).

## What must stay compatible with upstream

1. **Orchestration protocol version**: Upstream clients enforce an exact match (`serverProtocolVersion === ORCHESTRATION_PROTOCOL_VERSION`) in [packages/client-runtime/src/connection/compatibility.ts](../packages/client-runtime/src/connection/compatibility.ts). Never bump `ORCHESTRATION_PROTOCOL_VERSION` independently on `harbor`; only adopt upstream bumps when syncing.
2. **Existing wire contracts in [packages/contracts/src/](../packages/contracts/src/)**: Especially RPC methods and payloads (`rpc.ts`), environment descriptors (`environment.ts`), orchestration snapshots/events (`orchestrationV2.ts`), and HTTP endpoints (`environmentHttp.ts`).
   - Do not rename or remove required fields, change field types, or add new union/enum tags to existing server-to-client messages (Effect Schema decoders in upstream clients will reject them).
   - Do not add new required request fields to existing RPC methods.
3. **Direct pairing and non-browser auth**: Keep `/api/auth/...` pairing routes, `/ws` handshake, bearer token auth, and allowing missing `Origin` headers for non-browser clients in [apps/server/src/auth/EnvironmentAuth.ts](../apps/server/src/auth/EnvironmentAuth.ts).

## Structuring fork changes for painless merges

Follow these conventions when building larger Harbor-only features so `upstream/main` merges stay low-conflict:

- **Fork-owned modules + thin hooks**: Put new Harbor code in fork-owned directories (`harbor/`, `apps/web/src/harbor/`, `apps/server/src/harbor/`). Keep edits inside fast-moving upstream files (`ChatView.tsx`, sidebar components, `ws.ts`, `Orchestrator.ts`) to minimal 1–3 line imports/call sites so re-attaching them after an upstream refactor takes seconds.
- **Use subpath imports**: Upstream removed the `@t3tools/contracts` barrel and enforces namespace subpath imports for Effect packages (`effect/http/HttpRouter`, `effect/cli/Command`, `effect/process/ChildProcessSpawner`, etc.). Always import from `@t3tools/contracts/<module>` and `effect/<pkg>/<Module>` in Harbor-owned modules and fork edits so merges and `effect-tsgo vp check` stay clean.
- **Gate over delete**: Avoid deleting large blocks inside upstream files—every upstream fix inside a deleted block creates a merge conflict. Prefer early returns, `ManagedPolicy.ts` flags, `ServerEnvironment.ts` capability flags, or swapping a component at a single entry point.
- **Merge, never rebase `harbor`**: Keep `main` strictly mirroring `upstream/main` (via `Sync Upstream.command`) and bring upstream changes into `harbor` with merge commits (`git merge upstream/main`). Merging resolves each conflict once; rebasing a long-lived fork replays conflicts across every feature commit.
- **Topic-scoped commits**: Keep each Harbor feature or fix in its own clean commit so `git log main..harbor --no-merges` remains a clear manifest of fork customizations.

## Mobile access options and tradeoffs

- **Recommended for strict work/personal isolation — Safari + Add to Home Screen**: Serves directly from the Harbor Code Mac server over LAN. Zero T3/Clerk/Expo code, separate Home Screen icon, and always matches the server version.
- **Optional — Upstream App Store T3 Code app over direct LAN**:
  - Works over local Wi-Fi or Tailscale using the Mac's LAN address (`<ip>:39831`) and a pairing code from **Settings → Sharing & access** after enabling **Allow Private Network Access…**.
  - Prompts, files, and terminal output stay on LAN, and Harbor's `ManagedPolicy` (`connect: false`) refuses any attempt to link the work Mac to T3 Connect.
  - **Tradeoffs**: The App Store binary still compiles in Clerk init, Expo OTA update checks (`u.expo.dev`), and default-on Crash Reports (`expo-observe`) and Connection Traces (which annotate spans with `environment.id` and `environment.label`). If used, disable both under **Settings → About → Diagnostics**, and note that work and personal environments will share one app and local cache.
  - **Upstream drift**: Because the App Store app auto-updates, an upstream bump to `ORCHESTRATION_PROTOCOL_VERSION` or a breaking contract change will block connections (*"This client requires a newer server"*) until `upstream/main` is merged into `harbor` and Harbor Code is rebuilt.
- **Separate native iOS build**: If a dedicated native work app is needed later, build [apps/mobile/](../apps/mobile/) with a separate bundle ID, no T3 cloud env vars (which disables Clerk, relay, Observe, and tracing), and `updates` disabled in [apps/mobile/app.config.ts](../apps/mobile/app.config.ts).

## Upstream sync checklist

Aim to sync every **1–2 weeks** (small diffs merge cleanly and keep wire compatibility aligned with the App Store mobile app). In addition to the steps in [README.md](../README.md):

1. Run `Sync Upstream.command` to fast-forward `main` to `upstream/main`, then merge `upstream/main` into `harbor` (do not rebase `harbor` or cherry-pick partial protocol changes, so `packages/contracts` and `ORCHESTRATION_PROTOCOL_VERSION` move together with upstream).
2. Audit the incoming diff **including clean auto-merges** for new outbound network destinations, telemetry/analytics hooks, cloud/relay entry points, or self-update paths. Clean auto-merges can silently add UI or startup hooks (e.g., new sections in `SettingsPanels.tsx`, `appInit.tsx` startup calls, or new methods on `AnalyticsService` / capabilities in `ServerEnvironment.ts`).
3. Re-check `ManagedPolicy.ts`, `ServerEnvironment.ts` capabilities (omitting `agentFeedback`, `triage`, `otlpEndpointCheck`, `npmReleaseLookup`, `mcpHostedApproval`, `telemetryTiers`, `cloudMintKeyManifests`, `connectSessionRenewal`), `server.ts` route layers (keep `CloudConnectRenewal`/`AccountSignIn` omitted so `ConnectRenewal` uses its refusing default), `AnalyticsService.ts` no-op layer, `outboundHttp.ts`, and `AuthorizedClientsSettings.tsx` direct-only pairing links against any newly added cloud/telemetry features.
4. Resolve `apps/web/src/i18n/translations/*.json` conflicts with a 3-way semantic JSON merge (`theirs` + Harbor additions/overrides from `ours` vs `base`), then run `(cd apps/web && vp run i18n:generate)` and verify with `(cd apps/web && vp exec gt generate --check)`.
5. Run privacy/pairing checks (including `outboundHttp.test.ts`, `AnalyticsService.test.ts`, `HealthTelemetry.test.ts`, `McpOAuth.test.ts`, `hostedPairing.test.ts`, `runtime.test.ts`), run `effect-tsgo vp check` on all resolved and `harbor/` files (`vp run check` fails in a `./harbor/build` checkout because `@t3tools/marketing` is intentionally omitted), then rebuild with `./harbor/build` (removing cached `.harbor-tools/node` first if `package.json` `engines.node` bumped) and `./harbor/desktop/build`, and replace the installed `Harbor Code.app`.
