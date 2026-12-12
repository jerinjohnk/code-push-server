// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import * as assert from "assert";

import { isPackageDiffingEnabled } from "../script/environment";

describe("Environment", () => {
  describe("isPackageDiffingEnabled", () => {
    // Unset is covered by the process.env test below: undefined here would use the default parameter.
    it("is on when ENABLE_PACKAGE_DIFFING is empty", () => {
      assert.strictEqual(isPackageDiffingEnabled(""), true);
      assert.strictEqual(isPackageDiffingEnabled("  "), true);
    });

    it("is on for true and other values", () => {
      ["true", "TRUE", "1", "yes"].forEach((value: string) => assert.strictEqual(isPackageDiffingEnabled(value), true, value));
    });

    // The old check was `!process.env.ENABLE_PACKAGE_DIFFING`, so "false" from .env.example turned it on.
    it("is off for false or 0, in any case and with spaces", () => {
      ["false", "FALSE", " False ", "0"].forEach((value: string) => assert.strictEqual(isPackageDiffingEnabled(value), false, value));
    });

    it("reads ENABLE_PACKAGE_DIFFING when no value is given", () => {
      const saved: string = process.env.ENABLE_PACKAGE_DIFFING;
      try {
        delete process.env.ENABLE_PACKAGE_DIFFING;
        assert.strictEqual(isPackageDiffingEnabled(), true);
        process.env.ENABLE_PACKAGE_DIFFING = "false";
        assert.strictEqual(isPackageDiffingEnabled(), false);
      } finally {
        if (saved === undefined) {
          delete process.env.ENABLE_PACKAGE_DIFFING;
        } else {
          process.env.ENABLE_PACKAGE_DIFFING = saved;
        }
      }
    });
  });
});
