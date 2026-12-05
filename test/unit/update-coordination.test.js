"use strict";

const assert = require("assert");
const { describe, it } = require("node:test");

const {
  DownloadRegistry,
  OperationRegistry,
  RolloutDecisionStore,
  computeRetryDelay,
  createMemoryStorage,
  isRecoverableError,
  repairPackageHistory,
  withRetry
} = require("../../update-coordination");

const deploymentKey = "deployment-key";
const packageHash = "hash-1";
const remotePackage = { packageHash, downloadUrl: "https://example/pkg.zip" };

describe("RolloutDecisionStore", () => {
  it("allows a package on first encounter and remembers the verdict", async () => {
    const store = new RolloutDecisionStore(createMemoryStorage());
    const first = await store.evaluate(deploymentKey, remotePackage);
    assert.strictEqual(first, remotePackage);

    const again = await store.evaluate(deploymentKey, { ...remotePackage });
    assert.strictEqual(again.packageHash, packageHash);
  });

  it("keeps an excluded device excluded when a later response flips to included", async () => {
    const store = new RolloutDecisionStore(createMemoryStorage());

    // First check says the device is outside the canary roll-out.
    assert.strictEqual(await store.evaluate(deploymentKey, null), null);

    // A retried/flipped response must not leak the package to the unselected device.
    assert.strictEqual(await store.evaluate(deploymentKey, remotePackage), null);
  });

  it("does not let retries reverse an explicit package exclusion", async () => {
    const storage = createMemoryStorage();
    // Simulate an exclusion verdict already persisted for this package.
    await storage.setItem(
      `rollout:${deploymentKey}:${packageHash}`,
      JSON.stringify({ allowed: false, recordedAt: Date.now() })
    );
    const store = new RolloutDecisionStore(storage);

    assert.strictEqual(await store.evaluate(deploymentKey, remotePackage), null);
  });

  it("keeps deployments isolated from each other", async () => {
    const store = new RolloutDecisionStore(createMemoryStorage());
    assert.strictEqual(await store.evaluate("A", null), null);
    assert.strictEqual(await store.evaluate("B", remotePackage), remotePackage);
  });
});

describe("retry with jitter", () => {
  it("classifies transport and 5xx/408/429 errors as recoverable", () => {
    assert.strictEqual(isRecoverableError(new Error("network down")), true);
    assert.strictEqual(isRecoverableError({ statusCode: 503 }), true);
    assert.strictEqual(isRecoverableError({ statusCode: 408 }), true);
    assert.strictEqual(isRecoverableError({ statusCode: 429 }), true);
    assert.strictEqual(isRecoverableError({ statusCode: 404 }), false);
    assert.strictEqual(isRecoverableError({ statusCode: 403 }), false);
  });

  it("produces exponentially growing, jitter-spread delays within bounds", () => {
    const options = { delayBeforeRetry: 1000, maxRetryDelayInterval: 30000, jitterRatio: 0.25 };
    for (let attempt = 0; attempt < 5; attempt++) {
      const delay = computeRetryDelay(attempt, options);
      const base = Math.min(1000 * Math.pow(2, attempt), 30000);
      assert.ok(delay >= base, `attempt ${attempt} should not be below the back-off base`);
      assert.ok(delay <= base * 1.25, `attempt ${attempt} should stay within the jitter spread`);
    }
  });

  it("does not delay mandatory (zero base delay) operations", () => {
    const delay = computeRetryDelay(0, { delayBeforeRetry: 0, maxRetryDelayInterval: 0, jitterRatio: 0.25 });
    assert.strictEqual(delay, 0);
  });

  it("retries recoverable failures and eventually resolves", async () => {
    let calls = 0;
    const result = await withRetry(
      async () => {
        calls += 1;
        if (calls < 3) {
          const error = new Error("timeout");
          error.statusCode = 502;
          throw error;
        }
        return "ok";
      },
      { maxRetryAttempts: 3, delayBeforeRetry: 1, maxRetryDelayInterval: 2, jitterRatio: 0.1 }
    );

    assert.strictEqual(result, "ok");
    assert.strictEqual(calls, 3);
  });

  it("fails fast on non-recoverable errors", async () => {
    let calls = 0;
    await assert.rejects(
      () =>
        withRetry(
          async () => {
            calls += 1;
            const error = new Error("not found");
            error.statusCode = 404;
            throw error;
          },
          { maxRetryAttempts: 3, delayBeforeRetry: 1 }
        ),
      /not found/
    );
    assert.strictEqual(calls, 1);
  });
});

describe("OperationRegistry", () => {
  it("coalesces concurrent operations sharing a key", async () => {
    const registry = new OperationRegistry();
    let invocations = 0;
    const operation = () =>
      new Promise((resolve) => {
        invocations += 1;
        setTimeout(() => resolve("done"), 5);
      });

    const [first, second, third] = await Promise.all([
      registry.run("check:key", operation),
      registry.run("check:key", operation),
      registry.run("check:key", operation)
    ]);

    assert.strictEqual(invocations, 1);
    assert.strictEqual(first, "done");
    assert.strictEqual(second, "done");
    assert.strictEqual(third, "done");
    assert.strictEqual(registry.isInProgress("check:key"), false);
  });
});

describe("DownloadRegistry", () => {
  it("enqueues each package hash only once and joins later callers", async () => {
    const registry = new DownloadRegistry();
    let starts = 0;
    const start = () =>
      new Promise((resolve) => {
        starts += 1;
        setTimeout(() => resolve({ packageHash }), 5);
      });

    const results = await Promise.all([
      registry.download(packageHash, { start }),
      registry.download(packageHash, { start }),
      registry.download(packageHash, { start })
    ]);

    assert.strictEqual(starts, 1);
    assert.deepStrictEqual(results, [{ packageHash }, { packageHash }, { packageHash }]);
    assert.strictEqual(registry.isDownloading(packageHash), false);
  });

  it("lets a mandatory download supersede optional in-flight downloads", async () => {
    const registry = new DownloadRegistry();
    let optionalStarted = false;
    const optional = registry.download("optional-hash", {
      isMandatory: false,
      start: () =>
        new Promise(() => {
          optionalStarted = true;
        })
    });

    assert.deepStrictEqual(registry.activeHashes, ["optional-hash"]);
    const superseded = registry.prioritize("mandatory-hash");
    assert.deepStrictEqual(superseded, ["optional-hash"]);

    await assert.rejects(optional, /superseded by mandatory update/);
    assert.strictEqual(optionalStarted, false);

    let mandatoryStarts = 0;
    const mandatory = await registry.download("mandatory-hash", {
      isMandatory: true,
      start: () => {
        mandatoryStarts += 1;
        return Promise.resolve("installed");
      }
    });
    assert.strictEqual(mandatory, "installed");
    assert.strictEqual(mandatoryStarts, 1);
  });
});

describe("repairPackageHistory", () => {
  it("drops only the malformed tail and keeps the valid prefix", () => {
    const history = [
      { packageHash: "h1" },
      { packageHash: "h2" },
      { packageHash: "" },
      { packageHash: "h4" }
    ];

    const repaired = repairPackageHistory(history);
    assert.deepStrictEqual(repaired, [{ packageHash: "h1" }, { packageHash: "h2" }]);
  });

  it("returns an empty list for non-array or all-malformed input", () => {
    assert.deepStrictEqual(repairPackageHistory(null), []);
    assert.deepStrictEqual(repairPackageHistory([{ nope: 1 }]), []);
  });

  it("validates any required fields supplied by the caller", () => {
    const history = [{ packageHash: "h1", label: "v1" }, { packageHash: "h2" }];
    assert.deepStrictEqual(repairPackageHistory(history, ["packageHash", "label"]), [
      { packageHash: "h1", label: "v1" }
    ]);
  });
});
