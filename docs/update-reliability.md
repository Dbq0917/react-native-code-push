# Hot-update reliability guarantees

This document describes the safeguards added around canary (percentage-based)
roll-outs, interrupted downloads, duplicate scheduling and corrupted local state.
The behavior is shared by the JavaScript layer (`update-coordination.js`) and the
Android/iOS native runtimes.

## 1. Canary decisions are sticky

Roll-out membership is decided by the service from the device's stable
`clientUniqueId`. The first verdict for a `(deploymentKey, packageHash)` pair in
an app session is remembered by `RolloutDecisionStore`:

- A device told it is outside the roll-out keeps being excluded even if a later,
  retried response flips and returns the package.
- A device allowed for a specific package keeps receiving that package.
- Decisions are scoped per deployment key and default to the app session, so an
  explicit future roll-out expansion is still picked up on the next cold start
  instead of being permanently pinned.

This prevents unselected devices from pulling a package simply because an update
check was refreshed or retried.

## 2. Interrupted downloads resume instead of restarting

- Downloads are written to a per-package partial file
  (`download.zip.<packageHash>.partial` on Android/iOS).
- If the process is killed mid-transfer, the surviving partial file is reused on
  the next attempt through an HTTP `Range: bytes=<resumed>-` request.
- A server that ignores the range request (HTTP 200 instead of 206) causes the
  stale partial bytes to be truncated and the full body to be taken from zero.
- If the package folder is already complete (metadata plus a non-empty bundle),
  the install is resumed without re-downloading anything.

## 3. A package is scheduled at most once

- `OperationRegistry` coalesces concurrent update checks sharing a deployment key
  into a single in-flight request; callers join the same promise.
- `DownloadRegistry` allows only one download per package hash. Later callers
  join the in-flight promise and still receive progress through their own event
  subscriptions, so a second page cannot enqueue the same package or overwrite
  the first download's progress.
- The native Android and iOS modules additionally reject duplicate
  `downloadUpdate` calls for the same hash as a defense-in-depth measure.

## 4. Mandatory packages get priority

- A mandatory update supersedes optional in-flight downloads in
  `DownloadRegistry.prioritize`.
- On Android the active optional HTTP connection is disconnected so the
  mandatory transfer starts immediately; the optional partial file is retained
  for a later resume.
- Optional checks use jittered exponential back-off; mandatory work is never
  forced to wait behind the throttling window.

## 5. Retries are jittered and recoverable failures are bounded

`withRetry` retries only recoverable conditions (network errors and HTTP
408/429/5xx). Definitive responses such as 403/404 fail fast. Each retry waits
`delayBeforeRetry * 2^attempt`, capped by `maxRetryDelayInterval`, plus a
randomized jitter fraction so a fleet of devices does not retry in lock-step.

Defaults and the `updateCheckRetryOptions` shape:

| Option | Default | Meaning |
| --- | --- | --- |
| `maxRetryAttempts` | `3` | Retries after the initial attempt |
| `delayBeforeRetry` | `2000` ms | Base back-off |
| `maxRetryDelayInterval` | `30000` ms | Back-off ceiling |
| `jitterRatio` | `0.25` | Randomized spread as a fraction of the back-off |

## 6. Incomplete packages are never treated as finished

- A package folder counts as complete only when both its metadata file and a
  non-empty runnable bundle exist.
- On startup, a pending record pointing at an incomplete folder is discarded and
  the runtime falls back to the previous bundle instead of running a half
  downloaded update.
- A package downloaded and installed but not yet confirmed
  (`notifyApplicationReady` has not run) is never downloaded a second time.

## 7. Corrupted records lose only their bad tail

When a persisted JSON document is truncated or malformed:

- The well-formed prefix is salvaged and rewritten; only entries from the first
  unreadable one onward (the "bad tail") are dropped.
- A corrupt single pending record removes just that record.
- The rest of the update history (previous package pointer, failed updates,
  rollback info) is preserved rather than treating the whole history as absent.

## Tests

Pure logic and end-to-end JS wiring are covered by Node's built-in test runner:

```sh
npm run test:unit
```

The suite covers sticky roll-out verdicts, jittered retry, concurrent check
coalescing, single-flight downloads, mandatory preemption, pending-package
short-circuiting, and bad-tail history repair.
