// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import * as express from "express";

export function InputSanitizer(req: express.Request, res: express.Response, next: (err?: any) => void): any {
  if (req.query) {
    // Express 5 re-parses req.query from the URL on every read, so assigning a field does not
    // stick: replace the property with the sanitized copy instead.
    const query = {
      ...req.query,
      deploymentKey: trimInvalidCharacters(req.query.deploymentKey || req.query.deployment_key),
    };
    Object.defineProperty(req, "query", { value: query, writable: true, configurable: true, enumerable: true });
  }

  next();
}

function trimInvalidCharacters(text: unknown): string {
  // A repeated parameter (?deploymentKey=a&deploymentKey=b) parses as an array, which used to
  // throw here and return a 500. Drop it, so the route rejects the request as a bad key (400).
  if (typeof text !== "string") {
    return undefined;
  }

  return text.trim();
}
