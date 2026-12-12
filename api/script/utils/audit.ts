// Audit log: who changed what on an app, stored in the extension table.
// Writes are best effort: a failure is logged and never fails the request it describes.

import * as crypto from "crypto";
import * as storageTypes from "../storage/storage";

export interface AuditEntry {
  time: number;
  action: string;
  // Account that made the change, or "system" for automatic actions (e.g. auto-disable).
  accountId: string;
  actorEmail?: string;
  appId: string;
  appName?: string;
  deploymentName?: string;
  label?: string;
  details?: any;
  ip?: string;
  userAgent?: string;
}

export const MAX_AUDIT_LIST_LIMIT = 500;
const MAX_TIME = 9999999999999; // 13 digits, ~year 2286

function getPartitionKey(appId: string): string {
  return "audit:" + appId;
}

// Newest first: Azure Tables return rows in row key order, so use the inverted time.
function getRowKey(time: number): string {
  return String(MAX_TIME - time).padStart(13, "0") + "_" + crypto.randomBytes(4).toString("hex");
}

/**
 * Find the email of an account in an app's collaborator map, without another storage call.
 */
export function getActorEmail(app: storageTypes.App, accountId: string): string {
  if (!app || !app.collaborators) {
    return undefined;
  }

  for (const email of Object.keys(app.collaborators)) {
    const collaborator = app.collaborators[email];
    if (collaborator && (collaborator.accountId === accountId || collaborator.isCurrentAccount)) {
      return email;
    }
  }

  return undefined;
}

export function recordAudit(storage: storageTypes.Storage, entry: AuditEntry): Promise<void> {
  if (!entry || !entry.appId) {
    return Promise.resolve();
  }

  const time: number = entry.time || Date.now();
  return storage
    .insertExtensionRecord(getPartitionKey(entry.appId), getRowKey(time), { ...entry, time })
    .catch((error: any): void => {
      console.error(`Failed to write audit entry "${entry.action}" for app ${entry.appId}:`, error);
    });
}

export function listAudit(storage: storageTypes.Storage, appId: string, limit: number): Promise<AuditEntry[]> {
  const boundedLimit: number = Math.max(1, Math.min(limit || 50, MAX_AUDIT_LIST_LIMIT));
  return storage
    .listExtensionRecords(getPartitionKey(appId), boundedLimit)
    .then((records: storageTypes.ExtensionRecord[]) => records.map((record) => <AuditEntry>record.data));
}
