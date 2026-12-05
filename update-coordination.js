"use strict";

const log = require("./logging");

const NO_UPDATE_PACKAGE_HASH = "__no_update__";

function sleep(delayInMs) {
  return new Promise((resolve) => setTimeout(resolve, delayInMs));
}

/*
 * A failure is considered recoverable when it is caused by transport/back-pressure
 * conditions rather than a definitive server answer. HTTP 408/429/5xx and errors
 * without a status code (e.g. network timeouts) qualify.
 */
function isRecoverableError(error) {
  if (!error) {
    return false;
  }

  if (typeof error.isRecoverable === "boolean") {
    return error.isRecoverable;
  }

  const statusCode = error.statusCode || error.status;
  if (typeof statusCode === "number") {
    return statusCode === 408 || statusCode === 429 || statusCode >= 500;
  }

  return true;
}

function normalizeRetryOptions(options) {
  return {
    maxRetryAttempts: 3,
    delayBeforeRetry: 2000,
    maxRetryDelayInterval: 30000,
    jitterRatio: 0.25,
    ...(options || {})
  };
}

/*
 * Exponential back-off with full jitter. The jitter spread grows together with
 * the back-off so that a fleet of devices retrying at the same instant does not
 * re-hit the service in lock-step. Mandatory (priority) operations pass a zero
 * base delay so they are never held back by the throttling window.
 */
function computeRetryDelay(attempt, options) {
  const settings = normalizeRetryOptions(options);
  const exponentialDelay = settings.delayBeforeRetry * Math.pow(2, attempt);
  const baseDelay = Math.min(exponentialDelay, settings.maxRetryDelayInterval);
  const jitter = baseDelay * settings.jitterRatio * Math.random();
  return baseDelay + jitter;
}

async function withRetry(operation, options) {
  const settings = normalizeRetryOptions(options);
  let attempt = 0;

  while (true) {
    try {
      return await operation(attempt);
    } catch (error) {
      attempt += 1;
      if (attempt > settings.maxRetryAttempts || !isRecoverableError(error)) {
        throw error;
      }

      const delay = computeRetryDelay(attempt - 1, settings);
      log(
        `Recoverable request failure (attempt ${attempt}/${settings.maxRetryAttempts}), retrying in ${Math.round(
          delay
        )}ms`
      );
      await sleep(delay);
    }
  }
}

function createMemoryStorage() {
  const values = new Map();

  return {
    async getItem(key) {
      return values.has(key) ? values.get(key) : null;
    },
    async setItem(key, value) {
      values.set(key, String(value));
    },
    async removeItem(key) {
      values.delete(key);
    },
    _values: values
  };
}

/*
 * Remembers the first roll-out verdict for a (deployment, package) pair within
 * the storage's lifetime. The default in-memory storage scopes decisions to the
 * app session: a flaky/replayed update check can therefore never flip a device
 * into or out of a canary roll-out, while an explicit future roll-out expansion
 * is still picked up on the next cold start.
 */
class RolloutDecisionStore {
  constructor(storage) {
    this._storage = storage || createMemoryStorage();
  }

  _storageKey(deploymentKey, packageHash) {
    return `rollout:${deploymentKey || "default"}:${packageHash || NO_UPDATE_PACKAGE_HASH}`;
  }

  async _getDecision(deploymentKey, packageHash) {
    const raw = await this._storage.getItem(this._storageKey(deploymentKey, packageHash));
    if (raw == null) {
      return undefined;
    }

    try {
      const parsed = JSON.parse(raw);
      return typeof parsed.allowed === "boolean" ? parsed.allowed : undefined;
    } catch (error) {
      log("Ignoring unreadable roll-out decision record.");
      return undefined;
    }
  }

  async _recordDecision(deploymentKey, packageHash, allowed) {
    const existing = await this._getDecision(deploymentKey, packageHash);
    if (existing !== undefined) {
      return existing;
    }

    await this._storage.setItem(
      this._storageKey(deploymentKey, packageHash),
      JSON.stringify({ allowed, recordedAt: Date.now() })
    );
    return allowed;
  }

  /*
   * Returns the remote package when the device is allowed to take it, and null
   * when a sticky decision excludes it. A null/empty response records that the
   * device is currently outside the roll-out so that a later flipped response
   * cannot leak the package.
   */
  async evaluate(deploymentKey, remotePackage) {
    if (!remotePackage || !remotePackage.packageHash) {
      await this._recordDecision(deploymentKey, NO_UPDATE_PACKAGE_HASH, false);
      return null;
    }

    const packageHash = remotePackage.packageHash;
    const packageDecision = await this._getDecision(deploymentKey, packageHash);
    if (packageDecision === false) {
      log(`Roll-out decision for update ${packageHash} excludes this device; keeping the sticky verdict.`);
      return null;
    }
    if (packageDecision === true) {
      return remotePackage;
    }

    const excludedFromDeployment = await this._getDecision(deploymentKey, NO_UPDATE_PACKAGE_HASH);
    if (excludedFromDeployment === false) {
      log(
        `Update ${packageHash} arrived on a retry even though this device was previously excluded from the roll-out; rejecting it.`
      );
      await this._recordDecision(deploymentKey, packageHash, false);
      return null;
    }

    await this._recordDecision(deploymentKey, packageHash, true);
    return remotePackage;
  }
}

/*
 * Serializes operations sharing the same key. Concurrent callers join the
 * in-flight promise instead of scheduling the work a second time, which keeps
 * duplicate update checks from hitting the service and duplicate package
 * downloads from racing on the same on-disk state.
 */
class OperationRegistry {
  constructor() {
    this._operations = new Map();
  }

  get activeKeys() {
    return Array.from(this._operations.keys());
  }

  isInProgress(key) {
    return this._operations.has(key);
  }

  async run(key, operation) {
    const existing = this._operations.get(key);
    if (existing) {
      log(`Operation "${key}" is already in progress; joining the existing operation.`);
      return existing;
    }

    const promise = Promise.resolve().then(operation);
    this._operations.set(key, promise);
    try {
      return await promise;
    } finally {
      if (this._operations.get(key) === promise) {
        this._operations.delete(key);
      }
    }
  }
}

/*
 * Guarantees a single download per package hash. Later callers receive the
 * in-flight promise (and keep receiving native progress events through their
 * own event subscriptions) instead of enqueueing a second download that would
 * overwrite the first one's progress.
 */
class DownloadRegistry {
  constructor() {
    this._downloads = new Map();
  }

  get activeHashes() {
    return Array.from(this._downloads.keys());
  }

  isDownloading(packageHash) {
    return this._downloads.has(packageHash);
  }

  download(packageHash, options) {
    const settings = options || {};
    if (typeof settings.start !== "function") {
      return Promise.reject(new Error("A download start function is required."));
    }

    const existing = this._downloads.get(packageHash);
    if (existing) {
      log(`Update ${packageHash} is already being downloaded; joining the existing download.`);
      return existing.promise;
    }

    const entry = {
      isMandatory: !!settings.isMandatory,
      cancellationError: null,
      promise: null
    };

    // The work is scheduled as a microtask so that a synchronous prioritize()
    // call (mandatory preemption) can cancel it before it ever starts.
    const promise = Promise.resolve()
      .then(() => {
        if (entry.cancellationError) {
          throw entry.cancellationError;
        }

        return settings.start();
      })
      .then(
        (result) => {
          this._removeEntry(packageHash, entry);
          return result;
        },
        (error) => {
          this._removeEntry(packageHash, entry);
          throw error;
        }
      );
    entry.promise = promise;

    this._downloads.set(packageHash, entry);

    // The entry is registered synchronously so concurrent callers always observe it.
    return promise;
  }

  /*
   * Mandatory packages jump the queue. Optional in-flight downloads are
   * superseded; the native layer cancels their network work. Same-hash calls
   * always join regardless of the mandatory flag.
   */
  prioritize(mandatoryPackageHash) {
    const supersededHashes = [];
    this._downloads.forEach((entry, hash) => {
      if (hash !== mandatoryPackageHash && !entry.isMandatory) {
        supersededHashes.push(hash);
        entry.cancellationError = new Error(
          `Optional download ${hash} was superseded by mandatory update ${mandatoryPackageHash}.`
        );
      }
    });

    return supersededHashes;
  }

  _removeEntry(packageHash, entry) {
    if (this._downloads.get(packageHash) === entry) {
      this._downloads.delete(packageHash);
    }
  }
}

function isValidHistoryEntry(entry, requiredFields) {
  if (!entry || typeof entry !== "object") {
    return false;
  }

  return requiredFields.every(
    (field) => entry[field] !== undefined && entry[field] !== null && entry[field] !== ""
  );
}

/*
 * Repairs a persisted history list by dropping only the malformed tail.
 * Every well-formed record preceding the first broken entry is preserved
 * instead of wiping the whole history as if nothing ever happened.
 */
function repairPackageHistory(entries, requiredFields) {
  const fields = requiredFields || ["packageHash"];
  const safeEntries = Array.isArray(entries) ? entries : [];
  const repaired = [];

  for (const entry of safeEntries) {
    if (!isValidHistoryEntry(entry, fields)) {
      log(
        `Dropping malformed tail entry from package history; ${repaired.length} valid record(s) before it are retained.`
      );
      break;
    }

    repaired.push(entry);
  }

  return repaired;
}

module.exports = {
  NO_UPDATE_PACKAGE_HASH,
  DownloadRegistry,
  OperationRegistry,
  RolloutDecisionStore,
  computeRetryDelay,
  createMemoryStorage,
  isRecoverableError,
  repairPackageHistory,
  sleep,
  withRetry
};
