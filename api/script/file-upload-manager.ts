// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import * as express from "express";
import * as fs from "fs";
import * as os from "os";
import multer = require("multer");

const UPLOAD_SIZE_LIMIT_MB: number = parseInt(process.env.UPLOAD_SIZE_LIMIT_MB) || 200;

function getAttachUploadFileFunction(maxFileSizeMb: number): express.RequestHandler {
  // Stream uploads to a temp file instead of holding up to the whole size limit in memory.
  // The handler owns the file from then on and must delete it (see removeUploadedFiles).
  return multer({
    dest: os.tmpdir(),
    limits: {
      fileSize: maxFileSizeMb * 1048576,
    },
  }).any();
}

export function fileUploadMiddleware(req: express.Request, res: express.Response, next: express.NextFunction): void {
  const maxFileSizeMb = UPLOAD_SIZE_LIMIT_MB;
  const attachUploadFile: express.RequestHandler = getAttachUploadFileFunction(maxFileSizeMb);

  attachUploadFile(req, res, (err: any): void => {
    if (err) {
      if (err.code === "LIMIT_FILE_SIZE") {
        res.status(413).send(`The uploaded file is larger than the size limit of ${maxFileSizeMb} megabytes.`);
      } else {
        next(err);
      }
    } else {
      next();
    }
  });
}

export function getFileWithField(req: Express.Request, field: string): Express.Multer.File {
  for (const i in req.files) {
    if (req.files[i].fieldname === field) {
      return req.files[i];
    }
  }

  return null;
}

/**
 * Delete every file multer stored on disk for this request. Safe to call more than once.
 */
export function removeUploadedFiles(req: Express.Request): void {
  const files: any = req.files;
  if (!files) {
    return;
  }

  for (const i in files) {
    const filePath: string = files[i] && files[i].path;
    if (filePath) {
      fs.unlink(filePath, (): void => {
        // Ignore errors: the file may already be gone.
      });
    }
  }
}

export function createTempFileFromBuffer(buffer: Buffer): string {
  const tmpPath = require("os").tmpdir();
  const tmpFilePath = require("path").join(tmpPath, `tempfile-${Date.now()}`);
  require("fs").writeFileSync(tmpFilePath, buffer);
  return tmpFilePath;
}
