// Auto-disable: turn off the latest release of a deployment when too many devices report that
// installing it failed (the SDK reports DeploymentFailed when an update is rolled back, usually
// after a crash on start).
//
// Opt-in per deployment (autoDisableFailureRate set on the deployment). Needs Redis: the
// install metrics it judges by are only recorded when Redis is configured.

import * as redis from "../redis-manager";
import * as storageTypes from "../storage/storage";
import * as audit from "./audit";
import * as webhooks from "./webhooks";
import { toRestPackage } from "./converter";
import { AutoDisablePolicy, getAutoDisablePolicy } from "./deployment-settings";

// Don't re-check the same deployment and release more often than this (per server instance).
const EVALUATION_INTERVAL_MS = 30 * 1000;

export function shouldDisable(policy: AutoDisablePolicy, succeeded: number, failed: number): boolean {
  const total: number = (succeeded || 0) + (failed || 0);
  if (!policy || total < policy.minReports || total === 0) {
    return false;
  }

  return (failed || 0) / total >= policy.failureRate;
}

const lastEvaluation: Map<string, number> = new Map<string, number>();

function isThrottled(deploymentKey: string, label: string): boolean {
  const key: string = deploymentKey + ":" + label;
  const now: number = Date.now();
  const last: number = lastEvaluation.get(key);
  if (last && now - last < EVALUATION_INTERVAL_MS) {
    return true;
  }

  lastEvaluation.set(key, now);
  // Keep the map from growing without bound.
  if (lastEvaluation.size > 10000) {
    lastEvaluation.clear();
  }

  return false;
}

/**
 * Check a release after a failed-install report and disable it if the deployment's policy says so.
 * Runs in the background: never rejects.
 */
export function evaluateAfterFailure(
  storage: storageTypes.Storage,
  redisManager: redis.RedisManager,
  deploymentKey: string,
  label: string
): Promise<void> {
  if (!redisManager.isEnabled || !deploymentKey || !label || hasNoPolicyCached(deploymentKey) || isThrottled(deploymentKey, label)) {
    return Promise.resolve();
  }

  try {
    return evaluate(storage, redisManager, deploymentKey, label);
  } catch (error) {
    // e.g. a deployment key the storage layer rejects outright; never fail the report.
    return Promise.resolve();
  }
}

// Deployments seen without a policy are not looked up again for this long (per instance), so
// failure reports for deployments that don't use auto-disable cost no storage reads.
const NO_POLICY_CACHE_MS = 60 * 1000;
const noPolicyUntil: Map<string, number> = new Map<string, number>();

function hasNoPolicyCached(deploymentKey: string): boolean {
  const until: number = noPolicyUntil.get(deploymentKey);
  return until !== undefined && Date.now() < until;
}

function rememberNoPolicy(deploymentKey: string): void {
  if (noPolicyUntil.size > 10000) {
    noPolicyUntil.clear();
  }

  noPolicyUntil.set(deploymentKey, Date.now() + NO_POLICY_CACHE_MS);
}

function evaluate(storage: storageTypes.Storage, redisManager: redis.RedisManager, deploymentKey: string, label: string): Promise<void> {
  let deploymentInfo: storageTypes.DeploymentInfo;
  let deployment: storageTypes.Deployment;
  let policy: AutoDisablePolicy;
  let disabledPackage: storageTypes.Package;
  let failureCounts: { succeeded: number; failed: number };

  return storage
    .getDeploymentInfo(deploymentKey)
    .then((info: storageTypes.DeploymentInfo) => {
      deploymentInfo = info;
      return info ? storage.getDeployment(/*accountId*/ null, info.appId, info.deploymentId) : null;
    })
    .then((storageDeployment: storageTypes.Deployment) => {
      deployment = storageDeployment;
      policy = getAutoDisablePolicy(deployment);
      if (!policy) {
        rememberNoPolicy(deploymentKey);
        return null;
      }

      return redisManager.getMetricsWithDeploymentKey(deploymentKey);
    })
    .then((metrics: redis.DeploymentMetrics) => {
      if (!policy || !metrics) {
        return;
      }

      const succeeded: number = Number(metrics[redis.Utilities.getLabelStatusField(label, redis.DEPLOYMENT_SUCCEEDED)]) || 0;
      const failed: number = Number(metrics[redis.Utilities.getLabelStatusField(label, redis.DEPLOYMENT_FAILED)]) || 0;
      if (!shouldDisable(policy, succeeded, failed)) {
        return;
      }

      failureCounts = { succeeded, failed };
      return storage.withPackageHistoryLock(deploymentInfo.deploymentId, () =>
        storage.getPackageHistory(/*accountId*/ null, deploymentInfo.appId, deploymentInfo.deploymentId).then((history) => {
          const latest: storageTypes.Package = history && history.length ? history[history.length - 1] : null;
          // Only the latest release is served to devices; leave older ones and releases that are
          // already disabled alone.
          if (!latest || latest.label !== label || latest.isDisabled) {
            return;
          }

          latest.isDisabled = true;
          disabledPackage = latest;
          return storage.updatePackageHistory(/*accountId*/ null, deploymentInfo.appId, deploymentInfo.deploymentId, history);
        })
      );
    })
    .then(() => {
      if (!disabledPackage) {
        return;
      }

      console.warn(
        `Auto-disabled release ${label} of deployment ${deployment.name} (app ${deploymentInfo.appId}): ` +
          `${failureCounts.failed} failed of ${failureCounts.succeeded + failureCounts.failed} installs.`
      );

      const details = { ...failureCounts, failureRateThreshold: policy.failureRate, minReports: policy.minReports };
      return Promise.all([
        redisManager.invalidateCache(redis.Utilities.getDeploymentKeyHash(deploymentKey)),
        audit.recordAudit(storage, {
          time: Date.now(),
          action: "release.auto_disabled",
          accountId: "system",
          appId: deploymentInfo.appId,
          deploymentName: deployment.name,
          label,
          details,
        }),
        storage
          .getApp(/*accountId*/ null, deploymentInfo.appId)
          .then((app: storageTypes.App) =>
            webhooks.dispatchEvent(storage, deploymentInfo.appId, {
              type: "release.auto_disabled",
              appName: app.name,
              deploymentName: deployment.name,
              release: toRestPackage(disabledPackage),
              actor: "system",
              details,
            })
          )
          .catch((error: any): void => console.error("Failed to send the auto-disable webhook:", error)),
      ]).then(() => {});
    })
    .catch((error: any): void => {
      console.error(`Auto-disable check failed for deployment key ${deploymentKey.slice(0, 6)}…, release ${label}:`, error);
    });
}
