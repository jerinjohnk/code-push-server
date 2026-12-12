// Idempotency-Key support for release, promote and rollback, so a client (e.g. a CI job) can
// safely retry a request whose response it never got, without creating a second release.
//
// Requests without the Idempotency-Key header behave exactly as before.
// With the header:
// - first request: runs, and a successful (2xx) response is stored for 24 hours;
// - repeat with the same key and the same request: the stored response is replayed;
// - repeat while the first is still running: 409;
// - same key with a different request: 422.
// Failed responses are not stored, so the request can be retried with the same key.

import * as crypto from "crypto";
import * as express from "express";
import * as fs from "fs";
import * as storageTypes from "../storage/storage";
import { removeUploadedFiles } from "../file-upload-manager";
import * as errorUtils from "./rest-error-handling";

const HEADER_NAME = "idempotency-key";
const RECORD_TTL_MS = 24 * 60 * 60 * 1000;
// An in-progress record older than this is treated as abandoned (e.g. the server restarted).
const IN_PROGRESS_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_KEY_LENGTH = 255;

interface IdempotencyRecord {
  fingerprint: string;
  state: "in_progress" | "completed";
  createdTime: number;
  statusCode?: number;
  body?: any;
  location?: string;
}

function hashFile(filePath: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    fs.createReadStream(filePath)
      .on("error", reject)
      .on("data", (chunk: Buffer) => hash.update(chunk))
      .on("end", () => resolve(hash.digest("hex")));
  });
}

function getFingerprint(req: express.Request): Promise<string> {
  const files: any[] = <any>req.files || [];
  return Promise.all(files.map((file: any) => (file && file.path ? hashFile(file.path) : Promise.resolve("")))).then(
    (fileHashes: string[]) =>
      crypto
        .createHash("sha256")
        .update(JSON.stringify([req.method, req.baseUrl + req.path, req.body || null, fileHashes]))
        .digest("hex")
  );
}

function isExpired(record: IdempotencyRecord): boolean {
  const age: number = Date.now() - record.createdTime;
  return record.state === "completed" ? age > RECORD_TTL_MS : age > IN_PROGRESS_TIMEOUT_MS;
}

export function idempotencyMiddleware(storage: storageTypes.Storage): express.RequestHandler {
  return (req: express.Request, res: express.Response, next: express.NextFunction): void => {
    const key: string = req.header(HEADER_NAME);
    if (key === undefined) {
      next();
      return;
    }

    if (!key || key.length > MAX_KEY_LENGTH) {
      removeUploadedFiles(req);
      errorUtils.sendMalformedRequestError(res, `The Idempotency-Key header must be 1 to ${MAX_KEY_LENGTH} characters long.`);
      return;
    }

    const accountId: string = req.user && req.user.id;
    const partitionKey: string = "idempotency:" + accountId;
    const rowKey: string = crypto.createHash("sha256").update(key).digest("hex");
    let fingerprint: string;

    const startRequest = (etag?: string): Promise<void> => {
      const record: IdempotencyRecord = { fingerprint, state: "in_progress", createdTime: Date.now() };
      const write: Promise<void> = etag
        ? storage.updateExtensionRecord(partitionKey, rowKey, record, etag)
        : storage.insertExtensionRecord(partitionKey, rowKey, record);

      return write.then(() => {
        // Store the response once the handler has sent it.
        const originalSend = res.send.bind(res);
        let sentBody: any;
        let recorded: boolean = false;
        (<any>res).send = (body?: any): express.Response => {
          if (sentBody === undefined) {
            sentBody = body;
          }

          const result: express.Response = originalSend(body);
          // Record the outcome as soon as the response is produced, even if the client has
          // already disconnected (then "finish" never fires) - that is the retry case.
          // (res.headersSent stays false on a closed connection, so it can't be the test.)
          if (!recorded) {
            recorded = true;
            recordOutcome();
          }

          return result;
        };

        // Responses not sent through res.send (e.g. res.sendStatus ends up in send too, but
        // res.end alone doesn't): record when the response finishes or the connection closes.
        const recordOnEnd = (): void => {
          if (!recorded) {
            recorded = true;
            recordOutcome();
          }
        };
        res.on("finish", recordOnEnd);
        res.on("close", () => {
          if (res.writableEnded) {
            recordOnEnd();
          }
        });

        const recordOutcome = (): void => {
          let completion: Promise<void>;
          if (res.statusCode >= 200 && res.statusCode < 300) {
            let storedBody: any = sentBody;
            if (Buffer.isBuffer(storedBody)) {
              storedBody = storedBody.toString("utf8");
            }

            if (typeof storedBody === "string") {
              try {
                storedBody = JSON.parse(storedBody);
              } catch (error) {
                // Keep it as a string.
              }
            }

            const completed: IdempotencyRecord = {
              fingerprint,
              state: "completed",
              createdTime: record.createdTime,
              statusCode: res.statusCode,
              body: storedBody,
              location: <string>res.getHeader("Location"),
            };
            // If the response can't be stored (e.g. too large for a table entity), drop the
            // record so a retry isn't stuck behind an "in progress" marker.
            completion = storage
              .updateExtensionRecord(partitionKey, rowKey, completed)
              .catch((error: any) => {
                console.error("Failed to store the idempotency response; the key will not replay:", error);
                return storage.deleteExtensionRecord(partitionKey, rowKey);
              });
          } else {
            // Let the client retry a failed request with the same key.
            completion = storage.deleteExtensionRecord(partitionKey, rowKey);
          }

          completion.catch((error: any): void => console.error("Failed to store the idempotency record:", error));
        };

        next();
      });
    };

    let handlerStarted: boolean = false;
    const originalNext = next;
    next = ((error?: any) => {
      handlerStarted = true;
      originalNext(error);
    }) as express.NextFunction;

    getFingerprint(req)
      .then((computedFingerprint: string) => {
        fingerprint = computedFingerprint;
        return storage.getExtensionRecord(partitionKey, rowKey);
      })
      .then((existing: storageTypes.ExtensionRecord) => {
        if (!existing) {
          return startRequest();
        }

        const record: IdempotencyRecord = existing.data;
        if (!record || isExpired(record)) {
          return startRequest(existing.etag);
        }

        // From here on the handler doesn't run, so it won't clean up the upload.
        removeUploadedFiles(req);

        if (record.fingerprint !== fingerprint) {
          res.status(422).send("This Idempotency-Key was already used for a different request.");
          return;
        }

        if (record.state === "in_progress") {
          errorUtils.sendConflictError(res, "A request with this Idempotency-Key is still in progress. Please try again later.");
          return;
        }

        res.setHeader("Idempotent-Replayed", "true");
        if (record.location) {
          res.setHeader("Location", record.location);
        }

        res.status(record.statusCode).send(record.body);
      })
      .catch((error: any) => {
        if (handlerStarted || res.headersSent) {
          console.error("Idempotency-Key handling failed after the request started:", error);
          return;
        }

        if (error && (error.code === storageTypes.ErrorCode.AlreadyExists || error.code === storageTypes.ErrorCode.Conflict)) {
          // Another request with the same key got there first.
          removeUploadedFiles(req);
          errorUtils.sendConflictError(res, "A request with this Idempotency-Key is still in progress. Please try again later.");
          return;
        }

        // The idempotency store is unavailable (e.g. the extension table is missing): run the
        // request without idempotency rather than failing it.
        console.error("Idempotency-Key store unavailable; handling the request without it:", error);
        next();
      });
  };
}
