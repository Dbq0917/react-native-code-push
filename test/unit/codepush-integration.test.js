"use strict";

const assert = require("assert");
const { test } = require("node:test");
const Module = require("module");
const path = require("path");

const repoRoot = path.resolve(__dirname, "..", "..");
const esbuild = require("/tmp/node_modules/esbuild");

function loadCodePush({ sdkResponses, nativeBridge, config }) {
  const queryCalls = [];

  class FakeAcquisitionSdk {
    constructor(httpRequester, configuration) {
      this.configuration = configuration;
    }

    queryUpdateWithCurrentPackage(queryPackage, callback) {
      queryCalls.push(queryPackage);
      const response = sdkResponses.shift();
      if (response instanceof Error) {
        callback(response, null);
      } else {
        callback(null, response);
      }
    }

    reportStatusDeploy(cb) {
      cb && cb(null);
    }

    reportStatusDownload(pkg, cb) {
      cb && cb(null);
    }
  }

  const fakeNativeBridge = {
    codePushInstallModeImmediate: 0,
    codePushInstallModeOnNextRestart: 1,
    codePushInstallModeOnNextResume: 2,
    codePushInstallModeOnNextSuspend: 3,
    codePushUpdateStateRunning: 0,
    codePushUpdateStatePending: 1,
    codePushUpdateStateLatest: 2,
    getConfiguration: async () => config || {
      appVersion: "1.0.0",
      clientUniqueId: "stable-device-id",
      deploymentKey: "dep-key",
      serverUrl: "https://example.test",
      packageHash: "binary-hash"
    },
    getUpdateMetadata: async () => null,
    isFailedUpdate: async () => false,
    isFirstRun: async () => false,
    notifyApplicationReady: async () => null,
    getNewStatusReport: async () => null,
    restartApp: () => {},
    disallow: () => {},
    allow: () => {},
    clearPendingRestart: () => {},
    clearUpdates: () => {},
    ...nativeBridge
  };

  const originalLoad = Module._load;
  const patchedLoad = function patchedLoad(request, parent, isMain) {
    if (request === "code-push/script/acquisition-sdk") {
      return { AcquisitionManager: FakeAcquisitionSdk };
    }
    if (request === "react-native") {
      return {
        AppState: { addEventListener: () => ({ remove: () => {} }) },
        Platform: { OS: "android" },
        NativeModules: { CodePush: fakeNativeBridge },
        NativeEventEmitter: class {
          addListener() {
            return { remove: () => {} };
          }
        }
      };
    }
    if (request === "hoist-non-react-statics") {
      return (target) => target;
    }
    return originalLoad.apply(this, arguments);
  };
  Module._load = patchedLoad;

  const source = esbuild.buildSync({
    entryPoints: [path.join(repoRoot, "CodePush.js")],
    bundle: true,
    write: false,
    format: "cjs",
    platform: "node",
    external: ["react-native", "hoist-non-react-statics", "code-push/script/acquisition-sdk"],
    loader: { ".js": "jsx" }
  }).outputFiles[0].text;

  const moduleObject = { exports: {} };
  const moduleInstance = new Module(path.join(repoRoot, "CodePush.js"), null);
  moduleInstance.filename = path.join(repoRoot, "CodePush.js");
  moduleInstance.paths = Module._nodeModulePaths(repoRoot);
  moduleInstance._compile(source, moduleInstance.filename);
  const compiledExports = moduleInstance.exports;

  compiledExports.AcquisitionSdk = FakeAcquisitionSdk;
  Module._load = originalLoad;

  return { CodePush: compiledExports, queryCalls: () => queryCalls };
}

test("a flipped update response cannot leak a package to an excluded device", async () => {
  const remote = {
    packageHash: "new-hash",
    downloadUrl: "https://example.test/pkg.zip",
    appVersion: "1.0.0"
  };
  const { CodePush } = loadCodePush({ sdkResponses: [null, remote] });

  assert.strictEqual(await CodePush.checkForUpdate(), null);
  // Same session, a retry that now returns the package must still be withheld.
  assert.strictEqual(await CodePush.checkForUpdate(), null);
});

test("an allowed package keeps flowing while excluded verdicts stay sticky", async () => {
  const remote = {
    packageHash: "allowed-hash",
    downloadUrl: "https://example.test/pkg.zip",
    appVersion: "1.0.0"
  };
  const { CodePush } = loadCodePush({ sdkResponses: [remote, remote] });

  const first = await CodePush.checkForUpdate();
  assert.strictEqual(first.packageHash, "allowed-hash");
  const second = await CodePush.checkForUpdate();
  assert.strictEqual(second.packageHash, "allowed-hash");
});

test("concurrent identical checks are coalesced into one request", async () => {
  const remote = {
    packageHash: "coalesced-hash",
    downloadUrl: "https://example.test/pkg.zip",
    appVersion: "1.0.0"
  };
  const { CodePush, queryCalls } = loadCodePush({
    sdkResponses: [
      new Promise((resolve) => setTimeout(() => resolve(remote), 5))
    ]
  });

  const [a, b, c] = await Promise.all([
    CodePush.checkForUpdate(),
    CodePush.checkForUpdate(),
    CodePush.checkForUpdate()
  ]);

  assert.strictEqual(queryCalls().length, 1);
  assert.strictEqual(a.packageHash, "coalesced-hash");
  assert.strictEqual(b.packageHash, "coalesced-hash");
  assert.strictEqual(c.packageHash, "coalesced-hash");
});

test("recoverable failures are retried before a successful response", async () => {
  const serverError = new Error("busy");
  serverError.statusCode = 503;
  const remote = {
    packageHash: "retry-hash",
    downloadUrl: "https://example.test/pkg.zip",
    appVersion: "1.0.0"
  };
  const { CodePush, queryCalls } = loadCodePush({ sdkResponses: [serverError, remote] });

  const result = await CodePush.checkForUpdate(null, null, {
    delayBeforeRetry: 1,
    maxRetryDelayInterval: 2,
    jitterRatio: 0
  });
  assert.strictEqual(result.packageHash, "retry-hash");
  assert.strictEqual(queryCalls().length, 2);
});

test("a non-recoverable response fails fast without retries", async () => {
  const notFound = new Error("not found");
  notFound.statusCode = 404;
  const { CodePush, queryCalls } = loadCodePush({ sdkResponses: [notFound] });

  await assert.rejects(() => CodePush.checkForUpdate(), /not found/);
  assert.strictEqual(queryCalls().length, 1);
});

test("a pending package is not downloaded twice", async () => {
  const remote = {
    packageHash: "pending-hash",
    downloadUrl: "https://example.test/pkg.zip",
    appVersion: "1.0.0"
  };
  let nativeDownloadCalls = 0;
  const { CodePush } = loadCodePush({
    sdkResponses: [remote],
    nativeBridge: {
      getUpdateMetadata: async (state) =>
        state === 1 ? { packageHash: "pending-hash", appVersion: "1.0.0" } : null,
      downloadUpdate: async () => {
        nativeDownloadCalls += 1;
        return { packageHash: "pending-hash" };
      }
    }
  });

  const remotePackage = await CodePush.checkForUpdate();
  const localPackage = await remotePackage.download();
  assert.strictEqual(localPackage.packageHash, "pending-hash");
  assert.strictEqual(nativeDownloadCalls, 0);
});
