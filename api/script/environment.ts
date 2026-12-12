// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

export function getTempDirectory(): string {
  return process.env.TEMP || process.env.TMPDIR;
}

/**
 * Package diffing is on unless ENABLE_PACKAGE_DIFFING is "false" or "0" (any case).
 * Unset, empty or any other value means on.
 */
export function isPackageDiffingEnabled(value: string = process.env.ENABLE_PACKAGE_DIFFING): boolean {
  const normalized: string = (value || "").trim().toLowerCase();
  return normalized !== "false" && normalized !== "0";
}
