// Per-deployment settings added on top of the original data model: release gates and the
// auto-disable policy. Kept free of other imports so any module can use it.

import * as storageTypes from "../storage/storage";

export const DEFAULT_AUTO_DISABLE_MIN_REPORTS = 50;

export interface AutoDisablePolicy {
  // Fraction of failed installs (0 < rate <= 1) at or above which the release is disabled.
  failureRate: number;
  // Minimum number of install reports (succeeded + failed) before judging.
  minReports: number;
}

/** The deployment's auto-disable policy, or null when it is off. */
export function getAutoDisablePolicy(deployment: storageTypes.Deployment): AutoDisablePolicy {
  const failureRate: number = deployment && deployment.autoDisableFailureRate;
  if (typeof failureRate !== "number" || !(failureRate > 0 && failureRate <= 1)) {
    return null;
  }

  const minReports: number = deployment.autoDisableMinReports;
  return {
    failureRate,
    minReports: typeof minReports === "number" && minReports >= 1 ? Math.floor(minReports) : DEFAULT_AUTO_DISABLE_MIN_REPORTS,
  };
}

export interface DeploymentSettingsUpdate {
  error?: string;
  // Storage fields to set. Turning a setting off stores false / 0, because a merge update
  // cannot remove a property.
  changes: { [field: string]: boolean | number };
}

/**
 * Read the settings fields of a deployment PATCH body. Fields that aren't in the body are left
 * unchanged, so a body with only "name" (as older CLIs send) changes no setting.
 */
export function parseDeploymentSettings(body: any): DeploymentSettingsUpdate {
  const changes: { [field: string]: boolean | number } = {};
  if (!body) {
    return { changes };
  }

  for (const field of ["requirePromotion", "requireAccessKey"]) {
    if (body[field] !== undefined) {
      if (typeof body[field] !== "boolean") {
        return { error: `"${field}" must be true or false.`, changes };
      }

      changes[field] = body[field];
    }
  }

  if (body.autoDisable !== undefined) {
    const autoDisable: any = body.autoDisable;
    if (autoDisable === null || autoDisable === false) {
      changes.autoDisableFailureRate = 0;
      changes.autoDisableMinReports = 0;
    } else if (typeof autoDisable === "object") {
      const failureRate: any = autoDisable.failureRate;
      if (typeof failureRate !== "number" || !(failureRate > 0 && failureRate <= 1)) {
        return { error: `"autoDisable.failureRate" must be a number greater than 0 and at most 1 (e.g. 0.2 for 20%).`, changes };
      }

      const minReports: any = autoDisable.minReports === undefined ? DEFAULT_AUTO_DISABLE_MIN_REPORTS : autoDisable.minReports;
      if (typeof minReports !== "number" || !Number.isInteger(minReports) || minReports < 1) {
        return { error: `"autoDisable.minReports" must be a whole number of at least 1.`, changes };
      }

      changes.autoDisableFailureRate = failureRate;
      changes.autoDisableMinReports = minReports;
    } else {
      return { error: `"autoDisable" must be an object like { "failureRate": 0.2, "minReports": 50 }, or null to turn it off.`, changes };
    }
  }

  return { changes };
}
