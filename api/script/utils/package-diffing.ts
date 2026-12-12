// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import * as diffErrorUtils from "./diff-error-handling";
import * as env from "../environment";
import * as fs from "fs";
import * as hashUtils from "../utils/hash-utils";
import * as path from "path";
import * as security from "../utils/security";
import * as semver from "semver";
import * as storageTypes from "../storage/storage";
import * as stream from "stream";
import * as streamifier from "streamifier";
import * as superagent from "superagent";
import * as yazl from "yazl";
import * as yauzl from "yauzl";
import PackageManifest = hashUtils.PackageManifest;
import request = require("superagent");

interface IArchiveDiff {
  deletedFiles: string[];
  newOrUpdatedEntries: Map<string, string>; // K = name, V = hash
}

interface DiffBlobInfo {
  packageHash: string;
  blobInfo: storageTypes.BlobInfo;
}

export class PackageDiffer {
  private static MANIFEST_FILE_NAME: string = "hotcodepush.json";
  private static WORK_DIRECTORY_PATH: string = env.getTempDirectory();
  private static IS_WORK_DIRECTORY_CREATED: boolean = false;

  private _storage: storageTypes.Storage;
  private _maxPackagesToDiff: number;

  constructor(storage: storageTypes.Storage, maxPackagesToDiff?: number) {
    this._maxPackagesToDiff = maxPackagesToDiff || 1;
    this._storage = storage;
  }

  public generateDiffPackageMap(
    accountId: string,
    appId: string,
    deploymentId: string,
    newPackage: storageTypes.Package
  ): Promise<storageTypes.PackageHashToBlobInfoMap> {
    if (!newPackage || !newPackage.blobUrl || !newPackage.manifestBlobUrl) {
      return Promise.reject<storageTypes.PackageHashToBlobInfoMap>(
        diffErrorUtils.diffError(diffErrorUtils.ErrorCode.InvalidArguments, "Package information missing")
      );
    }

    const manifestPromise: Promise<PackageManifest> = this.getManifest(newPackage);
    const historyPromise: Promise<storageTypes.Package[]> = this._storage.getPackageHistory(accountId, appId, deploymentId);
    const newReleaseFilePromise: Promise<string> = this.downloadArchiveFromUrl(newPackage.blobUrl);
    let newFilePath: string;

    return Promise.all([manifestPromise, historyPromise, newReleaseFilePromise])
      .then(([newManifest, history, downloadedArchiveFile]) => {
        newFilePath = downloadedArchiveFile;
        const packagesToDiff: storageTypes.Package[] = this.getPackagesToDiff(
          history,
          newPackage.appVersion,
          newPackage.packageHash,
          newPackage.label
        );
        
        const diffBlobInfoPromises: Promise<DiffBlobInfo>[] = [];
        if (packagesToDiff) {
          packagesToDiff.forEach((appPackage: storageTypes.Package) => {
            diffBlobInfoPromises.push(
              this.uploadAndGetDiffBlobInfo(accountId, appPackage, newPackage.packageHash, newManifest, newFilePath)
            );
          });
        }

        return Promise.all(diffBlobInfoPromises);
      })
      .then((diffBlobInfoList: DiffBlobInfo[]) => {
        // all done, delete the downloaded archive file.
        fs.unlinkSync(newFilePath);
        newFilePath = null;

        if (diffBlobInfoList && diffBlobInfoList.length) {
          let diffPackageMap: storageTypes.PackageHashToBlobInfoMap = null;
          diffBlobInfoList.forEach((diffBlobInfo: DiffBlobInfo) => {
            if (diffBlobInfo && diffBlobInfo.blobInfo) {
              diffPackageMap = diffPackageMap || {};
              diffPackageMap[diffBlobInfo.packageHash] = diffBlobInfo.blobInfo;
            }
          });

          return diffPackageMap;
        } else {
          return Promise.resolve<storageTypes.PackageHashToBlobInfoMap>(null);
        }
      })
      .catch((error: any) => {
        if (newFilePath !== null) {
          // The download may still be running if another step failed first, so wait
          // for it before deleting the file. A failed download already cleaned up.
          newReleaseFilePromise
            .then((downloadedFilePath: string) => {
              fs.unlink(downloadedFilePath, (): void => {
                // Ignore errors: the file may not exist.
              });
            })
            .catch((): void => {});
        }

        return diffErrorUtils.diffErrorHandler(error);
      });
  }

  public generateDiffArchive(oldManifest: PackageManifest, newManifest: PackageManifest, newArchiveFilePath: string): Promise<string> {
    return new Promise((resolve, reject) => {
      if (!oldManifest || !newManifest) {
        resolve(null);
        return;
      }

      const diff: IArchiveDiff = PackageDiffer.generateDiff(oldManifest.toMap(), newManifest.toMap());

      if (diff.deletedFiles.length === 0 && diff.newOrUpdatedEntries.size === 0) {
        resolve(null);
        return;
      }

      PackageDiffer.ensureWorkDirectoryExists();

      const diffFilePath = path.join(PackageDiffer.WORK_DIRECTORY_PATH, "diff_" + PackageDiffer.randomString(20) + ".zip");
      const writeStream: stream.Writable = fs.createWriteStream(diffFilePath);
      const diffFile = new yazl.ZipFile();
      let failed = false;
      let closeZipFile: () => void = null;
      // Rejects once and removes the partial diff file, so a failed diff leaves nothing behind.
      const failDiff = (error: any): void => {
        if (failed) return;
        failed = true;
        if (closeZipFile) closeZipFile();
        diffFile.outputStream.unpipe(writeStream);
        writeStream.destroy();
        fs.unlink(diffFilePath, (): void => {
          // Ignore errors: the file may not exist.
        });
        reject(error);
      };

      // A write error (e.g. a full disk) is emitted on the file stream; unhandled, it crashes the process.
      writeStream.on("error", failDiff);
      diffFile.outputStream.pipe(writeStream).on("close", () => {
        if (!failed) resolve(diffFilePath);
      });

      const json: string = JSON.stringify({ deletedFiles: diff.deletedFiles });
      const readStream: stream.Readable = streamifier.createReadStream(json);
      diffFile.addReadStream(readStream, PackageDiffer.MANIFEST_FILE_NAME);

      if (diff.newOrUpdatedEntries.size > 0) {
        // strictFileNames: reject backslash entry names, as yauzl 2 did (see hash-utils.ts).
        yauzl.open(newArchiveFilePath, { strictFileNames: true }, (error?: any, zipFile?: yauzl.ZipFile) => {
          if (error) {
            failDiff(error);
            return;
          }

          // yazl copies the added streams one after another, so the diff can be closed as soon as
          // every changed entry has been added. Waiting for yauzl's "close" and counting finished
          // streams did not work: yauzl closes when the last raw stream ends, before its inflated
          // stream does, so end() was never called and the diff hung.
          let pendingOpens = 0; // openReadStream calls whose stream hasn't been added yet
          let allEntriesSeen = false;
          let ended = false;
          closeZipFile = () => zipFile.close();
          const fail = failDiff;
          const endIfDone = (): void => {
            if (!failed && !ended && allEntriesSeen && pendingOpens === 0) {
              ended = true;
              diffFile.end();
            }
          };

          zipFile
            .on("error", fail)
            .on("entry", (entry: yauzl.Entry): void => {
              if (
                !PackageDiffer.isEntryInMap(entry.fileName, /*hash*/ null, diff.newOrUpdatedEntries, /*requireContentMatch*/ false)
              ) {
                return;
              } else if (/\/$/.test(entry.fileName)) {
                // this is a directory
                diffFile.addEmptyDirectory(entry.fileName);
                return;
              }

              pendingOpens++;
              zipFile.openReadStream(entry, (error?: any, readStream?: stream.Readable) => {
                pendingOpens--;
                if (error) {
                  fail(error);
                  return;
                }

                readStream.on("error", fail);
                diffFile.addReadStream(readStream, entry.fileName);
                endIfDone();
              });
            })
            .on("end", (): void => {
              allEntriesSeen = true;
              endIfDone();
            });
        });
      } else {
        diffFile.end();
      }
    });
  }

  private uploadDiffArchiveBlob(blobId: string, diffArchiveFilePath: string): Promise<storageTypes.BlobInfo> {
    return new Promise((resolve, reject) => {
      fs.stat(diffArchiveFilePath, (err: NodeJS.ErrnoException, stats: fs.Stats): void => {
        if (err) {
          reject(err);
          return;
        }

        const readable: fs.ReadStream = fs.createReadStream(diffArchiveFilePath);

        this._storage
          .addBlob(blobId, readable, stats.size)
          .then((blobId: string): Promise<string> => {
            return this._storage.getBlobUrl(blobId);
          })
          .then((blobUrl: string): void => {
            fs.unlink(diffArchiveFilePath, (error) => {
              if (error) {
                console.error("Error occurred while unlinking file:", error);
              }
            });

            const diffBlobInfo: storageTypes.BlobInfo = { size: stats.size, url: blobUrl };

            resolve(diffBlobInfo);
          })
          .catch((): void => {
            // The device gets the full package instead; don't leave the diff file in the temp folder.
            fs.unlink(diffArchiveFilePath, (): void => {});
            resolve(null);
          });
      });
    });
  }

  private uploadAndGetDiffBlobInfo(
    accountId: string,
    appPackage: storageTypes.Package,
    newPackageHash: string,
    newManifest: PackageManifest,
    newFilePath: string
  ): Promise<DiffBlobInfo> {
    if (!appPackage || appPackage.packageHash === newPackageHash) {
      // If the packageHash matches, no need to calculate diff, its the same package.
      return Promise.resolve<DiffBlobInfo>(null);
    }

    return this.getManifest(appPackage)
      .then((existingManifest?: PackageManifest) => {
        return this.generateDiffArchive(existingManifest, newManifest, newFilePath);
      })
      .then((diffArchiveFilePath?: string): Promise<storageTypes.BlobInfo> => {
        if (diffArchiveFilePath) {
          return this.uploadDiffArchiveBlob(security.generateSecureKey(accountId), diffArchiveFilePath);
        }

        return Promise.resolve<storageTypes.BlobInfo>(null);
      })
      .then((blobInfo: storageTypes.BlobInfo) => {
        if (blobInfo) {
          return { packageHash: appPackage.packageHash, blobInfo: blobInfo };
        } else {
          return Promise.resolve<DiffBlobInfo>(null);
        }
      })
      .catch((error: Error): DiffBlobInfo => {
        // One older release that can't be diffed (e.g. its manifest can't be downloaded)
        // must not stop the diffs for the others. Devices on it get the full package.
        console.error(`Skipping diff from package ${appPackage.label || appPackage.packageHash}:`, error);
        return null;
      });
  }

  private getManifest(appPackage: storageTypes.Package): Promise<PackageManifest> {
    return new Promise((resolve, reject) => {
      if (!appPackage || !appPackage.manifestBlobUrl) {
        resolve(null);
        return;
      }

      const req: superagent.Request<any> = superagent.get(appPackage.manifestBlobUrl);
      const writeStream = new stream.Writable();
      let json = "";
      let failed = false;
      const fail = (error: Error): void => {
        if (!failed) {
          failed = true;
          reject(error);
        }
      };

      writeStream._write = (data: string | Buffer, encoding: string, callback: Function): void => {
        json += (<Buffer>data).toString("utf8");
        callback();
      };

      // Without these handlers a network or HTTP error leaves the promise unsettled,
      // and the diff job hangs forever.
      req.on("error", fail);
      req.on("response", (response: any) => {
        // A connection reset while the body downloads is emitted here; unhandled, it crashes the process.
        response.on("error", fail);
        if (response.status >= 400) {
          fail(new Error(`Downloading the manifest failed with HTTP ${response.status}.`));
        }
      });
      writeStream.on("error", fail);

      req.pipe(writeStream).on("finish", () => {
        if (failed) {
          return;
        }

        try {
          resolve(PackageManifest.deserialize(json));
        } catch (error) {
          fail(error);
        }
      });
    });
  }

  private downloadArchiveFromUrl(url: string): Promise<string> {
    return new Promise((resolve, reject) => {
      PackageDiffer.ensureWorkDirectoryExists();

      const downloadedArchiveFilePath = path.join(
        PackageDiffer.WORK_DIRECTORY_PATH,
        "temp_" + PackageDiffer.randomString(20) + ".zip"
      );
      const writeStream: stream.Writable = fs.createWriteStream(downloadedArchiveFilePath);
      const req: request.Request<any> = request.get(url);
      let failed = false;
      const fail = (error: Error): void => {
        if (failed) {
          return;
        }

        failed = true;
        writeStream.destroy();
        fs.unlink(downloadedArchiveFilePath, (): void => {
          // Ignore errors: the file may not exist.
        });
        reject(error);
      };

      req.on("error", fail);
      req.on("response", (response: any) => {
        // A connection reset while the body downloads is emitted here; unhandled, it crashes the process.
        response.on("error", fail);
        if (response.status >= 400) {
          fail(new Error(`Downloading the package archive failed with HTTP ${response.status}.`));
        }
      });
      writeStream.on("error", fail);

      req.pipe(writeStream).on("finish", () => {
        if (!failed) {
          resolve(downloadedArchiveFilePath);
        }
      });
    });
  }

  private getPackagesToDiff(
    history: storageTypes.Package[],
    appVersion: string,
    newPackageHash: string,
    newPackageLabel: string
  ): storageTypes.Package[] {
    if (!history || !history.length) {
      return [];
    }

    // We assume that the new package has been released and already is in history.
    // Only pick the packages that are released before the new package to generate diffs.
    let foundNewPackageInHistory: boolean = false;
    const validPackages: storageTypes.Package[] = [];
    // A diff is keyed by the source package hash, so releasing the same contents twice
    // must not produce (and count) the same diff twice.
    const seenPackageHashes = new Set<string>();
    for (let i = history.length - 1; i >= 0; i--) {
      if (!foundNewPackageInHistory) {
        foundNewPackageInHistory = history[i].label === newPackageLabel;
        continue;
      }

      if (validPackages.length === this._maxPackagesToDiff) {
        break;
      }

      const isMatchingAppVersion: boolean = PackageDiffer.isMatchingAppVersion(appVersion, history[i].appVersion);
      if (isMatchingAppVersion && history[i].packageHash !== newPackageHash && !seenPackageHashes.has(history[i].packageHash)) {
        seenPackageHashes.add(history[i].packageHash);
        validPackages.push(history[i]);
      }
    }

    // maintain the order of release.
    return validPackages.reverse();
  }

  private static generateDiff(oldFileHashes: Map<string, string>, newFileHashes: Map<string, string>): IArchiveDiff {
    const diff: IArchiveDiff = { deletedFiles: [], newOrUpdatedEntries: new Map<string, string>() };

    newFileHashes.forEach((hash: string, name: string): void => {
      if (!PackageDiffer.isEntryInMap(name, hash, oldFileHashes, /*requireContentMatch*/ true)) {
        diff.newOrUpdatedEntries.set(name, hash);
      }
    });

    oldFileHashes.forEach((hash: string, name: string): void => {
      if (!PackageDiffer.isEntryInMap(name, hash, newFileHashes, /*requireContentMatch*/ false)) {
        diff.deletedFiles.push(name);
      }
    });

    return diff;
  }

  private static isMatchingAppVersion(baseAppVersion: string, newAppVersion: string): boolean {
    let isMatchingAppVersion: boolean = false;
    if (!semver.valid(baseAppVersion)) {
      // baseAppVersion is a semver range
      if (!semver.valid(newAppVersion)) {
        // newAppVersion is a semver range
        isMatchingAppVersion = semver.validRange(newAppVersion) === semver.validRange(baseAppVersion);
      } else {
        // newAppVersion is not a semver range
        isMatchingAppVersion = semver.satisfies(newAppVersion, baseAppVersion);
      }
    } else {
      // baseAppVersion is not a semver range
      isMatchingAppVersion = semver.satisfies(baseAppVersion, newAppVersion);
    }

    return isMatchingAppVersion;
  }

  private static ensureWorkDirectoryExists(): void {
    if (!PackageDiffer.IS_WORK_DIRECTORY_CREATED) {
      if (!fs.existsSync(PackageDiffer.WORK_DIRECTORY_PATH)) {
        fs.mkdirSync(PackageDiffer.WORK_DIRECTORY_PATH);
      }

      // Memoize this check to avoid unnecessary file system access.
      PackageDiffer.IS_WORK_DIRECTORY_CREATED = true;
    }
  }

  private static isEntryInMap(name: string, hash: string, map: Map<string, string>, requireContentMatch?: boolean): boolean {
    const hashInMap: string = map.get(name);
    return requireContentMatch ? hashInMap === hash : !!hashInMap;
  }

  private static randomString(length: number): string {
    const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
    let str = "";
    for (let i = 0; i < length; i++) {
      str += chars[Math.floor(Math.random() * chars.length)];
    }

    return str;
  }
}
