// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

export {
  AccessKeyRequest,
  Account,
  App,
  CollaboratorMap,
  CollaboratorProperties,
  Deployment,
  DeploymentMetrics,
  Package,
  PackageInfo,
  AccessKey as ServerAccessKey,
  AuditEntry,
  DeploymentSettings,
  UpdateMetrics,
  Webhook,
  WebhookTestResult,
} from "../script/types/rest-definitions";

export interface CodePushError {
  message: string;
  statusCode: number;
}

export interface AccessKey {
  createdTime: number;
  expires: number;
  name: string;
  key?: string;
  // Only for keys limited to some apps.
  apps?: string[];
}

export interface Session {
  loggedInTime: number;
  machineName: string;
}

export type Headers = { [headerName: string]: string };
