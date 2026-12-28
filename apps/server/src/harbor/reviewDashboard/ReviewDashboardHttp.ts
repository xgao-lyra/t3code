import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as ReviewDashboardService from "./ReviewDashboardService.ts";
import { isReviewDashboardError } from "./ReviewDashboardTypes.ts";

const NO_STORE = { "cache-control": "no-store" };

const jsonResponse = (body: unknown, status = 200) =>
  HttpServerResponse.jsonUnsafe(body, { status, headers: NO_STORE });

const requireScope = Effect.fn("ReviewDashboardHttp.requireScope")(function* (
  scope: typeof AuthOrchestrationReadScope | typeof AuthOrchestrationOperateScope,
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const session = yield* auth.authenticateHttpRequest(request).pipe(Effect.option);
  if (session._tag === "None") {
    return jsonResponse({ error: "unauthorized" }, 401);
  }
  if (!session.value.scopes.includes(scope)) {
    return jsonResponse({ error: "scope_required", scope }, 403);
  }
  return null;
});

const readBodyJson = Effect.fn("ReviewDashboardHttp.readBodyJson")(function* <A>(
  schema: Schema.Decoder<A, never>,
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const raw = yield* request.json.pipe(Effect.orElseSucceed(() => null));
  const decoded = yield* Schema.decodeEffect(schema)(raw).pipe(Effect.option);
  return decoded._tag === "Some" ? decoded.value : null;
});

const handleServiceResult = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.map((data) => jsonResponse(data, 200)),
    Effect.catch((error) =>
      Effect.succeed(
        isReviewDashboardError(error)
          ? jsonResponse({ error: error.message, operation: error.operation }, error.status)
          : jsonResponse({ error: "internal_error" }, 500),
      ),
    ),
  );

const SettingsBody = Schema.Struct({
  autoRunEnabled: Schema.optional(Schema.Boolean),
  autoActEnabled: Schema.optional(Schema.Boolean),
  maxConcurrency: Schema.optional(Schema.Number),
  starredAuthors: Schema.optional(Schema.Array(Schema.String)),
});

const KeyBody = Schema.Struct({
  key: Schema.String,
});

const OptionalKeyBody = Schema.Struct({
  key: Schema.optional(Schema.String),
});

const WatchBody = Schema.Struct({
  key: Schema.String,
  enabled: Schema.Boolean,
});

const SkipBody = Schema.Struct({
  key: Schema.String,
  skipped: Schema.Boolean,
});

const PostCommentsBody = Schema.Struct({
  key: Schema.String,
  commentIds: Schema.Array(Schema.String),
  summaryBody: Schema.optional(Schema.String),
  editedBodies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
});

const ApproveBody = Schema.Struct({
  key: Schema.String,
  body: Schema.optional(Schema.String),
});

const ThreadActionBody = Schema.Struct({
  key: Schema.String,
  actionId: Schema.String,
  replyBody: Schema.optional(Schema.String),
});

const ResolveThreadBody = Schema.Struct({
  key: Schema.String,
  threadId: Schema.String,
});

const MarkReadBody = Schema.Struct({
  key: Schema.String,
  signature: Schema.NullOr(Schema.String),
});

const getSnapshotRoute = HttpRouter.add(
  "GET",
  "/api/harbor/reviews",
  Effect.gen(function* () {
    const denied = yield* requireScope(AuthOrchestrationReadScope);
    if (denied !== null) return denied;
    const service = yield* ReviewDashboardService.ReviewDashboardService;
    return yield* handleServiceResult(service.getSnapshot());
  }),
);

const activityRoute = HttpRouter.add(
  "POST",
  "/api/harbor/reviews/activity",
  Effect.gen(function* () {
    const denied = yield* requireScope(AuthOrchestrationReadScope);
    if (denied !== null) return denied;
    const body = yield* readBodyJson(KeyBody);
    if (body === null) return jsonResponse({ error: "invalid_body" }, 400);
    const service = yield* ReviewDashboardService.ReviewDashboardService;
    return yield* handleServiceResult(service.getActivity(body.key));
  }),
);

const syncRoute = HttpRouter.add(
  "POST",
  "/api/harbor/reviews/sync",
  Effect.gen(function* () {
    const denied = yield* requireScope(AuthOrchestrationOperateScope);
    if (denied !== null) return denied;
    const service = yield* ReviewDashboardService.ReviewDashboardService;
    return yield* handleServiceResult(service.syncQueue());
  }),
);

const settingsRoute = HttpRouter.add(
  "POST",
  "/api/harbor/reviews/settings",
  Effect.gen(function* () {
    const denied = yield* requireScope(AuthOrchestrationOperateScope);
    if (denied !== null) return denied;
    const body = yield* readBodyJson(SettingsBody);
    if (body === null) return jsonResponse({ error: "invalid_body" }, 400);
    const service = yield* ReviewDashboardService.ReviewDashboardService;
    return yield* handleServiceResult(service.updateSettings(body));
  }),
);

const runReviewRoute = HttpRouter.add(
  "POST",
  "/api/harbor/reviews/run",
  Effect.gen(function* () {
    const denied = yield* requireScope(AuthOrchestrationOperateScope);
    if (denied !== null) return denied;
    const body = yield* readBodyJson(KeyBody);
    if (body === null) return jsonResponse({ error: "invalid_body" }, 400);
    const service = yield* ReviewDashboardService.ReviewDashboardService;
    return yield* handleServiceResult(service.triggerReview(body));
  }),
);

const cancelReviewRoute = HttpRouter.add(
  "POST",
  "/api/harbor/reviews/cancel",
  Effect.gen(function* () {
    const denied = yield* requireScope(AuthOrchestrationOperateScope);
    if (denied !== null) return denied;
    const body = yield* readBodyJson(OptionalKeyBody);
    const service = yield* ReviewDashboardService.ReviewDashboardService;
    return yield* handleServiceResult(service.cancelReview(body ?? undefined));
  }),
);

const skipAutoReviewRoute = HttpRouter.add(
  "POST",
  "/api/harbor/reviews/skip",
  Effect.gen(function* () {
    const denied = yield* requireScope(AuthOrchestrationOperateScope);
    if (denied !== null) return denied;
    const body = yield* readBodyJson(SkipBody);
    if (body === null) return jsonResponse({ error: "invalid_body" }, 400);
    const service = yield* ReviewDashboardService.ReviewDashboardService;
    return yield* handleServiceResult(service.setSkipAutoReview(body));
  }),
);

const watchRoute = HttpRouter.add(
  "POST",
  "/api/harbor/reviews/watch",
  Effect.gen(function* () {
    const denied = yield* requireScope(AuthOrchestrationOperateScope);
    if (denied !== null) return denied;
    const body = yield* readBodyJson(WatchBody);
    if (body === null) return jsonResponse({ error: "invalid_body" }, 400);
    const service = yield* ReviewDashboardService.ReviewDashboardService;
    return yield* handleServiceResult(service.toggleWatch(body));
  }),
);

const checkWatchedRoute = HttpRouter.add(
  "POST",
  "/api/harbor/reviews/check-watched",
  Effect.gen(function* () {
    const denied = yield* requireScope(AuthOrchestrationOperateScope);
    if (denied !== null) return denied;
    const body = yield* readBodyJson(OptionalKeyBody);
    const service = yield* ReviewDashboardService.ReviewDashboardService;
    return yield* handleServiceResult(service.checkWatchedNow(body ?? undefined));
  }),
);

const postCommentsRoute = HttpRouter.add(
  "POST",
  "/api/harbor/reviews/post-comments",
  Effect.gen(function* () {
    const denied = yield* requireScope(AuthOrchestrationOperateScope);
    if (denied !== null) return denied;
    const body = yield* readBodyJson(PostCommentsBody);
    if (body === null) return jsonResponse({ error: "invalid_body" }, 400);
    const service = yield* ReviewDashboardService.ReviewDashboardService;
    return yield* handleServiceResult(service.postDraftComments(body));
  }),
);

const approveRoute = HttpRouter.add(
  "POST",
  "/api/harbor/reviews/approve",
  Effect.gen(function* () {
    const denied = yield* requireScope(AuthOrchestrationOperateScope);
    if (denied !== null) return denied;
    const body = yield* readBodyJson(ApproveBody);
    if (body === null) return jsonResponse({ error: "invalid_body" }, 400);
    const service = yield* ReviewDashboardService.ReviewDashboardService;
    return yield* handleServiceResult(service.approvePr(body));
  }),
);

const threadActionRoute = HttpRouter.add(
  "POST",
  "/api/harbor/reviews/thread-action",
  Effect.gen(function* () {
    const denied = yield* requireScope(AuthOrchestrationOperateScope);
    if (denied !== null) return denied;
    const body = yield* readBodyJson(ThreadActionBody);
    if (body === null) return jsonResponse({ error: "invalid_body" }, 400);
    const service = yield* ReviewDashboardService.ReviewDashboardService;
    return yield* handleServiceResult(service.executeThreadAction(body));
  }),
);

const resolveThreadRoute = HttpRouter.add(
  "POST",
  "/api/harbor/reviews/resolve-thread",
  Effect.gen(function* () {
    const denied = yield* requireScope(AuthOrchestrationOperateScope);
    if (denied !== null) return denied;
    const body = yield* readBodyJson(ResolveThreadBody);
    if (body === null) return jsonResponse({ error: "invalid_body" }, 400);
    const service = yield* ReviewDashboardService.ReviewDashboardService;
    return yield* handleServiceResult(service.resolveViewerThread(body));
  }),
);

const continueReviewRoute = HttpRouter.add(
  "POST",
  "/api/harbor/reviews/continue",
  Effect.gen(function* () {
    const denied = yield* requireScope(AuthOrchestrationOperateScope);
    if (denied !== null) return denied;
    const body = yield* readBodyJson(KeyBody);
    if (body === null) return jsonResponse({ error: "invalid_body" }, 400);
    const service = yield* ReviewDashboardService.ReviewDashboardService;
    return yield* handleServiceResult(service.continueReviewSession(body));
  }),
);

const mergeRoute = HttpRouter.add(
  "POST",
  "/api/harbor/reviews/merge",
  Effect.gen(function* () {
    const denied = yield* requireScope(AuthOrchestrationOperateScope);
    if (denied !== null) return denied;
    const body = yield* readBodyJson(KeyBody);
    if (body === null) return jsonResponse({ error: "invalid_body" }, 400);
    const service = yield* ReviewDashboardService.ReviewDashboardService;
    return yield* handleServiceResult(service.mergePr(body));
  }),
);

const closeRoute = HttpRouter.add(
  "POST",
  "/api/harbor/reviews/close",
  Effect.gen(function* () {
    const denied = yield* requireScope(AuthOrchestrationOperateScope);
    if (denied !== null) return denied;
    const body = yield* readBodyJson(KeyBody);
    if (body === null) return jsonResponse({ error: "invalid_body" }, 400);
    const service = yield* ReviewDashboardService.ReviewDashboardService;
    return yield* handleServiceResult(service.closePr(body));
  }),
);

const markReadRoute = HttpRouter.add(
  "POST",
  "/api/harbor/reviews/read",
  Effect.gen(function* () {
    const denied = yield* requireScope(AuthOrchestrationOperateScope);
    if (denied !== null) return denied;
    const body = yield* readBodyJson(MarkReadBody);
    if (body === null) return jsonResponse({ error: "invalid_body" }, 400);
    const service = yield* ReviewDashboardService.ReviewDashboardService;
    return yield* handleServiceResult(service.markRead(body));
  }),
);

export const layer = Layer.mergeAll(
  getSnapshotRoute,
  activityRoute,
  syncRoute,
  settingsRoute,
  runReviewRoute,
  cancelReviewRoute,
  skipAutoReviewRoute,
  watchRoute,
  checkWatchedRoute,
  postCommentsRoute,
  approveRoute,
  mergeRoute,
  closeRoute,
  markReadRoute,
  threadActionRoute,
  resolveThreadRoute,
  continueReviewRoute,
);
