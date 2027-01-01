# Harbor Code Upstream Sync Log

Traceable history of merges from `upstream/main` (`pingdotgg/t3code`) into `harbor`.

## 2026-12-31

- **Upstream range:** `de9b023..12f0da8` (982 commits; cumulative since `harbor` `81d5873`: `0fb9466..12f0da8`, 5,029 commits; `ORCHESTRATION_PROTOCOL_VERSION` unchanged at `2`; Node unchanged at `26.15.1`)
- **Rollback tag:** `harbor-pre-sync-20261231-1723` (at `81d5873`)
- **Sync branch:** `harbor-sync-20261231` (built on `harbor-sync-20261228`; merge commit `6522afc`)
- **Conflicts (17 files: 6 code/doc + 11 i18n catalogs):**
  - `README.md`: kept Harbor's `README.md`.
  - `apps/web/src/appInit.tsx`: adopted upstream's `startAgentOpenedPreviews((host) => ...)` predicate while keeping `startGitHubStarPromptSync()`, `startTelemetry()`, and `startClientErrorReporting()` excluded.
  - `apps/web/src/components/ChatView.tsx`: adopted upstream's `...codexCliItems` banner items while keeping `...feedbackBannerItems` excluded.
  - `apps/web/src/connection/platform.ts`: added `signIn: Effect.succeedNone` to Harbor's disabled `CloudSession` capability while keeping managed relay imports/wakeups/Clerk token reads excluded.
  - `apps/web/src/routes/pair.tsx`: adopted upstream's guest preload redirect-loop fix while keeping `hosted-pairing` excluded.
  - `packages/shared/src/threadLinks.test.ts`: adopted upstream's escaped-period and non-ASCII punctuation thread link test cases using Harbor's `http://127.0.0.1:39831` origin.
  - `apps/web/src/i18n/translations/*.json` (11 locales): resolved via 3-way semantic JSON merge followed by `(cd apps/web && vp run i18n:generate)` and verified with `gt generate --check`.
- **Privacy audit summary:**
  - Removed upstream's newly added T3 Connect outage renewal path from Harbor's server wiring (`connectSessionRenewal` omitted from `apps/server/src/environment/ServerEnvironment.ts`; `CloudConnectRenewal.layer` and `AccountSignIn.layer` omitted from `apps/server/src/server.ts`, falling back to `ConnectRenewal`'s built-in refusing default without Clerk JWKS or relay `/health` calls).
  - Audited `AnalyticsService.ts` (read-coalescing inside `make` only; Harbor's no-op `AnalyticsService.layer` unchanged), `outboundHttp.ts` (simplified CA/HTTP1 helpers; Harbor's blocked domain proxy intact), `ManagedPolicy.ts` (unchanged), and `SettingsPanels.tsx` (no telemetry UI re-introduced).
  - Verified no `pk_live_`, `phc_`, `ingest.t3.codes`, `t3coderelay.com`, or `t3code.cloud` strings in `apps/server/dist/bin.mjs` or `apps/server/dist/client/index.html`.
- **Verification & build:**
  - `effect-tsgo vp check` on all resolved and `harbor/` files: 0 warnings, 0 lint errors, 0 type errors.
  - 22 server, web, and shared privacy, pairing, policy, ACP, `threadLinks`, and Review Dashboard test suites (198 tests): all passed.
  - `apps/web` `gt generate --check`: up to date.
  - `./harbor/build` & `./harbor/desktop/build` (codesign `--verify --strict` + packaged server startup handshake): succeeded.

## 2026-12-28

- **Upstream range:** `0fb9466..de9b023` (4,047 commits; `ORCHESTRATION_PROTOCOL_VERSION` unchanged at `2`)
- **Rollback tag:** `harbor-pre-sync-20261228-0801` (at `81d5873`)
- **Sync branch:** `harbor-sync-20261228` (merge commit `269ad89`)
- **Conflicts (46 files: 35 code/doc + 11 i18n catalogs):**
  - *`@t3tools/contracts` barrel removal & Effect subpath namespace imports* (`McpOAuth.ts`, `mcpOAuthHttp.ts`, `cli/config.ts`, `cli/connect.test.ts`, `ws.ts`, `ChatView.tsx`, `FeedbackRequestCard.tsx`, `WelcomePage.tsx`, plus Harbor's `ReviewDashboardHttp.ts`, `ReviewDashboardService.ts`, `ReviewDashboardGithub.ts`, `ReviewDashboardPage.tsx`): migrated all imports to `@t3tools/contracts/<module>` and `effect/<pkg>/<Module>`. Also updated `ReviewDashboardService.ts` for upstream's 1-argument `ProviderSessionRuntimeRepository.upsert` (now ignores conflicts by default).
  - *Tiered telemetry v2 & client error reporting* (`AnalyticsService.ts`, `AnalyticsService.test.ts`, `ServerEnvironment.ts`, `appInit.tsx`, `cloud/publicConfig.ts`, `connection/platform.ts`, `lib/runtime.ts`, `lib/runtime.test.ts`, `SettingsPanels.tsx`, `WelcomePage.tsx`): expanded Harbor's no-op `AnalyticsService.layer` with `status`, `statusChanges`, `recordError`, `setTier`, `watchOwners`; omitted `telemetryTiers` and `cloudMintKeyManifests` capabilities; kept `startTelemetry()` and `startClientErrorReporting()` out of `appInit.tsx`; removed the auto-merged `<TelemetrySettings />` section from `SettingsPanels.tsx`; exported safe `"off"`/`[]` stubs from `cloud/publicConfig.ts` for type compatibility; preserved `resolveDesktopPrimaryBearerToken` in `connection/platform.ts` without `analyticsDevice`.
  - *Pairing URL helper relocation* (`pairingUrls.ts`, `pairingUrls.test.ts`, `AuthorizedClientsSettings.tsx`, `ConnectionsSettings.logic.ts`, `hostedPairing.ts`, `hostedPairing.test.ts`): removed deleted `pairingUrls*` files (moved upstream to `@t3tools/client-runtime/environment-access`), kept direct-only pairing links in `AuthorizedClientsSettings.tsx` by passing `hostedHttpsApp: "unknown"` to `pairingShareOptions` and using `resolveDirectPairingUrl`.
  - *CLI & startup updates* (`binCli.ts`, `cli/config.ts`, `cli/config.test.ts`, `cliCompileCache.ts`, `apps/server/vite.config.ts`): adopted `usage` CLI command, `trustSystemCertificates()`, clean `SIGTERM` teardown, `loopbackByDefault`, XDG absolute-path check with `"harbor-code"` cache dir, and `readServerAssets` for `.raw.*` packing; kept Harbor's loopback-by-default host policy, omitted cloud/feedback/update CLI commands, and kept `repoEnv` excluded from `apps/server/vite.config.ts`.
  - *Upstream Antigravity Enterprise sign-in & branding/routing* (`AntigravityAcpSupport.ts`, `AntigravityAcpSupport.test.ts`, `AcpSessionRuntime.ts`, `T3Wordmark.tsx`, `SidebarChrome.tsx`, `mainAppLocation.ts`, `main.tsx`, `README.md`, `useComposerSend.ts`): aligned with upstream's `authMethodId` negotiator while keeping Harbor's stricter `oauth-personal` check and mock-agent integration test; kept Harbor's sailboat wordmark, disabled Codex `/feedback` toast, `README.md`, and combined `/review-dashboard` + `/wrapped` utility routes.
  - *i18n catalogs* (`apps/web/src/i18n/translations/*.json`, 11 locales): resolved via 3-way semantic JSON merge (`theirs` + 57 Harbor overrides/additions) followed by `(cd apps/web && vp run i18n:generate)` and verified with `gt generate --check`.
- **Privacy audit summary:**
  - Verified no new T3 domains (`t3.codes`, `t3.tools`, `t3coderelay.com`, `t3code.cloud`, etc.) or build-time cloud/telemetry secrets (`pk_live_`, `phc_`, `ingest.t3.codes`) in `apps/server/dist/bin.mjs` or `apps/server/dist/client/index.html`.
  - Verified `HealthTelemetry.ts` only records via `AnalyticsService.record` at tier `full` (permanently `"off"` in Harbor's no-op `AnalyticsService.layer`).
  - Verified `CloudMintKeys.ts` is unreachable with `ManagedPolicy` `connect: false`, `hasCloudPublicConfig = false`, `CloudCliTokenManager.layer` disabled, and `cloudMintKeyManifests` omitted from `ServerEnvironment`.
  - Verified `WrappedService.ts` and `apps/web/src/components/wrapped/` are purely local SQLite reads with zero outbound network calls.
  - Verified `ManagedPolicy.ts` `resolveRemotePolicy` is only invoked when an installed machine policy explicitly specifies `remote`, and Harbor's forced `connect: false`, `telemetry: false`, `updates: { mode: "off" }`, and locked `agentFeedback: off` wrapper remains intact.
- **Verification & build:**
  - `effect-tsgo vp check` on all 46 resolved/Harbor files: 0 warnings, 0 lint errors, 0 type errors.
  - 19 server & web privacy, pairing, policy, ACP, and Review Dashboard test files (168 tests): all passed.
  - `apps/web` `gt generate --check`: up to date.
  - `./harbor/build` (Node bumped `26.14.0` → `26.15.1`): succeeded.
  - `./harbor/desktop/build` (codesign `--verify --strict` + packaged server startup handshake): succeeded.
