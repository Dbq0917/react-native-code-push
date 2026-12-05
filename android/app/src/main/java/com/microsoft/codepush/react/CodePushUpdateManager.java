package com.microsoft.codepush.react;

import android.os.Build;

import org.json.JSONObject;
import org.json.JSONException;

import java.io.BufferedInputStream;
import java.io.BufferedOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.net.HttpURLConnection;
import java.net.MalformedURLException;
import java.net.URL;
import java.nio.ByteBuffer;

import javax.net.ssl.HttpsURLConnection;

public class CodePushUpdateManager {

    private String mDocumentsDirectory;

    /*
     * Allows the caller (the native module) to observe the live HTTP connection so
     * it can be cancelled when a higher-priority (mandatory) download preempts it.
     */
    public interface ConnectionRegistration {
        void onConnectionCreated(HttpURLConnection connection);
    }

    public CodePushUpdateManager(String documentsDirectory) {
        mDocumentsDirectory = documentsDirectory;
    }

    private String getDownloadFilePath() {
        return CodePushUtils.appendPathComponent(getCodePushPath(), CodePushConstants.DOWNLOAD_FILE_NAME);
    }

    private String getPartialDownloadFilePath(String packageHash) {
        return CodePushUtils.appendPathComponent(
                getCodePushPath(),
                CodePushConstants.DOWNLOAD_FILE_NAME + "." + packageHash + ".partial");
    }

    private String getUnzippedFolderPath() {
        return CodePushUtils.appendPathComponent(getCodePushPath(), CodePushConstants.UNZIPPED_FOLDER_NAME);
    }

    private String getDocumentsDirectory() {
        return mDocumentsDirectory;
    }

    private String getCodePushPath() {
        String codePushPath = CodePushUtils.appendPathComponent(getDocumentsDirectory(), CodePushConstants.CODE_PUSH_FOLDER_PREFIX);
        if (CodePush.isUsingTestConfiguration()) {
            codePushPath = CodePushUtils.appendPathComponent(codePushPath, "TestPackages");
        }

        return codePushPath;
    }

    private String getStatusFilePath() {
        return CodePushUtils.appendPathComponent(getCodePushPath(), CodePushConstants.STATUS_FILE);
    }

    public JSONObject getCurrentPackageInfo() {
        String statusFilePath = getStatusFilePath();
        if (!FileUtils.fileAtPathExists(statusFilePath)) {
            return new JSONObject();
        }

        try {
            return CodePushUtils.getJsonObjectFromFile(statusFilePath);
        } catch (IOException e) {
            // The status file is malformed (typically a truncated write after a kill).
            // Salvage its intact prefix instead of treating the whole update history
            // as if it never existed.
            CodePushUtils.log("Current package info is malformed; attempting to salvage the intact prefix.");
            JSONObject salvaged = salvageStatusFile(statusFilePath);
            try {
                updateCurrentPackageInfo(salvaged);
            } catch (RuntimeException rewriteError) {
                CodePushUtils.log("Could not rewrite salvaged package info: " + rewriteError.getMessage());
            }
            return salvaged;
        }
    }

    /*
     * Rebuilds the status object from whatever key/value pairs are still readable.
     * A truncated trailing entry is dropped ("bad tail") while earlier, complete
     * entries such as the previous package pointer are preserved.
     */
    private JSONObject salvageStatusFile(String statusFilePath) {
        JSONObject salvaged = new JSONObject();
        String content;
        try {
            content = FileUtils.readFileToString(statusFilePath).trim();
        } catch (IOException readError) {
            return salvaged;
        }

        if (!content.startsWith("{")) {
            return salvaged;
        }

        int index = 1;
        while (index < content.length()) {
            while (index < content.length() && Character.isWhitespace(content.charAt(index))) {
                index++;
            }

            if (index >= content.length() || content.charAt(index) == '}') {
                break;
            }

            if (content.charAt(index) != '"') {
                break;
            }

            int keyEnd = findJsonStringEnd(content, index);
            if (keyEnd < 0) {
                break;
            }

            String key;
            try {
                key = new org.json.JSONTokener(content.substring(index, keyEnd)).nextValue().toString();
            } catch (JSONException e) {
                break;
            }

            int cursor = keyEnd;
            while (cursor < content.length() && Character.isWhitespace(content.charAt(cursor))) {
                cursor++;
            }
            if (cursor >= content.length() || content.charAt(cursor) != ':') {
                break;
            }
            cursor++;
            while (cursor < content.length() && Character.isWhitespace(content.charAt(cursor))) {
                cursor++;
            }

            int valueEnd = findJsonValueEnd(content, cursor);
            if (valueEnd < 0) {
                break;
            }

            try {
                Object value = new org.json.JSONTokener(content.substring(cursor, valueEnd)).nextValue();
                CodePushUtils.setJSONValueForKey(salvaged, key, value);
            } catch (JSONException e) {
                break;
            }

            index = valueEnd;
            while (index < content.length() && Character.isWhitespace(content.charAt(index))) {
                index++;
            }
            if (index < content.length() && content.charAt(index) == ',') {
                index++;
                continue;
            } else {
                break;
            }
        }

        return salvaged;
    }

    private int findJsonStringEnd(String text, int start) {
        boolean escaped = false;
        for (int index = start + 1; index < text.length(); index++) {
            char character = text.charAt(index);
            if (escaped) {
                escaped = false;
            } else if (character == '\\') {
                escaped = true;
            } else if (character == '"') {
                return index + 1;
            }
        }
        return -1;
    }

    private int findJsonValueEnd(String text, int start) {
        int depth = 0;
        boolean inString = false;
        boolean escaped = false;

        for (int index = start; index < text.length(); index++) {
            char character = text.charAt(index);

            if (inString) {
                if (escaped) {
                    escaped = false;
                } else if (character == '\\') {
                    escaped = true;
                } else if (character == '"') {
                    inString = false;
                    if (depth == 0) {
                        // Closing quote of a top-level string value.
                        return index + 1;
                    }
                }
                continue;
            }

            if (character == '"') {
                inString = true;
            } else if (character == '{' || character == '[') {
                depth++;
            } else if (character == '}' || character == ']') {
                depth--;
                if (depth == 0) {
                    return index + 1;
                }
            } else if ((character == ',' || Character.isWhitespace(character)) && depth == 0) {
                return index;
            }
        }

        return depth == 0 && !inString ? text.length() : -1;
    }

    public void updateCurrentPackageInfo(JSONObject packageInfo) {
        try {
            CodePushUtils.writeJsonToFile(packageInfo, getStatusFilePath());
        } catch (IOException e) {
            // Should not happen.
            throw new CodePushUnknownException("Error updating current package info", e);
        }
    }

    public String getCurrentPackageFolderPath() {
        JSONObject info = getCurrentPackageInfo();
        String packageHash = info.optString(CodePushConstants.CURRENT_PACKAGE_KEY, null);
        if (packageHash == null) {
            return null;
        }

        return getPackageFolderPath(packageHash);
    }

    public String getCurrentPackageBundlePath(String bundleFileName) {
        String packageFolder = getCurrentPackageFolderPath();
        if (packageFolder == null) {
            return null;
        }

        JSONObject currentPackage = getCurrentPackage();
        if (currentPackage == null) {
            return null;
        }

        String relativeBundlePath = currentPackage.optString(CodePushConstants.RELATIVE_BUNDLE_PATH_KEY, null);
        if (relativeBundlePath == null) {
            return CodePushUtils.appendPathComponent(packageFolder, bundleFileName);
        } else {
            return CodePushUtils.appendPathComponent(packageFolder, relativeBundlePath);
        }
    }

    public String getPackageFolderPath(String packageHash) {
        return CodePushUtils.appendPathComponent(getCodePushPath(), packageHash);
    }

    public String getCurrentPackageHash() {
        JSONObject info = getCurrentPackageInfo();
        return info.optString(CodePushConstants.CURRENT_PACKAGE_KEY, null);
    }

    public String getPreviousPackageHash() {
        JSONObject info = getCurrentPackageInfo();
        return info.optString(CodePushConstants.PREVIOUS_PACKAGE_KEY, null);
    }

    public JSONObject getCurrentPackage() {
        String packageHash = getCurrentPackageHash();
        if (packageHash == null) {
            return null;
        }

        return getPackage(packageHash);
    }

    public JSONObject getPreviousPackage() {
        String packageHash = getPreviousPackageHash();
        if (packageHash == null) {
            return null;
        }

        return getPackage(packageHash);
    }

    public JSONObject getPackage(String packageHash) {
        String folderPath = getPackageFolderPath(packageHash);
        String packageFilePath = CodePushUtils.appendPathComponent(folderPath, CodePushConstants.PACKAGE_FILE_NAME);
        try {
            return CodePushUtils.getJsonObjectFromFile(packageFilePath);
        } catch (IOException e) {
            return null;
        }
    }

    public void downloadPackage(JSONObject updatePackage, String expectedBundleFileName,
                                DownloadProgressCallback progressCallback,
                                String stringPublicKey) throws IOException {
        downloadPackage(updatePackage, expectedBundleFileName, progressCallback, stringPublicKey, null);
    }

    public void downloadPackage(JSONObject updatePackage, String expectedBundleFileName,
                                DownloadProgressCallback progressCallback,
                                String stringPublicKey,
                                ConnectionRegistration connectionRegistration) throws IOException {
        String newUpdateHash = updatePackage.optString(CodePushConstants.PACKAGE_HASH_KEY, null);
        String newUpdateFolderPath = getPackageFolderPath(newUpdateHash);
        String newUpdateMetadataPath = CodePushUtils.appendPathComponent(newUpdateFolderPath, CodePushConstants.PACKAGE_FILE_NAME);
        String downloadUrlString = updatePackage.optString(CodePushConstants.DOWNLOAD_URL_KEY, null);
        boolean isZip = false;
        File downloadFolder = new File(getCodePushPath());
        downloadFolder.mkdirs();

        /*
         * A fully materialized package folder means the previous download already
         * completed and the interruption happened during install. Re-validate it
         * instead of re-downloading the whole package.
         */
        if (FileUtils.fileAtPathExists(newUpdateMetadataPath)) {
            if (isPackageFolderComplete(newUpdateFolderPath, expectedBundleFileName)) {
                CodePushUtils.log("Resuming after an interrupted install: complete package contents already exist on disk.");
                return;
            }

            // The folder exists but its contents are incomplete; drop it and start fresh.
            FileUtils.deleteDirectoryAtPath(newUpdateFolderPath);
        } else if (FileUtils.fileAtPathExists(newUpdateFolderPath)) {
            // No metadata: this is a half-written folder from a crashed download, not an installed package.
            FileUtils.deleteDirectoryAtPath(newUpdateFolderPath);
        }

        /*
         * Resumable download: bytes are appended to a per-package partial file. If
         * the process was killed mid-download, the surviving partial file lets the
         * next attempt continue from an HTTP Range request instead of starting over.
         */
        File partialDownloadFile = new File(getPartialDownloadFilePath(newUpdateHash));
        long resumedBytes = partialDownloadFile.exists() ? partialDownloadFile.length() : 0;

        // Remove the shared, legacy download file left behind by older interrupted downloads.
        File legacyDownloadFile = new File(getDownloadFilePath());
        if (legacyDownloadFile.exists()) {
            legacyDownloadFile.delete();
        }

        HttpURLConnection connection = null;
        BufferedInputStream bin = null;
        FileOutputStream fos = null;
        BufferedOutputStream bout = null;
        File downloadFile = partialDownloadFile;

        // Download the file while checking if it is a zip and notifying client of progress.
        try {
            URL downloadUrl = new URL(downloadUrlString);
            connection = (HttpURLConnection) (downloadUrl.openConnection());

            if (android.os.Build.VERSION.SDK_INT < Build.VERSION_CODES.LOLLIPOP &&
                downloadUrl.toString().startsWith("https")) {
                try {
                    ((HttpsURLConnection)connection).setSSLSocketFactory(new TLSSocketFactory());
                } catch (Exception e) {
                    throw new CodePushUnknownException("Error set SSLSocketFactory. ", e);
                }
            }

            connection.setRequestProperty("Accept-Encoding", "identity");
            if (resumedBytes > 0) {
                connection.setRequestProperty("Range", "bytes=" + resumedBytes + "-");
            }
            connection.connect();
            if (connectionRegistration != null) {
                connectionRegistration.onConnectionCreated(connection);
            }

            int responseCode = connection.getResponseCode();
            boolean serverResumed = responseCode == HttpURLConnection.HTTP_PARTIAL;
            if (resumedBytes > 0 && !serverResumed) {
                // The server ignored the Range request (e.g. 200 OK with the full body):
                // discard the stale partial and take the whole response from byte zero.
                CodePushUtils.log("Server did not honor the resume range; restarting the download.");
                resumedBytes = 0;
            }

            bin = new BufferedInputStream(connection.getInputStream());

            long totalBytes = connection.getContentLength() + (serverResumed ? resumedBytes : 0);
            long receivedBytes = serverResumed ? resumedBytes : 0;
            // Append only for a genuine 206 partial response; otherwise the stream is
            // opened fresh which truncates any stale bytes before the full body is written.
            fos = new FileOutputStream(downloadFile, serverResumed);
            bout = new BufferedOutputStream(fos, CodePushConstants.DOWNLOAD_BUFFER_SIZE);
            byte[] data = new byte[CodePushConstants.DOWNLOAD_BUFFER_SIZE];

            int numBytesRead = 0;
            while ((numBytesRead = bin.read(data, 0, CodePushConstants.DOWNLOAD_BUFFER_SIZE)) >= 0) {
                receivedBytes += numBytesRead;
                bout.write(data, 0, numBytesRead);
                progressCallback.call(new DownloadProgress(totalBytes, receivedBytes));
            }

            if (totalBytes != receivedBytes) {
                throw new CodePushUnknownException("Received " + receivedBytes + " bytes, expected " + totalBytes);
            }
        } catch (MalformedURLException e) {
            throw new CodePushMalformedDataException(downloadUrlString, e);
        } finally {
            try {
                if (bout != null) bout.close();
                if (fos != null) fos.close();
                if (bin != null) bin.close();
                if (connection != null) connection.disconnect();
            } catch (IOException e) {
                throw new CodePushUnknownException("Error closing IO resources.", e);
            }
        }

        // Determine the package type from the finalized file's real header so the
        // decision is identical whether the bytes arrived in one shot or via resume.
        isZip = isZipFile(downloadFile);

        if (isZip) {
            // The unzip step expects the canonical download file name.
            File canonicalDownloadFile = new File(getDownloadFilePath());
            if (!downloadFile.renameTo(canonicalDownloadFile)) {
                throw new CodePushUnknownException("Unable to finalize the downloaded package at " +
                        canonicalDownloadFile.getAbsolutePath() + ".");
            }
            downloadFile = canonicalDownloadFile;

            // Unzip the downloaded file and then delete the zip
            String unzippedFolderPath = getUnzippedFolderPath();
            FileUtils.unzipFile(canonicalDownloadFile, unzippedFolderPath);
            FileUtils.deleteFileOrFolderSilently(downloadFile);

            // Merge contents with current update based on the manifest
            String diffManifestFilePath = CodePushUtils.appendPathComponent(unzippedFolderPath,
                    CodePushConstants.DIFF_MANIFEST_FILE_NAME);
            boolean isDiffUpdate = FileUtils.fileAtPathExists(diffManifestFilePath);
            if (isDiffUpdate) {
                String currentPackageFolderPath = getCurrentPackageFolderPath();
                CodePushUpdateUtils.copyNecessaryFilesFromCurrentPackage(diffManifestFilePath, currentPackageFolderPath, newUpdateFolderPath);
                File diffManifestFile = new File(diffManifestFilePath);
                diffManifestFile.delete();
            }

            FileUtils.copyDirectoryContents(unzippedFolderPath, newUpdateFolderPath);
            FileUtils.deleteFileAtPathSilently(unzippedFolderPath);

            // For zip updates, we need to find the relative path to the jsBundle and save it in the
            // metadata so that we can find and run it easily the next time.
            String relativeBundlePath = CodePushUpdateUtils.findJSBundleInUpdateContents(newUpdateFolderPath, expectedBundleFileName);

            if (relativeBundlePath == null) {
                throw new CodePushInvalidUpdateException("Update is invalid - A JS bundle file named \"" + expectedBundleFileName + "\" could not be found within the downloaded contents. Please check that you are releasing your CodePush updates using the exact same JS bundle file name that was shipped with your app's binary.");
            } else {
                if (FileUtils.fileAtPathExists(newUpdateMetadataPath)) {
                    File metadataFileFromOldUpdate = new File(newUpdateMetadataPath);
                    metadataFileFromOldUpdate.delete();
                }

                if (isDiffUpdate) {
                    CodePushUtils.log("Applying diff update.");
                } else {
                    CodePushUtils.log("Applying full update.");
                }

                boolean isSignatureVerificationEnabled = (stringPublicKey != null);

                String signaturePath = CodePushUpdateUtils.getSignatureFilePath(newUpdateFolderPath);
                boolean isSignatureAppearedInBundle = FileUtils.fileAtPathExists(signaturePath);

                if (isSignatureVerificationEnabled) {
                    if (isSignatureAppearedInBundle) {
                        CodePushUpdateUtils.verifyFolderHash(newUpdateFolderPath, newUpdateHash);
                        CodePushUpdateUtils.verifyUpdateSignature(newUpdateFolderPath, newUpdateHash, stringPublicKey);
                    } else {
                        throw new CodePushInvalidUpdateException(
                                "Error! Public key was provided but there is no JWT signature within app bundle to verify. " +
                                "Possible reasons, why that might happen: \n" +
                                "1. You've been released CodePush bundle update using version of CodePush CLI that is not support code signing.\n" +
                                "2. You've been released CodePush bundle update without providing --privateKeyPath option."
                        );
                    }
                } else {
                    if (isSignatureAppearedInBundle) {
                        CodePushUtils.log(
                                "Warning! JWT signature exists in codepush update but code integrity check couldn't be performed because there is no public key configured. " +
                                "Please ensure that public key is properly configured within your application."
                        );
                        CodePushUpdateUtils.verifyFolderHash(newUpdateFolderPath, newUpdateHash);
                    } else {
                        if (isDiffUpdate) {
                            CodePushUpdateUtils.verifyFolderHash(newUpdateFolderPath, newUpdateHash);
                        }
                    }
                }

                CodePushUtils.setJSONValueForKey(updatePackage, CodePushConstants.RELATIVE_BUNDLE_PATH_KEY, relativeBundlePath);
            }
        } else {
            // File is a jsbundle, move it to a folder with the packageHash as its name
            FileUtils.moveFile(downloadFile, newUpdateFolderPath, expectedBundleFileName);
        }

        // Save metadata to the folder.
        CodePushUtils.writeJsonToFile(updatePackage, newUpdateMetadataPath);
    }

    /*
     * A package is only considered fully downloaded when both its metadata and the
     * runnable bundle are present. A half-written folder from a killed process is
     * therefore never mistaken for a completed update.
     */
    private boolean isPackageFolderComplete(String packageFolderPath, String expectedBundleFileName) {
        File metadataFile = new File(CodePushUtils.appendPathComponent(packageFolderPath, CodePushConstants.PACKAGE_FILE_NAME));
        if (!metadataFile.exists()) {
            return false;
        }

        File bundleFile = new File(CodePushUtils.appendPathComponent(packageFolderPath, expectedBundleFileName));
        return bundleFile.exists() && bundleFile.length() > 0;
    }

    private boolean isZipFile(File file) throws IOException {
        if (!file.exists() || file.length() < 4) {
            return false;
        }

        byte[] header = new byte[4];
        java.io.FileInputStream inputStream = null;
        try {
            inputStream = new java.io.FileInputStream(file);
            int read = inputStream.read(header);
            return read == 4 && ByteBuffer.wrap(header).getInt() == 0x504b0304;
        } finally {
            if (inputStream != null) {
                inputStream.close();
            }
        }
    }

    public void installPackage(JSONObject updatePackage, boolean removePendingUpdate) {
        String packageHash = updatePackage.optString(CodePushConstants.PACKAGE_HASH_KEY, null);
        JSONObject info = getCurrentPackageInfo();

        String currentPackageHash = info.optString(CodePushConstants.CURRENT_PACKAGE_KEY, null);
        if (packageHash != null && packageHash.equals(currentPackageHash)) {
            // The current package is already the one being installed, so we should no-op.
            return;
        }

        if (removePendingUpdate) {
            String currentPackageFolderPath = getCurrentPackageFolderPath();
            if (currentPackageFolderPath != null) {
                FileUtils.deleteDirectoryAtPath(currentPackageFolderPath);
            }
        } else {
            String previousPackageHash = getPreviousPackageHash();
            if (previousPackageHash != null && !previousPackageHash.equals(packageHash)) {
                FileUtils.deleteDirectoryAtPath(getPackageFolderPath(previousPackageHash));
            }

            CodePushUtils.setJSONValueForKey(info, CodePushConstants.PREVIOUS_PACKAGE_KEY, info.optString(CodePushConstants.CURRENT_PACKAGE_KEY, null));
        }

        CodePushUtils.setJSONValueForKey(info, CodePushConstants.CURRENT_PACKAGE_KEY, packageHash);
        updateCurrentPackageInfo(info);
    }

    public void rollbackPackage() {
        JSONObject info = getCurrentPackageInfo();
        String currentPackageFolderPath = getCurrentPackageFolderPath();
        FileUtils.deleteDirectoryAtPath(currentPackageFolderPath);
        CodePushUtils.setJSONValueForKey(info, CodePushConstants.CURRENT_PACKAGE_KEY, info.optString(CodePushConstants.PREVIOUS_PACKAGE_KEY, null));
        CodePushUtils.setJSONValueForKey(info, CodePushConstants.PREVIOUS_PACKAGE_KEY, null);
        updateCurrentPackageInfo(info);
    }

    public void downloadAndReplaceCurrentBundle(String remoteBundleUrl, String bundleFileName) throws IOException {
        URL downloadUrl;
        HttpURLConnection connection = null;
        BufferedInputStream bin = null;
        FileOutputStream fos = null;
        BufferedOutputStream bout = null;
        try {
            downloadUrl = new URL(remoteBundleUrl);
            connection = (HttpURLConnection) (downloadUrl.openConnection());
            bin = new BufferedInputStream(connection.getInputStream());
            File downloadFile = new File(getCurrentPackageBundlePath(bundleFileName));
            downloadFile.delete();
            fos = new FileOutputStream(downloadFile);
            bout = new BufferedOutputStream(fos, CodePushConstants.DOWNLOAD_BUFFER_SIZE);
            byte[] data = new byte[CodePushConstants.DOWNLOAD_BUFFER_SIZE];
            int numBytesRead = 0;
            while ((numBytesRead = bin.read(data, 0, CodePushConstants.DOWNLOAD_BUFFER_SIZE)) >= 0) {
                bout.write(data, 0, numBytesRead);
            }
        } catch (MalformedURLException e) {
            throw new CodePushMalformedDataException(remoteBundleUrl, e);
        } finally {
            try {
                if (bout != null) bout.close();
                if (fos != null) fos.close();
                if (bin != null) bin.close();
                if (connection != null) connection.disconnect();
            } catch (IOException e) {
                throw new CodePushUnknownException("Error closing IO resources.", e);
            }
        }
    }

    public void clearUpdates() {
        FileUtils.deleteDirectoryAtPath(getCodePushPath());
    }
}
