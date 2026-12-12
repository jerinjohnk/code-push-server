// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

interface AccessKeyBase {
  createdBy?: string;
  /*legacy*/ description?: string;
  /*key*/ friendlyName?: string;
  /*generated key*/ name?: string;
}

/*out*/
export interface AccessKey extends AccessKeyBase {
  /*generated*/ createdTime?: number;
  expires: number;
  /*generated*/ isSession?: boolean;
  // Names of the apps the key is limited to. Only present for keys limited to some apps.
  apps?: string[];
}

/*in*/
export interface AccessKeyRequest extends AccessKeyBase {
  ttl?: number;
  // Limit the new key to these apps (by name).
  apps?: string[];
}

/*out*/
export interface DeploymentMetrics {
  [packageLabelOrAppVersion: string]: UpdateMetrics;
}

/*in*/
export interface DeploymentStatusReport {
  appVersion: string;
  clientUniqueId?: string;
  deploymentKey: string;
  previousDeploymentKey?: string;
  previousLabelOrAppVersion?: string;
  label?: string;
  status?: string;
}

/*in*/
export interface DownloadReport {
  clientUniqueId: string;
  deploymentKey: string;
  label: string;
}

/*inout*/
export interface PackageInfo {
  appVersion?: string;
  description?: string;
  isDisabled?: boolean;
  isMandatory?: boolean;
  /*generated*/ label?: string;
  /*generated*/ packageHash?: string;
  rollout?: number;
}

/*out*/
export interface UpdateCheckResponse extends PackageInfo {
  target_binary_range?: string;
  downloadURL?: string;
  isAvailable: boolean;
  packageSize?: number;
  shouldRunBinaryVersion?: boolean;
  updateAppVersion?: boolean;
}

/*out*/
export interface UpdateCheckCacheResponse {
  originalPackage: UpdateCheckResponse;
  rollout?: number;
  rolloutPackage?: UpdateCheckResponse;
}

/*in*/
export interface UpdateCheckRequest {
  appVersion: string;
  clientUniqueId?: string;
  deploymentKey: string;
  isCompanion?: boolean;
  label?: string;
  packageHash?: string;
}

/*out*/
export interface UpdateMetrics {
  active: number;
  downloaded?: number;
  failed?: number;
  installed?: number;
}

/*out*/
export interface Account {
  /*key*/ email: string;
  name: string;
  linkedProviders: string[];
}

/*out*/
export interface CollaboratorProperties {
  isCurrentAccount?: boolean;
  permission: string;
}

/*out*/
export interface CollaboratorMap {
  [email: string]: CollaboratorProperties;
}

/*inout*/
export interface App {
  /*generated*/ collaborators?: CollaboratorMap;
  /*key*/ name: string;
  /*generated*/ deployments?: string[];
}

/*in*/
export interface AppCreationRequest extends App {
  manuallyProvisionDeployments?: boolean;
}

/*inout*/
export interface Deployment {
  /*generated key*/ key?: string;
  /*key*/ name: string;
  /*generated*/ package?: Package;
  // Only present when turned on.
  requirePromotion?: boolean;
  requireAccessKey?: boolean;
  autoDisable?: AutoDisableSettings;
}

/*inout*/
export interface AutoDisableSettings {
  failureRate: number;
  minReports?: number;
}

/*in*/
export interface DeploymentSettings {
  requirePromotion?: boolean;
  requireAccessKey?: boolean;
  autoDisable?: AutoDisableSettings | null;
}

/*out*/
export interface Webhook {
  id: string;
  url: string;
  events: string[];
  description?: string;
  createdTime: number;
  createdBy?: string;
  // Only returned when the webhook is created.
  secret?: string;
}

/*out*/
export interface WebhookTestResult {
  ok: boolean;
  statusCode?: number;
  error?: string;
}

/*out*/
export interface AuditEntry {
  time: number;
  action: string;
  actorEmail?: string;
  accountId: string;
  appName?: string;
  deploymentName?: string;
  label?: string;
  details?: any;
}

/*out*/
export interface BlobInfo {
  size: number;
  url: string;
}

/*out*/
export interface PackageHashToBlobInfoMap {
  [packageHash: string]: BlobInfo;
}

/*inout*/
export interface Package extends PackageInfo {
  /*generated*/ blobUrl: string;
  /*generated*/ diffPackageMap?: PackageHashToBlobInfoMap;
  /*generated*/ originalLabel?: string; // Set on "Promote" and "Rollback"
  /*generated*/ originalDeployment?: string; // Set on "Promote"
  /*generated*/ releasedBy?: string; // Set by commitPackage
  /*generated*/ releaseMethod?: string; // "Upload", "Promote" or "Rollback". Unknown if unspecified
  /*generated*/ size: number;
  /*generated*/ uploadTime: number;
}

export * from "./rest-definitions";
