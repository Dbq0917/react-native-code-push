import { NativeEventEmitter } from "react-native";
import log from "./logging";

// This function is used to augment remote and local
// package objects with additional functionality/properties
// beyond what is included in the metadata sent by the server.
module.exports = (NativeCodePush, coordination = {}) => {
  const downloadRegistry = coordination.downloadRegistry;
  const remote = (reportStatusDownload) => {
    return {
      async download(downloadProgressCallback) {
        if (!this.downloadUrl) {
          throw new Error("Cannot download an update without a download url");
        }

        // A package that was downloaded and installed but not yet confirmed
        // (notifyApplicationReady has not run) must not be downloaded a second time.
        const existingMetadata = await NativeCodePush.getUpdateMetadata(
          NativeCodePush.codePushUpdateStatePending
        );
        if (existingMetadata && existingMetadata.packageHash === this.packageHash) {
          log(`Update ${this.packageHash} is already installed and pending confirmation; skipping a redundant download.`);
          return { ...existingMetadata, ...local };
        }

        const startDownload = () => this._downloadInternal(downloadProgressCallback);
        /*
         * Only one download per package hash is allowed. If another page already
         * started it, join that promise (its native progress events still reach
         * this caller's event subscription) instead of enqueuing a second job
         * that would overwrite the first one's progress.
         */
        if (downloadRegistry) {
          if (this.isMandatory) {
            // Mandatory packages take priority: optional in-flight downloads get superseded.
            const supersededHashes = downloadRegistry.prioritize(this.packageHash);
            supersededHashes.forEach((hash) =>
              log(`Mandatory update ${this.packageHash} is superseding optional download ${hash}.`)
            );
          }

          return downloadRegistry.download(this.packageHash, {
            isMandatory: this.isMandatory,
            start: startDownload
          });
        }

        return startDownload();
      },

      async _downloadInternal(downloadProgressCallback) {
        let downloadProgressSubscription;
        if (downloadProgressCallback) {
          const codePushEventEmitter = new NativeEventEmitter(NativeCodePush);
          // Use event subscription to obtain download progress.
          downloadProgressSubscription = codePushEventEmitter.addListener(
            "CodePushDownloadProgress",
            downloadProgressCallback
          );
        }

        // Use the downloaded package info. Native code will save the package info
        // so that the client knows what the current package version is.
        try {
          const updatePackageCopy = Object.assign({}, this);
          Object.keys(updatePackageCopy).forEach((key) => (typeof updatePackageCopy[key] === 'function') && delete updatePackageCopy[key]);

          const downloadedPackage = await NativeCodePush.downloadUpdate(updatePackageCopy, !!downloadProgressCallback);

          if (reportStatusDownload) {
            reportStatusDownload(this)
            .catch((err) => {
              log(`Report download status failed: ${err}`);
            });
          }

          return { ...downloadedPackage, ...local };
        } finally {
          downloadProgressSubscription && downloadProgressSubscription.remove();
        }
      },

      isPending: false // A remote package could never be in a pending state
    };
  };

  const local = {
    async install(installMode = NativeCodePush.codePushInstallModeOnNextRestart, minimumBackgroundDuration = 0, updateInstalledCallback) {
      const localPackage = this;
      const localPackageCopy = Object.assign({}, localPackage); // In dev mode, React Native deep freezes any object queued over the bridge
      await NativeCodePush.installUpdate(localPackageCopy, installMode, minimumBackgroundDuration);
      updateInstalledCallback && updateInstalledCallback();
      if (installMode == NativeCodePush.codePushInstallModeImmediate) {
        NativeCodePush.restartApp(false);
      } else {
        NativeCodePush.clearPendingRestart();
        localPackage.isPending = true; // Mark the package as pending since it hasn't been applied yet
      }
    },

    isPending: false // A local package wouldn't be pending until it was installed
  };

  return { local, remote };
};
