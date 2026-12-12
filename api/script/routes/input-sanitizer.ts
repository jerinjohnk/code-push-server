// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import * as express from "express";

export function InputSanitizer(req: express.Request, res: express.Response, next: (err?: any) => void): any {
  if (req.query) {
    // Express 5 re-parses req.query from the URL on every read, so assigning a field does not
    // stick: replace the property with the sanitized copy instead.
    const query = {
      ...req.query,
      deploymentKey: trimInvalidCharacters((req.query.deploymentKey || req.query.deployment_key) as string),
    };
    Object.defineProperty(req, "query", { value: query, writable: true, configurable: true, enumerable: true });
  }

  next();
}

function trimInvalidCharacters(text: string): string {
  return text && text.trim();
}
