// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { fileUploadMiddleware, getFileWithField, removeUploadedFiles } from "../file-upload-manager";
import { isPackageDiffingEnabled } from "../environment";
import { getIpAddress } from "../utils/rest-headers";
import { isUnfinishedRollout } from "../utils/rollout-selector";
import * as packageDiffing from "../utils/package-diffing";
import * as converterUtils from "../utils/converter";
import * as diffErrorUtils from "../utils/diff-error-handling";
import * as error from "../error";
import * as errorUtils from "../utils/rest-error-handling";
import { Request, Response, Router } from "express";
import * as fs from "fs";
import * as hashUtils from "../utils/hash-utils";
import * as redis from "../redis-manager";
import * as restTypes from "../types/rest-definitions";
import * as security from "../utils/security";
import * as semver from "semver";
import * as stream from "stream";
import * as streamifier from "streamifier";
import * as storageTypes from "../storage/storage";
import * as validationUtils from "../utils/validation";
import PackageDiffer = packageDiffing.PackageDiffer;
import NameResolver = storageTypes.NameResolver;
import PackageManifest = hashUtils.PackageManifest;
import tryJSON = require("try-json");
import { rateLimit } from "express-rate-limit";
import { isPrototypePollutionKey } from "../storage/storage";
import * as audit from "../utils/audit";
import * as webhooks from "../utils/webhooks";
import { idempotencyMiddleware } from "../utils/idempotency";
import { parseDeploymentSettings, DeploymentSettingsUpdate } from "../utils/deployment-settings";

const DEFAULT_ACCESS_KEY_EXPIRY = 1000 * 60 * 60 * 24 * 60; // 60 days
const ACCESS_KEY_MASKING_STRING = "(hidden)";

export interface ManagementConfig {
  storage: storageTypes.Storage;
  redisManager: redis.RedisManager;
}

// A template string tag function that URL encodes the substituted values
function urlEncode(strings: string[], ...values: string[]): string {
  let result = "";
  for (let i = 0; i < strings.length; i++) {
    result += strings[i];
    if (i < values.length) {
      result += encodeURIComponent(values[i]);
    }
  }

  return result;
}

// Express 5 types route params as string | string[] (for wildcard params); these routes only
// use plain `:name` params, which are always a single string.
function routeParam(req: Request, name: string): string {
  const value: string | string[] = req.params[name];
  return Array.isArray(value) ? value.join("/") : value;
}

export function getManagementRouter(config: ManagementConfig): Router {
  const redisManager: redis.RedisManager = config.redisManager;
  const storage: storageTypes.Storage = config.storage;
  const packageDiffing = new PackageDiffer(storage, parseInt(process.env.DIFF_PACKAGE_COUNT) || 5);
  const router: Router = Router();
  const nameResolver: NameResolver = new NameResolver(config.storage);
  const idempotent = idempotencyMiddleware(storage);

  // Access keys limited to some apps (created with an app scope) may only use those apps:
  // read the account, list apps (filtered) and use /apps/<one of them>/...
  router.use((req: Request, res: Response, next: (err?: any) => void): any => {
    const scopedAppIds: string[] = req.user && req.user.scopedAppIds;
    if (!scopedAppIds) {
      next();
      return;
    }

    if ((req.path === "/account" || req.path === "/apps") && req.method === "GET") {
      next();
      return;
    }

    const appPathMatch: RegExpMatchArray = req.path.match(/^\/apps\/([^/]+)(\/.*)?$/);
    if (!appPathMatch) {
      errorUtils.sendForbiddenError(res, "This access key is limited to specific apps and cannot be used for this request.");
      return;
    }

    let appName: string;
    try {
      appName = decodeURIComponent(appPathMatch[1]);
    } catch (error) {
      errorUtils.sendMalformedRequestError(res, "Invalid app name.");
      return;
    }

    nameResolver
      .resolveApp(req.user.id, appName)
      .then((app: storageTypes.App) => {
        if (scopedAppIds.indexOf(app.id) === -1) {
          errorUtils.sendForbiddenError(res, `This access key cannot be used for the app "${appName}".`);
          return;
        }

        next();
      })
      .catch((error: error.CodePushError) => errorUtils.restErrorHandler(res, error, next));
  });

  /** Best-effort audit entry for a change to an app. Never fails the request. */
  function recordAudit(
    req: Request,
    app: storageTypes.App,
    action: string,
    fields: { deploymentName?: string; label?: string; details?: any } = {}
  ): Promise<void> {
    return audit.recordAudit(storage, {
      time: Date.now(),
      action,
      accountId: req.user.id,
      actorEmail: audit.getActorEmail(app, req.user.id),
      appId: app.id,
      appName: app.name,
      deploymentName: fields.deploymentName,
      label: fields.label,
      details: fields.details,
      ip: getIpAddress(req),
      userAgent: req.header("User-Agent"),
    });
  }

  function isAppOwner(app: storageTypes.App): boolean {
    try {
      throwIfInvalidPermissions(app, storageTypes.Permissions.Owner);
      return true;
    } catch (error) {
      return false;
    }
  }

  /** Show an access key's app scope by app name, as GET /accessKeys does. */
  function withScopeAppNames(accountId: string, accessKey: any): Promise<any> {
    if (!accessKey || !accessKey.appScope) {
      if (accessKey) {
        delete accessKey.appScope;
      }

      return Promise.resolve(accessKey);
    }

    return storage.getApps(accountId).then((apps: storageTypes.App[]) => {
      let appIds: string[] = [];
      try {
        appIds = JSON.parse(accessKey.appScope) || [];
      } catch (parseError) {
        // A malformed scope gives no access; show it as no apps.
      }

      accessKey.apps = appIds.map((appId: string) => {
        const app: storageTypes.App = apps.find((candidate: storageTypes.App) => candidate.id === appId);
        return app ? app.name : appId;
      });
      delete accessKey.appScope;
      return accessKey;
    });
  }

  /** Best-effort, in the background: remove an app's webhooks. */
  function removeAppWebhooks(appId: string): void {
    webhooks.removeAllWebhooks(storage, appId).catch((error: any) => {
      console.error(`Failed to remove the webhooks of app ${appId}:`, error);
    });
  }

  /** Audit a release change and send it to the app's webhooks, in the background. */
  function recordReleaseEvent(
    req: Request,
    app: storageTypes.App,
    eventType: string,
    deploymentName: string,
    appPackage: storageTypes.Package,
    details?: any
  ): void {
    recordAudit(req, app, eventType, { deploymentName, label: appPackage && appPackage.label, details });
    webhooks.dispatchEvent(storage, app.id, {
      type: eventType,
      appName: app.name,
      deploymentName,
      release: appPackage ? converterUtils.toRestPackage(appPackage) : undefined,
      actor: audit.getActorEmail(app, req.user.id),
      details,
    });
  }

  /**
   * Enforce a deployment's release gates. Rejects with a 403 RestError when the request isn't allowed.
   * kind: "upload" for a direct release, "promote" for promoting into it, "rollback" or "patch".
   */
  function checkReleaseGates(req: Request, deployment: storageTypes.Deployment, kind: string): Promise<void> {
    if (kind === "upload" && deployment.requirePromotion) {
      return Promise.reject(
        errorUtils.restError(
          errorUtils.ErrorCode.Unauthorized,
          `The "${deployment.name}" deployment only accepts releases promoted from another deployment. Release to another deployment and promote it instead.`
        )
      );
    }

    if (!deployment.requireAccessKey) {
      return Promise.resolve();
    }

    const sessionCheck: Promise<boolean> =
      req.user.isSession !== undefined || !req.user.accessKey
        ? Promise.resolve(!!req.user.isSession)
        : storage
            .getAccessKeyAuthInfo(req.user.accessKey, /*resolveSessionFlag*/ true)
            .then((info: storageTypes.AccessKeyAuthInfo) => !!info.isSession);

    return sessionCheck.then((isSession: boolean) => {
      if (isSession) {
        throw errorUtils.restError(
          errorUtils.ErrorCode.Unauthorized,
          `The "${deployment.name}" deployment only accepts release changes made with an access key (e.g. from CI), not a login session.`
        );
      }
    });
  }

  router.get("/account", (req: Request, res: Response, next: (err?: any) => void): void => {
    const accountId: string = req.user.id;
    storage
      .getAccount(accountId)
      .then((storageAccount: storageTypes.Account) => {
        const restAccount: restTypes.Account = converterUtils.toRestAccount(storageAccount);
        res.send({ account: restAccount });
      })
      .catch((error: error.CodePushError) => errorUtils.restErrorHandler(res, error, next));
  });

  router.get("/accessKeys", (req: Request, res: Response, next: (err?: any) => void): void => {
    const accountId: string = req.user.id;

    storage
      .getAccessKeys(accountId)
      .then((accessKeys: storageTypes.AccessKey[]): void | Promise<void> => {
        accessKeys.sort((first: storageTypes.AccessKey, second: storageTypes.AccessKey) => {
          const firstTime = first.createdTime || 0;
          const secondTime = second.createdTime || 0;
          return firstTime - secondTime;
        });

        // Hide the actual key string and replace it with a message for legacy CLIs (up to 1.11.0-beta) that still try to display it
        accessKeys.forEach((accessKey: restTypes.AccessKey) => {
          accessKey.name = ACCESS_KEY_MASKING_STRING;
        });

        // Keys limited to some apps list those apps by name.
        if (!accessKeys.some((accessKey: storageTypes.AccessKey) => accessKey.appScope)) {
          res.send({ accessKeys: accessKeys });
          return;
        }

        return storage.getApps(accountId).then((apps: storageTypes.App[]) => {
          accessKeys.forEach((accessKey: storageTypes.AccessKey & restTypes.AccessKey) => {
            if (accessKey.appScope) {
              let appIds: string[] = [];
              try {
                appIds = JSON.parse(accessKey.appScope) || [];
              } catch (parseError) {
                // A malformed scope gives no access; show it as no apps.
              }

              accessKey.apps = appIds.map((appId: string) => {
                const app: storageTypes.App = apps.find((candidate: storageTypes.App) => candidate.id === appId);
                return app ? app.name : appId;
              });
            }

            delete accessKey.appScope;
          });

          res.send({ accessKeys: accessKeys });
        });
      })
      .catch((error: error.CodePushError) => errorUtils.restErrorHandler(res, error, next));
  });

  router.post("/accessKeys", (req: Request, res: Response, next: (err?: any) => void): void => {
    const accountId: string = req.user.id;
    const accessKeyRequest: restTypes.AccessKeyRequest = converterUtils.accessKeyRequestFromBody(req.body);
    if (!accessKeyRequest.name) {
      accessKeyRequest.name = security.generateSecureKey(accountId);
    }

    if (!accessKeyRequest.createdBy) {
      accessKeyRequest.createdBy = getIpAddress(req);
    }

    const validationErrors: validationUtils.ValidationError[] = validationUtils.validateAccessKeyRequest(
      accessKeyRequest,
      /*isUpdate=*/ false
    );

    if (validationErrors.length) {
      res.status(400).send(validationErrors);
      return;
    }

    const scopedAppNames: string[] = req.body && req.body.apps;
    if (
      scopedAppNames !== undefined &&
      (!Array.isArray(scopedAppNames) ||
        !scopedAppNames.length ||
        scopedAppNames.length > 100 ||
        scopedAppNames.some((name: any) => typeof name !== "string" || !name))
    ) {
      res.status(400).send(`"apps" must be a non-empty list of app names.`);
      return;
    }

    const accessKey: restTypes.AccessKey = <restTypes.AccessKey>(<restTypes.AccessKey>accessKeyRequest);

    accessKey.createdTime = new Date().getTime();
    accessKey.expires = accessKey.createdTime + (accessKeyRequest.ttl || DEFAULT_ACCESS_KEY_EXPIRY);
    delete accessKeyRequest.ttl;

    storage
      .getAccessKeys(accountId)
      .then((accessKeys: storageTypes.AccessKey[]): Promise<void> => {
        if (NameResolver.isDuplicate(accessKeys, accessKey.name)) {
          errorUtils.sendConflictError(res, `The access key "${accessKey.name}" already exists.`);
          return Promise.resolve();
        } else if (NameResolver.isDuplicate(accessKeys, accessKey.friendlyName)) {
          errorUtils.sendConflictError(res, `The access key "${accessKey.friendlyName}" already exists.`);
          return Promise.resolve();
        }

        const storageAccessKey: storageTypes.AccessKey = converterUtils.toStorageAccessKey(accessKey);
        const scopePromise: Promise<void> = scopedAppNames
          ? Promise.all(scopedAppNames.map((name: string) => nameResolver.resolveApp(accountId, name))).then(
              (apps: storageTypes.App[]) => {
                storageAccessKey.appScope = JSON.stringify(Array.from(new Set(apps.map((app: storageTypes.App) => app.id))));
                accessKey.apps = Array.from(new Set(apps.map((app: storageTypes.App) => app.name)));
              }
            )
          : Promise.resolve();

        return scopePromise
          .then(() => storage.addAccessKey(accountId, storageAccessKey))
          .then(() => {
            res.setHeader("Location", urlEncode([`/accessKeys/${accessKey.friendlyName}`]));
            res.status(201).send({ accessKey: accessKey });
          });
      })
      .catch((error: error.CodePushError) => errorUtils.restErrorHandler(res, error, next));
  });

  router.get("/accessKeys/:accessKeyName", (req: Request, res: Response, next: (err?: any) => void): any => {
    const accessKeyName: string = routeParam(req, "accessKeyName");
    const accountId: string = req.user.id;

    nameResolver
      .resolveAccessKey(accountId, accessKeyName)
      .then((accessKey: storageTypes.AccessKey): Promise<void> => {
        delete accessKey.name;
        return withScopeAppNames(accountId, accessKey).then((shown: any) => {
          res.send({ accessKey: shown });
        });
      })
      .catch((error: error.CodePushError) => errorUtils.restErrorHandler(res, error, next));
  });

  router.patch("/accessKeys/:accessKeyName", (req: Request, res: Response, next: (err?: any) => void): any => {
    const accountId: string = req.user.id;
    const accessKeyName: string = routeParam(req, "accessKeyName");
    const accessKeyRequest: restTypes.AccessKeyRequest = converterUtils.accessKeyRequestFromBody(req.body);

    const validationErrors: validationUtils.ValidationError[] = validationUtils.validateAccessKeyRequest(
      accessKeyRequest,
      /*isUpdate=*/ true
    );
    if (validationErrors.length) {
      res.status(400).send(validationErrors);
      return;
    }

    let updatedAccessKey: storageTypes.AccessKey;
    storage
      .getAccessKeys(accountId)
      .then((accessKeys: storageTypes.AccessKey[]): Promise<void> => {
        updatedAccessKey = NameResolver.findByName(accessKeys, accessKeyName);
        if (!updatedAccessKey) {
          throw errorUtils.restError(errorUtils.ErrorCode.NotFound, `The access key "${accessKeyName}" does not exist.`);
        }

        if (accessKeyRequest.friendlyName) {
          if (NameResolver.isDuplicate(accessKeys, accessKeyRequest.friendlyName)) {
            throw errorUtils.restError(
              errorUtils.ErrorCode.Conflict,
              `The access key "${accessKeyRequest.friendlyName}" already exists.`
            );
          }

          updatedAccessKey.friendlyName = accessKeyRequest.friendlyName;
          updatedAccessKey.description = updatedAccessKey.friendlyName;
        }

        if (accessKeyRequest.ttl !== undefined) {
          updatedAccessKey.expires = new Date().getTime() + accessKeyRequest.ttl;
        }

        return storage.updateAccessKey(accountId, updatedAccessKey);
      })
      .then((): Promise<void> => {
        delete updatedAccessKey.name;
        return withScopeAppNames(accountId, Object.assign({}, updatedAccessKey)).then((shown: any) => {
          res.send({ accessKey: shown });
        });
      })
      .catch((error: error.CodePushError) => errorUtils.restErrorHandler(res, error, next));
  });

  router.delete("/accessKeys/:accessKeyName", (req: Request, res: Response, next: (err?: any) => void): any => {
    const accountId: string = req.user.id;
    const accessKeyName: string = routeParam(req, "accessKeyName");

    nameResolver
      .resolveAccessKey(accountId, accessKeyName)
      .then((accessKey: storageTypes.AccessKey): Promise<void> => {
        return storage.removeAccessKey(accountId, accessKey.id);
      })
      .then((): void => {
        res.sendStatus(204);
      })
      .catch((error: error.CodePushError) => errorUtils.restErrorHandler(res, error, next))
  });

  router.delete("/sessions/:createdBy", (req: Request, res: Response, next: (err?: any) => void): any => {
    const accountId: string = req.user.id;
    const createdBy: string = routeParam(req, "createdBy");

    storage
      .getAccessKeys(accountId)
      .then((accessKeys: storageTypes.AccessKey[]) => {
        const accessKeyDeletionPromises: Promise<void>[] = [];
        accessKeys.forEach((accessKey: storageTypes.AccessKey) => {
          if (accessKey.isSession && accessKey.createdBy === createdBy) {
            accessKeyDeletionPromises.push(storage.removeAccessKey(accountId, accessKey.id));
          }
        });

        if (accessKeyDeletionPromises.length) {
          return Promise.all(accessKeyDeletionPromises);
        } else {
          throw errorUtils.restError(errorUtils.ErrorCode.NotFound, `There are no sessions associated with "${createdBy}."`);
        }
      })
      .then((): void => {
        res.sendStatus(204);
      })
      .catch((error: error.CodePushError) => errorUtils.restErrorHandler(res, error, next));
  });

  router.get("/apps", (req: Request, res: Response, next: (err?: any) => void): any => {
    const accountId: string = req.user.id;
    const scopedAppIds: string[] = req.user.scopedAppIds;
    storage
      .getApps(accountId)
      .then((apps: storageTypes.App[]) => {
        if (scopedAppIds) {
          apps = apps.filter((app: storageTypes.App) => scopedAppIds.indexOf(app.id) !== -1);
        }

        const restAppPromises: Promise<restTypes.App>[] = apps.map((app: storageTypes.App) => {
          return storage.getDeployments(accountId, app.id).then((deployments: storageTypes.Deployment[]) => {
            const deploymentNames: string[] = deployments.map((deployment: storageTypes.Deployment) => deployment.name);
            return converterUtils.toRestApp(app, app.name, deploymentNames);
          });
        });

        return Promise.all(restAppPromises);
      })
      .then((restApps: restTypes.App[]) => {
        res.send({ apps: converterUtils.sortAndUpdateDisplayNameOfRestAppsList(restApps) });
      })
      .catch((error: error.CodePushError) => errorUtils.restErrorHandler(res, error, next));
  });

  router.post("/apps", (req: Request, res: Response, next: (err?: any) => void): any => {
    const accountId: string = req.user.id;
    const appRequest: restTypes.AppCreationRequest = converterUtils.appCreationRequestFromBody(req.body);

    const validationErrors = validationUtils.validateApp(appRequest, /*isUpdate=*/ false);
    if (validationErrors.length) {
      errorUtils.sendMalformedRequestError(res, JSON.stringify(validationErrors));
    } else {
      storage
        .getApps(accountId)
        .then((apps: storageTypes.App[]): void | Promise<void> => {
          if (NameResolver.isDuplicate(apps, appRequest.name)) {
            errorUtils.sendConflictError(res, "An app named '" + appRequest.name + "' already exists.");
            return;
          }

          let storageApp: storageTypes.App = converterUtils.toStorageApp(appRequest, new Date().getTime());

          return storage
            .addApp(accountId, storageApp)
            .then((app: storageTypes.App): Promise<string[]> => {
              storageApp = app;
              if (!appRequest.manuallyProvisionDeployments) {
                const defaultDeployments: string[] = ["Production", "Staging"];
                const deploymentPromises: Promise<string>[] = defaultDeployments.map((deploymentName: string) => {
                  const deployment: storageTypes.Deployment = {
                    createdTime: new Date().getTime(),
                    name: deploymentName,
                    key: security.generateSecureKey(accountId),
                  };

                  return storage.addDeployment(accountId, storageApp.id, deployment).then(() => {
                    return deployment.name;
                  });
                });

                return Promise.all(deploymentPromises);
              }
            })
            .then((deploymentNames: string[]): void => {
              res.setHeader("Location", urlEncode([`/apps/${storageApp.name}`]));
              res.status(201).send({ app: converterUtils.toRestApp(storageApp, /*displayName=*/ storageApp.name, deploymentNames) });
            });
        })
        .catch((error: error.CodePushError) => errorUtils.restErrorHandler(res, error, next));
    }
  });

  router.get("/apps/:appName", (req: Request, res: Response, next: (err?: any) => void): any => {
    const accountId: string = req.user.id;
    const appName: string = routeParam(req, "appName");
    let storageApp: storageTypes.App;
    nameResolver
      .resolveApp(accountId, appName)
      .then((app: storageTypes.App) => {
        storageApp = app;
        return storage.getDeployments(accountId, app.id);
      })
      .then((deployments: storageTypes.Deployment[]) => {
        const deploymentNames: string[] = deployments.map((deployment) => deployment.name);
        res.send({ app: converterUtils.toRestApp(storageApp, /*displayName=*/ appName, deploymentNames) });
      })
      .catch((error: error.CodePushError) => errorUtils.restErrorHandler(res, error, next));
  });

  router.delete("/apps/:appName", (req: Request, res: Response, next: (err?: any) => void): any => {
    const accountId: string = req.user.id;
    const appName: string = routeParam(req, "appName");
    let appId: string;
    let invalidationError: Error;

    nameResolver
      .resolveApp(accountId, appName)
      .then((app: storageTypes.App) => {
        appId = app.id;
        throwIfInvalidPermissions(app, storageTypes.Permissions.Owner);
        return storage.getDeployments(accountId, appId);
      })
      .then((deployments: storageTypes.Deployment[]) => {
        const invalidationPromises: Promise<void>[] = deployments.map((deployment: storageTypes.Deployment) => {
          return invalidateCachedPackage(deployment.key);
        });

        return Promise.all(invalidationPromises).catch((error: Error) => {
          invalidationError = error; // Do not block app deletion on cache invalidation
        });
      })
      .then(() => {
        return storage.removeApp(accountId, appId);
      })
      .then(() => {
        res.sendStatus(204);
        removeAppWebhooks(appId);
        if (invalidationError) throw invalidationError;
      })
      .catch((error: error.CodePushError) => errorUtils.restErrorHandler(res, error, next));
  });

  router.patch("/apps/:appName", (req: Request, res: Response, next: (err?: any) => void): any => {
    const accountId: string = req.user.id;
    const appName: string = routeParam(req, "appName");
    const app: restTypes.App = converterUtils.appFromBody(req.body);

    storage
      .getApps(accountId)
      .then((apps: storageTypes.App[]): void | Promise<void> => {
        const existingApp: storageTypes.App = NameResolver.findByName(apps, appName);
        if (!existingApp) {
          errorUtils.sendNotFoundError(res, `App "${appName}" does not exist.`);
          return;
        }
        throwIfInvalidPermissions(existingApp, storageTypes.Permissions.Owner);

        if ((app.name || app.name === "") && app.name !== existingApp.name) {
          if (NameResolver.isDuplicate(apps, app.name)) {
            errorUtils.sendConflictError(res, "An app named '" + app.name + "' already exists.");
            return;
          }

          existingApp.name = app.name;
        }

        const renamedFrom: string = existingApp.name !== appName ? appName : undefined;
        const validationErrors = validationUtils.validateApp(existingApp, /*isUpdate=*/ true);
        if (validationErrors.length) {
          errorUtils.sendMalformedRequestError(res, JSON.stringify(validationErrors));
        } else {
          return storage
            .updateApp(accountId, existingApp)
            .then(() => {
              return storage.getDeployments(accountId, existingApp.id).then((deployments: storageTypes.Deployment[]) => {
                const deploymentNames: string[] = deployments.map((deployment: storageTypes.Deployment) => {
                  return deployment.name;
                });
                return converterUtils.toRestApp(existingApp, existingApp.name, deploymentNames);
              });
            })
            .then((restApp: restTypes.App) => {
              res.send({ app: restApp });
              if (renamedFrom) {
                recordAudit(req, existingApp, "app.renamed", { details: { from: renamedFrom, to: existingApp.name } });
              }
            });
        }
      })
      .catch((error: error.CodePushError) => errorUtils.restErrorHandler(res, error, next));
  });

  router.post("/apps/:appName/transfer/:email", (req: Request, res: Response, next: (err?: any) => void): any => {
    const accountId: string = req.user.id;
    const appName: string = routeParam(req, "appName");
    const email: string = routeParam(req, "email");

    if (isPrototypePollutionKey(email)) {
      return res.status(400).send("Invalid email parameter");
    }

    nameResolver
      .resolveApp(accountId, appName)
      .then((app: storageTypes.App) => {
        throwIfInvalidPermissions(app, storageTypes.Permissions.Owner);
        return storage.transferApp(accountId, app.id, email).then(() => {
          res.sendStatus(201);
          recordAudit(req, app, "app.transferred", { details: { to: email } });
          // Webhooks were set up by the previous owner; the new owner adds their own.
          removeAppWebhooks(app.id);
        });
      })
      .catch((error: error.CodePushError) => errorUtils.restErrorHandler(res, error, next));
  });

  router.post("/apps/:appName/collaborators/:email", (req: Request, res: Response, next: (err?: any) => void): any => {
    const accountId: string = req.user.id;
    const appName: string = routeParam(req, "appName");
    const email: string = routeParam(req, "email");

    if (isPrototypePollutionKey(email)) {
      return res.status(400).send("Invalid email parameter");
    }

    nameResolver
      .resolveApp(accountId, appName)
      .then((app: storageTypes.App) => {
        throwIfInvalidPermissions(app, storageTypes.Permissions.Owner);
        // Older CLIs send no body: they add a Collaborator, as before.
        const permission: string = (req.body && req.body.permission) || storageTypes.Permissions.Collaborator;
        return storage.addCollaborator(accountId, app.id, email, permission).then(() => {
          res.sendStatus(201);
          recordAudit(req, app, "collaborator.added", { details: { email, permission } });
        });
      })
      .catch((error: error.CodePushError) => errorUtils.restErrorHandler(res, error, next));
  });

  router.get("/apps/:appName/collaborators", (req: Request, res: Response, next: (err?: any) => void): any => {
    const accountId: string = req.user.id;
    const appName: string = routeParam(req, "appName");

    nameResolver
      .resolveApp(accountId, appName)
      .then((app: storageTypes.App) => {
        throwIfInvalidPermissions(app, storageTypes.Permissions.Viewer);
        return storage.getCollaborators(accountId, app.id);
      })
      .then((retrievedMap: storageTypes.CollaboratorMap) => {
        res.send({ collaborators: converterUtils.toRestCollaboratorMap(retrievedMap) });
      })
      .catch((error: error.CodePushError) => errorUtils.restErrorHandler(res, error, next));
  });

  router.delete("/apps/:appName/collaborators/:email", (req: Request, res: Response, next: (err?: any) => void): any => {
    const accountId: string = req.user.id;
    const appName: string = routeParam(req, "appName");
    const email: string = routeParam(req, "email");

    if (isPrototypePollutionKey(email)) {
      return res.status(400).send("Invalid email parameter");
    }

    nameResolver
      .resolveApp(accountId, appName)
      .then((app: storageTypes.App) => {
        const isAttemptingToRemoveSelf: boolean =
          app.collaborators && email && app.collaborators[email] && app.collaborators[email].isCurrentAccount;
        throwIfInvalidPermissions(
          app,
          // Any member, including a Viewer, may leave an app.
          isAttemptingToRemoveSelf ? storageTypes.Permissions.Viewer : storageTypes.Permissions.Owner
        );
        return storage.removeCollaborator(accountId, app.id, email).then(() => {
          res.sendStatus(204);
          recordAudit(req, app, "collaborator.removed", { details: { email } });
        });
      })
      .catch((error: error.CodePushError) => errorUtils.restErrorHandler(res, error, next));
  });

  router.patch("/apps/:appName/collaborators/:email", (req: Request, res: Response, next: (err?: any) => void): any => {
    const accountId: string = req.user.id;
    const appName: string = routeParam(req, "appName");
    const email: string = routeParam(req, "email");
    const permission: string = req.body && req.body.permission;

    if (isPrototypePollutionKey(email)) {
      return res.status(400).send("Invalid email parameter");
    }

    if (permission !== storageTypes.Permissions.Collaborator && permission !== storageTypes.Permissions.Viewer) {
      errorUtils.sendMalformedRequestError(res, `"permission" must be "Collaborator" or "Viewer".`);
      return;
    }

    nameResolver
      .resolveApp(accountId, appName)
      .then((app: storageTypes.App) => {
        throwIfInvalidPermissions(app, storageTypes.Permissions.Owner);
        return storage.updateCollaboratorPermission(accountId, app.id, email, permission).then(() => {
          res.sendStatus(204);
          recordAudit(req, app, "collaborator.updated", { details: { email, permission } });
        });
      })
      .catch((error: error.CodePushError) => errorUtils.restErrorHandler(res, error, next));
  });

  router.get("/apps/:appName/deployments", (req: Request, res: Response, next: (err?: any) => void): any => {
    const accountId: string = req.user.id;
    const appName: string = routeParam(req, "appName");
    let appId: string;

    nameResolver
      .resolveApp(accountId, appName)
      .then((app: storageTypes.App) => {
        appId = app.id;
        throwIfInvalidPermissions(app, storageTypes.Permissions.Viewer);
        return storage.getDeployments(accountId, appId);
      })
      .then((deployments: storageTypes.Deployment[]) => {
        deployments.sort((first: restTypes.Deployment, second: restTypes.Deployment) => {
          return first.name.localeCompare(second.name);
        });

        // Same shape as before; the settings appear only when on, as in GET of one deployment.
        const shown: any[] = deployments.map((deployment: storageTypes.Deployment) => {
          const restSettings: restTypes.Deployment = converterUtils.toRestDeployment(deployment);
          const listed: any = Object.assign({}, deployment);
          delete listed.requirePromotion;
          delete listed.requireAccessKey;
          delete listed.autoDisableFailureRate;
          delete listed.autoDisableMinReports;
          ["requirePromotion", "requireAccessKey", "autoDisable"].forEach((field: string) => {
            if ((<any>restSettings)[field] !== undefined) {
              listed[field] = (<any>restSettings)[field];
            }
          });
          return listed;
        });

        res.send({ deployments: shown });
      })
      .catch((error: error.CodePushError) => errorUtils.restErrorHandler(res, error, next));
  });

  router.post("/apps/:appName/deployments", (req: Request, res: Response, next: (err?: any) => void): any => {
    const accountId: string = req.user.id;
    const appName: string = routeParam(req, "appName");
    let appId: string;
    let storageApp: storageTypes.App;
    let restDeployment: restTypes.Deployment = converterUtils.deploymentFromBody(req.body);

    const validationErrors = validationUtils.validateDeployment(restDeployment, /*isUpdate=*/ false);
    if (validationErrors.length) {
      errorUtils.sendMalformedRequestError(res, JSON.stringify(validationErrors));
      return;
    }

    const storageDeployment: storageTypes.Deployment = converterUtils.toStorageDeployment(restDeployment, new Date().getTime());
    nameResolver
      .resolveApp(accountId, appName)
      .then((app: storageTypes.App) => {
        appId = app.id;
        storageApp = app;
        throwIfInvalidPermissions(app, storageTypes.Permissions.Owner);
        return storage.getDeployments(accountId, app.id);
      })
      .then((deployments: storageTypes.Deployment[]): void | Promise<void> => {
        if (NameResolver.isDuplicate(deployments, restDeployment.name)) {
          errorUtils.sendConflictError(res, "A deployment named '" + restDeployment.name + "' already exists.");
          return;
        }

        // Allow the deployment key to be specified on creation, if desired
        storageDeployment.key = restDeployment.key || security.generateSecureKey(accountId);

        return storage.addDeployment(accountId, appId, storageDeployment).then((deploymentId: string): void => {
          restDeployment = converterUtils.toRestDeployment(storageDeployment);
          res.setHeader("Location", urlEncode([`/apps/${appName}/deployments/${restDeployment.name}`]));
          res.status(201).send({ deployment: restDeployment });
          recordAudit(req, storageApp, "deployment.created", { deploymentName: restDeployment.name });
        });
      })
      .catch((error: error.CodePushError) => errorUtils.restErrorHandler(res, error, next));
  });

  router.get("/apps/:appName/deployments/:deploymentName", (req: Request, res: Response, next: (err?: any) => void): any => {
    const accountId: string = req.user.id;
    const appName: string = routeParam(req, "appName");
    const deploymentName: string = routeParam(req, "deploymentName");
    let appId: string;

    nameResolver
      .resolveApp(accountId, appName)
      .then((app: storageTypes.App) => {
        appId = app.id;
        throwIfInvalidPermissions(app, storageTypes.Permissions.Viewer);
        return nameResolver.resolveDeployment(accountId, appId, deploymentName);
      })
      .then((deployment: storageTypes.Deployment) => {
        const restDeployment: restTypes.Deployment = converterUtils.toRestDeployment(deployment);
        res.send({ deployment: restDeployment });
      })
      .catch((error: error.CodePushError) => errorUtils.restErrorHandler(res, error, next));
  });

  router.delete("/apps/:appName/deployments/:deploymentName", (req: Request, res: Response, next: (err?: any) => void): any => {
    const accountId: string = req.user.id;
    const appName: string = routeParam(req, "appName");
    const deploymentName: string = routeParam(req, "deploymentName");
    let appId: string;
    let deploymentId: string;
    let storageApp: storageTypes.App;

    nameResolver
      .resolveApp(accountId, appName)
      .then((app: storageTypes.App) => {
        appId = app.id;
        storageApp = app;
        throwIfInvalidPermissions(app, storageTypes.Permissions.Owner);
        return nameResolver.resolveDeployment(accountId, appId, deploymentName);
      })
      .then((deployment: storageTypes.Deployment) => {
        deploymentId = deployment.id;
        return invalidateCachedPackage(deployment.key);
      })
      .then(() => {
        return storage.removeDeployment(accountId, appId, deploymentId);
      })
      .then(() => {
        res.sendStatus(204);
        recordAudit(req, storageApp, "deployment.removed", { deploymentName });
      })
      .catch((error: error.CodePushError) => errorUtils.restErrorHandler(res, error, next));
  });

  router.patch("/apps/:appName/deployments/:deploymentName", (req: Request, res: Response, next: (err?: any) => void): any => {
    const accountId: string = req.user.id;
    const appName: string = routeParam(req, "appName");
    const deploymentName: string = routeParam(req, "deploymentName");
    let appId: string;
    let restDeployment: restTypes.Deployment = converterUtils.deploymentFromBody(req.body);

    const validationErrors = validationUtils.validateDeployment(restDeployment, /*isUpdate=*/ true);
    if (validationErrors.length) {
      errorUtils.sendMalformedRequestError(res, JSON.stringify(validationErrors));
      return;
    }

    // Release gates and auto-disable (optional; a body with only "name" changes no setting).
    const settings: DeploymentSettingsUpdate = parseDeploymentSettings(req.body);
    if (settings.error) {
      errorUtils.sendMalformedRequestError(res, settings.error);
      return;
    }

    let storageApp: storageTypes.App;

    nameResolver
      .resolveApp(accountId, appName)
      .then((app: storageTypes.App) => {
        appId = app.id;
        storageApp = app;
        throwIfInvalidPermissions(app, storageTypes.Permissions.Owner);
        return storage.getDeployments(accountId, app.id);
      })
      .then((storageDeployments: storageTypes.Deployment[]): void | Promise<void> => {
        const storageDeployment: storageTypes.Deployment = NameResolver.findByName(storageDeployments, deploymentName);

        if (!storageDeployment) {
          errorUtils.sendNotFoundError(res, `Deployment "${deploymentName}" does not exist.`);
          return;
        }

        if ((restDeployment.name || restDeployment.name === "") && restDeployment.name !== storageDeployment.name) {
          if (NameResolver.isDuplicate(storageDeployments, restDeployment.name)) {
            errorUtils.sendConflictError(res, "A deployment named '" + restDeployment.name + "' already exists.");
            return;
          }
          storageDeployment.name = restDeployment.name;
        }

        Object.keys(settings.changes).forEach((field: string) => {
          (<any>storageDeployment)[field] = settings.changes[field];
        });

        restDeployment = converterUtils.toRestDeployment(storageDeployment);
        return storage.updateDeployment(accountId, appId, storageDeployment).then(() => {
          res.send({ deployment: restDeployment });
          recordAudit(req, storageApp, "deployment.updated", {
            deploymentName: storageDeployment.name,
            details: { from: deploymentName !== storageDeployment.name ? deploymentName : undefined, ...settings.changes },
          });
        });
      })
      .catch((error: error.CodePushError) => errorUtils.restErrorHandler(res, error, next));
  });

  router.patch("/apps/:appName/deployments/:deploymentName/release", (req: Request, res: Response, next: (err?: any) => void): any => {
    const accountId: string = req.user.id;
    const appName: string = routeParam(req, "appName");
    const deploymentName: string = routeParam(req, "deploymentName");
    const info: restTypes.PackageInfo = req.body.packageInfo || {};
    const validationErrors: validationUtils.ValidationError[] = validationUtils.validatePackageInfo(info, /*allOptional*/ true);
    if (validationErrors.length) {
      errorUtils.sendMalformedRequestError(res, JSON.stringify(validationErrors));
      return;
    }

    let updateRelease: boolean = false;
    let storageDeployment: storageTypes.Deployment;
    let appId: string;
    let storageApp: storageTypes.App;

    nameResolver
      .resolveApp(accountId, appName)
      .then((app: storageTypes.App) => {
        appId = app.id;
        storageApp = app;
        throwIfInvalidPermissions(app, storageTypes.Permissions.Collaborator);
        return storage.getDeployments(accountId, app.id);
      })
      .then((storageDeployments: storageTypes.Deployment[]) => {
        storageDeployment = NameResolver.findByName(storageDeployments, deploymentName);

        if (!storageDeployment) {
          throw errorUtils.restError(errorUtils.ErrorCode.NotFound, `Deployment "${deploymentName}" does not exist.`);
        }

        return checkReleaseGates(req, storageDeployment, "patch");
      })
      .then(() => {
        // Hold the history lock from read to write, so a concurrent release or patch
        // can't be overwritten by this one.
        return storage.withPackageHistoryLock(storageDeployment.id, () =>
          storage.getPackageHistory(accountId, appId, storageDeployment.id).then((packageHistory: storageTypes.Package[]) => {
            if (!packageHistory.length) {
              throw errorUtils.restError(errorUtils.ErrorCode.NotFound, "Deployment has no releases.");
            }

            const packageToUpdate: storageTypes.Package = info.label
              ? getPackageFromLabel(packageHistory, info.label)
              : packageHistory[packageHistory.length - 1];

            if (!packageToUpdate) {
              throw errorUtils.restError(errorUtils.ErrorCode.NotFound, "Release not found for given label.");
            }

            const newIsDisabled: boolean = info.isDisabled;
            if (validationUtils.isDefined(newIsDisabled) && packageToUpdate.isDisabled !== newIsDisabled) {
              packageToUpdate.isDisabled = newIsDisabled;
              updateRelease = true;
            }

            const newIsMandatory: boolean = info.isMandatory;
            if (validationUtils.isDefined(newIsMandatory) && packageToUpdate.isMandatory !== newIsMandatory) {
              packageToUpdate.isMandatory = newIsMandatory;
              updateRelease = true;
            }

            // isDefined, not truthiness, so a description can be cleared by patching it to "".
            if (validationUtils.isDefined(info.description) && packageToUpdate.description !== info.description) {
              packageToUpdate.description = info.description;
              updateRelease = true;
            }

            const newRolloutValue: number = info.rollout;
            if (validationUtils.isDefined(newRolloutValue)) {
              let errorMessage: string;
              if (!isUnfinishedRollout(packageToUpdate.rollout)) {
                errorMessage = "Cannot update rollout value for a completed rollout release.";
              } else if (packageToUpdate.rollout >= newRolloutValue) {
                errorMessage = `Rollout value must be greater than "${packageToUpdate.rollout}", the existing value.`;
              }

              if (errorMessage) {
                throw errorUtils.restError(errorUtils.ErrorCode.Conflict, errorMessage);
              }

              packageToUpdate.rollout = newRolloutValue === 100 ? null : newRolloutValue;
              updateRelease = true;
            }

            const newAppVersion: string = info.appVersion;
            if (newAppVersion && packageToUpdate.appVersion !== newAppVersion) {
              packageToUpdate.appVersion = newAppVersion;
              updateRelease = true;
            }

            if (updateRelease) {
              return storage.updatePackageHistory(accountId, appId, storageDeployment.id, packageHistory).then(() => {
                res.send({ package: converterUtils.toRestPackage(packageToUpdate) });
                recordReleaseEvent(req, storageApp, "release.updated", storageDeployment.name, packageToUpdate, { changes: info });
                return invalidateCachedPackage(storageDeployment.key);
              });
            } else {
              res.sendStatus(204);
            }
          })
        );
      })
      .catch((error: error.CodePushError) => errorUtils.restErrorHandler(res, error, next));
  });

  const releaseRateLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutes
    // limit each IP to 100 requests per windowMs
    // ignore limits during testing
    max: process.env.NODE_ENV === 'test' ? 999999999 : 100, 
  });

  router.post("/apps/:appName/deployments/:deploymentName/release", releaseRateLimiter, fileUploadMiddleware, idempotent, (req: Request, res: Response, next: (err?: any) => void): any => {
    const accountId: string = req.user.id;
    const appName: string = routeParam(req, "appName");
    const deploymentName: string = routeParam(req, "deploymentName");
    const file: any = getFileWithField(req, "package");

    if (!file || !file.path) {
      removeUploadedFiles(req);
      errorUtils.sendMalformedRequestError(res, "A deployment package must include a file.");
      return;
    }

    const filePath: string = file.path;
    const restPackage: restTypes.Package = tryJSON(req.body.packageInfo) || {};
    const validationErrors: validationUtils.ValidationError[] = validationUtils.validatePackageInfo(
      restPackage,
      /*allOptional*/ false
    );
    if (validationErrors.length) {
      removeUploadedFiles(req);
      errorUtils.sendMalformedRequestError(res, JSON.stringify(validationErrors));
      return;
    }

    fs.stat(filePath, (err: NodeJS.ErrnoException, stats: fs.Stats): void => {
      if (err) {
        removeUploadedFiles(req);
        errorUtils.sendUnknownError(res, err, next);
        return;
      }

      // These variables are for hoisting promise results and flattening the following promise chain.
      let appId: string;
      let storageApp: storageTypes.App;
      let deploymentToReleaseTo: storageTypes.Deployment;
      let storagePackage: storageTypes.Package;
      let lastPackageHashWithSameAppVersion: string;
      let newManifest: PackageManifest;

      nameResolver
        .resolveApp(accountId, appName)
        .then((app: storageTypes.App) => {
          appId = app.id;
          storageApp = app;
          throwIfInvalidPermissions(app, storageTypes.Permissions.Collaborator);
          return nameResolver.resolveDeployment(accountId, appId, deploymentName);
        })
        .then((deployment: storageTypes.Deployment) => {
          deploymentToReleaseTo = deployment;
          return checkReleaseGates(req, deployment, "upload");
        })
        .then(() => {
          const deployment: storageTypes.Deployment = deploymentToReleaseTo;
          const existingPackage: storageTypes.Package = deployment.package;
          if (existingPackage && isUnfinishedRollout(existingPackage.rollout) && !existingPackage.isDisabled) {
            throw errorUtils.restError(
              errorUtils.ErrorCode.Conflict,
              "Please update the previous release to 100% rollout before releasing a new package."
            );
          }

          return storage.getPackageHistory(accountId, appId, deploymentToReleaseTo.id);
        })
        .then((history: storageTypes.Package[]) => {
          lastPackageHashWithSameAppVersion = getLastPackageHashWithSameAppVersion(history, restPackage.appVersion);
          return hashUtils.generatePackageManifestFromZip(filePath);
        })
        .then((manifest?: PackageManifest) => {
          if (manifest) {
            newManifest = manifest;
            // If update is a zip, generate a packageHash using the manifest, since
            // that more accurately represents the contents of each file in the zip.
            return newManifest.computePackageHash();
          } else {
            // Update is not a zip (flat file), generate the packageHash over the
            // entire file contents.
            return hashUtils.hashFile(filePath);
          }
        })
        .then((packageHash: string) => {
          restPackage.packageHash = packageHash;
          if (restPackage.packageHash === lastPackageHashWithSameAppVersion) {
            throw errorUtils.restError(
              errorUtils.ErrorCode.Conflict,
              "The uploaded package was not released because it is identical to the contents of the specified deployment's current release."
            );
          }

          return storage.addBlob(security.generateSecureKey(accountId), fs.createReadStream(filePath), stats.size);
        })
        .then((blobId: string) => storage.getBlobUrl(blobId))
        .then((blobUrl: string) => {
          restPackage.blobUrl = blobUrl;
          restPackage.size = stats.size;

          // If newManifest is null/undefined, then the package is not a valid ZIP file.
          if (newManifest) {
            const json: string = newManifest.serialize();
            const readStream: stream.Readable = streamifier.createReadStream(json);

            return storage.addBlob(security.generateSecureKey(accountId), readStream, json.length);
          }

          return Promise.resolve(null);
        })
        .then((blobId?: string) => {
          if (blobId) {
            return storage.getBlobUrl(blobId);
          }

          return Promise.resolve(null);
        })
        .then((manifestBlobUrl?: string) => {
          storagePackage = converterUtils.toStoragePackage(restPackage);
          if (manifestBlobUrl) {
            storagePackage.manifestBlobUrl = manifestBlobUrl;
          }

          storagePackage.releaseMethod = storageTypes.ReleaseMethod.Upload;
          storagePackage.uploadTime = new Date().getTime();
          return storage.commitPackage(accountId, appId, deploymentToReleaseTo.id, storagePackage);
        })
        .then((committedPackage: storageTypes.Package): Promise<void> => {
          storagePackage.label = committedPackage.label;
          const restPackage: restTypes.Package = converterUtils.toRestPackage(committedPackage);

          res.setHeader("Location", urlEncode([`/apps/${appName}/deployments/${deploymentName}`]));
          res.status(201).send({ package: restPackage }); // Send response without blocking on cleanup
          recordReleaseEvent(req, storageApp, "release.created", deploymentName, committedPackage);

          return invalidateCachedPackage(deploymentToReleaseTo.key);
        })
        // The response is already sent: a diff failure must not reach the route's error handler
        // (it would try to respond again and crash the process). Devices get the full package.
        .then(() => processDiffInBackground(accountId, appId, deploymentToReleaseTo.id, storagePackage))
        .finally((): void => {
          // Cleanup; any errors before this point will still pass to the catch() block.
          // This also removes any extra files the request uploaded besides "package".
          removeUploadedFiles(req);
        })
        .catch((error: error.CodePushError) => errorUtils.restErrorHandler(res, error, next));
    });
  });

  router.delete(
    "/apps/:appName/deployments/:deploymentName/history",
    (req: Request, res: Response, next: (err?: any) => void): any => {
      const accountId: string = req.user.id;
      const appName: string = routeParam(req, "appName");
      const deploymentName: string = routeParam(req, "deploymentName");
      let appId: string;
      let deploymentToGetHistoryOf: storageTypes.Deployment;
      let storageApp: storageTypes.App;

      nameResolver
        .resolveApp(accountId, appName)
        .then((app: storageTypes.App): Promise<storageTypes.Deployment> => {
          appId = app.id;
          storageApp = app;
          throwIfInvalidPermissions(app, storageTypes.Permissions.Owner);
          return nameResolver.resolveDeployment(accountId, appId, deploymentName);
        })
        .then((deployment: storageTypes.Deployment): Promise<void> => {
          deploymentToGetHistoryOf = deployment;
          return storage.clearPackageHistory(accountId, appId, deploymentToGetHistoryOf.id);
        })
        .then(() => {
          if (redisManager.isEnabled) {
            return redisManager.clearMetricsForDeploymentKey(deploymentToGetHistoryOf.key);
          } else {
            return Promise.resolve();
          }
        })
        .then(() => {
          res.sendStatus(204);
          recordAudit(req, storageApp, "deployment.history_cleared", { deploymentName });
          return invalidateCachedPackage(deploymentToGetHistoryOf.key);
        })
        .catch((error: error.CodePushError) => errorUtils.restErrorHandler(res, error, next));
    }
  );

  router.get("/apps/:appName/deployments/:deploymentName/history", (req: Request, res: Response, next: (err?: any) => void): any => {
    const accountId: string = req.user.id;
    const appName: string = routeParam(req, "appName");
    const deploymentName: string = routeParam(req, "deploymentName");
    let appId: string;

    nameResolver
      .resolveApp(accountId, appName)
      .then((app: storageTypes.App) => {
        appId = app.id;
        throwIfInvalidPermissions(app, storageTypes.Permissions.Viewer);
        return nameResolver.resolveDeployment(accountId, appId, deploymentName);
      })
      .then((deployment: storageTypes.Deployment): Promise<storageTypes.Package[]> => {
        return storage.getPackageHistory(accountId, appId, deployment.id);
      })
      .then((packageHistory: storageTypes.Package[]) => {
        res.send({ history: packageHistory });
      })
      .catch((error: error.CodePushError) => errorUtils.restErrorHandler(res, error, next));
  });

  router.get("/apps/:appName/deployments/:deploymentName/metrics", (req: Request, res: Response, next: (err?: any) => void): any => {
    if (!redisManager.isEnabled) {
      res.send({ metrics: {} });
    } else {
      const accountId: string = req.user.id;
      const appName: string = routeParam(req, "appName");
      const deploymentName: string = routeParam(req, "deploymentName");
      let appId: string;

      nameResolver
        .resolveApp(accountId, appName)
        .then((app: storageTypes.App) => {
          appId = app.id;
          throwIfInvalidPermissions(app, storageTypes.Permissions.Viewer);
          return nameResolver.resolveDeployment(accountId, appId, deploymentName);
        })
        .then((deployment: storageTypes.Deployment): Promise<redis.DeploymentMetrics> => {
          return redisManager.getMetricsWithDeploymentKey(deployment.key);
        })
        .then((metrics: redis.DeploymentMetrics) => {
          const deploymentMetrics: restTypes.DeploymentMetrics = converterUtils.toRestDeploymentMetrics(metrics);
          res.send({ metrics: deploymentMetrics });
        })
        .catch((error: error.CodePushError) => errorUtils.restErrorHandler(res, error, next));
    }
  });

  router.post(
    "/apps/:appName/deployments/:sourceDeploymentName/promote/:destDeploymentName",
    idempotent,
    (req: Request, res: Response, next: (err?: any) => void): any => {
      const accountId: string = req.user.id;
      const appName: string = routeParam(req, "appName");
      const sourceDeploymentName: string = routeParam(req, "sourceDeploymentName");
      const destDeploymentName: string = routeParam(req, "destDeploymentName");
      const info: restTypes.PackageInfo = req.body.packageInfo || {};
      const validationErrors: validationUtils.ValidationError[] = validationUtils.validatePackageInfo(info, /*allOptional*/ true);
      if (validationErrors.length) {
        errorUtils.sendMalformedRequestError(res, JSON.stringify(validationErrors));
        return;
      }

      let appId: string;
      let storageApp: storageTypes.App;
      let destDeployment: storageTypes.Deployment;
      let sourcePackage: storageTypes.Package;

      nameResolver
        .resolveApp(accountId, appName)
        .then((app: storageTypes.App) => {
          appId = app.id;
          storageApp = app;
          throwIfInvalidPermissions(app, storageTypes.Permissions.Collaborator);
          // Get source and dest manifests in parallel.
          return Promise.all([
            nameResolver.resolveDeployment(accountId, appId, sourceDeploymentName),
            nameResolver.resolveDeployment(accountId, appId, destDeploymentName),
          ]);
        })
        .then(([sourceDeployment, destinationDeployment]) => {
          destDeployment = destinationDeployment;
          return checkReleaseGates(req, destinationDeployment, "promote").then(() => sourceDeployment);
        })
        .then((sourceDeployment: storageTypes.Deployment) => {

          if (info.label) {
            return storage.getPackageHistory(accountId, appId, sourceDeployment.id).then((sourceHistory: storageTypes.Package[]) => {
              sourcePackage = getPackageFromLabel(sourceHistory, info.label);
            });
          } else {
            sourcePackage = sourceDeployment.package;
          }
        })
        .then(() => {
          const destPackage: storageTypes.Package = destDeployment.package;

          if (!sourcePackage) {
            throw errorUtils.restError(errorUtils.ErrorCode.NotFound, "Cannot promote from a deployment with no enabled releases.");
          } else if (validationUtils.isDefined(info.rollout) && !validationUtils.isValidRolloutField(info.rollout)) {
            throw errorUtils.restError(
              errorUtils.ErrorCode.MalformedRequest,
              "Rollout value must be an integer between 1 and 100, inclusive."
            );
          } else if (destPackage && isUnfinishedRollout(destPackage.rollout) && !destPackage.isDisabled) {
            throw errorUtils.restError(
              errorUtils.ErrorCode.Conflict,
              "Cannot promote to an unfinished rollout release unless it is already disabled."
            );
          }

          return storage.getPackageHistory(accountId, appId, destDeployment.id);
        })
        .then((destHistory: storageTypes.Package[]) => {
          // The promoted release targets info.appVersion when given, so compare against that.
          const promotedAppVersion: string = info.appVersion ? info.appVersion : sourcePackage.appVersion;
          if (sourcePackage.packageHash === getLastPackageHashWithSameAppVersion(destHistory, promotedAppVersion)) {
            throw errorUtils.restError(
              errorUtils.ErrorCode.Conflict,
              "The uploaded package was not promoted because it is identical to the contents of the targeted deployment's current release."
            );
          }

          const isMandatory: boolean = validationUtils.isDefined(info.isMandatory) ? info.isMandatory : sourcePackage.isMandatory;
          const newPackage: storageTypes.Package = {
            appVersion: promotedAppVersion,
            blobUrl: sourcePackage.blobUrl,
            description: info.description || sourcePackage.description,
            isDisabled: validationUtils.isDefined(info.isDisabled) ? info.isDisabled : sourcePackage.isDisabled,
            isMandatory: isMandatory,
            manifestBlobUrl: sourcePackage.manifestBlobUrl,
            packageHash: sourcePackage.packageHash,
            rollout: info.rollout || null,
            size: sourcePackage.size,
            uploadTime: new Date().getTime(),
            releaseMethod: storageTypes.ReleaseMethod.Promote,
            originalLabel: sourcePackage.label,
            originalDeployment: sourceDeploymentName,
          };

          return storage
            .commitPackage(accountId, appId, destDeployment.id, newPackage)
            .then((committedPackage: storageTypes.Package): Promise<void> => {
              newPackage.label = committedPackage.label;
              const restPackage: restTypes.Package = converterUtils.toRestPackage(committedPackage);
              res.setHeader("Location", urlEncode([`/apps/${appName}/deployments/${destDeploymentName}`]));
              res.status(201).send({ package: restPackage });
              recordReleaseEvent(req, storageApp, "release.promoted", destDeploymentName, committedPackage, {
                sourceDeployment: sourceDeploymentName,
              });
              return invalidateCachedPackage(destDeployment.key);
            })
            // Diff the package as it was promoted (destination label and appVersion), not the
            // source package, so the diffs are taken from releases for the right binary versions.
            .then(() => processDiffInBackground(accountId, appId, destDeployment.id, newPackage));
        })
        .catch((error: error.CodePushError) => errorUtils.restErrorHandler(res, error, next));
    }
  );

  router.post(
    "/apps/:appName/deployments/:deploymentName/rollback{/:targetRelease}",
    idempotent,
    (req: Request, res: Response, next: (err?: any) => void): any => {
      const accountId: string = req.user.id;
      const appName: string = routeParam(req, "appName");
      const deploymentName: string = routeParam(req, "deploymentName");
      let appId: string;
      let storageApp: storageTypes.App;
      let deploymentToRollback: storageTypes.Deployment;
      const targetRelease: string = routeParam(req, "targetRelease");
      let destinationPackage: storageTypes.Package;

      nameResolver
        .resolveApp(accountId, appName)
        .then((app: storageTypes.App) => {
          appId = app.id;
          storageApp = app;
          throwIfInvalidPermissions(app, storageTypes.Permissions.Collaborator);
          return nameResolver.resolveDeployment(accountId, appId, deploymentName);
        })
        .then((deployment: storageTypes.Deployment): Promise<storageTypes.Package[]> => {
          deploymentToRollback = deployment;
          return checkReleaseGates(req, deployment, "rollback").then(() => storage.getPackageHistory(accountId, appId, deployment.id));
        })
        .then((packageHistory: storageTypes.Package[]) => {
          const selection: RollbackSelection = selectRollbackTarget(packageHistory, targetRelease);
          if (selection.error) {
            errorUtils.restErrorHandler(res, selection.error, next);
            return;
          }

          destinationPackage = selection.target;
          const newPackage: storageTypes.Package = {
            appVersion: destinationPackage.appVersion,
            blobUrl: destinationPackage.blobUrl,
            description: destinationPackage.description,
            diffPackageMap: destinationPackage.diffPackageMap,
            // A rollback makes this release live again, so it is always published enabled
            // (and at 100%, since rollout is not copied), even if the original was disabled.
            isDisabled: false,
            isMandatory: destinationPackage.isMandatory,
            manifestBlobUrl: destinationPackage.manifestBlobUrl,
            packageHash: destinationPackage.packageHash,
            size: destinationPackage.size,
            uploadTime: new Date().getTime(),
            releaseMethod: storageTypes.ReleaseMethod.Rollback,
            originalLabel: destinationPackage.label,
          };

          return storage.commitPackage(accountId, appId, deploymentToRollback.id, newPackage).then((committedPackage: storageTypes.Package): Promise<void> => {
            const restPackage: restTypes.Package = converterUtils.toRestPackage(newPackage);
            res.setHeader("Location", urlEncode([`/apps/${appName}/deployments/${deploymentName}`]));
            res.status(201).send({ package: restPackage });
            recordReleaseEvent(req, storageApp, "release.rolled_back", deploymentName, committedPackage, {
              rolledBackTo: destinationPackage.label,
            });
            return invalidateCachedPackage(deploymentToRollback.key);
          });
        })
        .catch((error: error.CodePushError) => errorUtils.restErrorHandler(res, error, next));
    }
  );

  // ---- Audit log ----

  router.get("/apps/:appName/audit", (req: Request, res: Response, next: (err?: any) => void): any => {
    const accountId: string = req.user.id;
    const limit: number = parseInt(<string>req.query.limit, 10) || 50;

    nameResolver
      .resolveApp(accountId, routeParam(req, "appName"))
      .then((app: storageTypes.App) => {
        throwIfInvalidPermissions(app, storageTypes.Permissions.Viewer);
        const isOwner: boolean = isAppOwner(app);
        return audit.listAudit(storage, app.id, limit).then((entries: audit.AuditEntry[]) => {
          // IP addresses and user agents of other members are only shown to the owner.
          if (!isOwner) {
            entries.forEach((entry: audit.AuditEntry) => {
              delete entry.ip;
              delete entry.userAgent;
            });
          }

          res.send({ entries });
        });
      })
      .catch((error: error.CodePushError) => errorUtils.restErrorHandler(res, error, next));
  });

  // ---- Webhooks ----

  router.get("/apps/:appName/webhooks", (req: Request, res: Response, next: (err?: any) => void): any => {
    nameResolver
      .resolveApp(req.user.id, routeParam(req, "appName"))
      .then((app: storageTypes.App) => {
        throwIfInvalidPermissions(app, storageTypes.Permissions.Collaborator);
        return webhooks.listWebhooks(storage, app.id);
      })
      .then((appWebhooks: webhooks.Webhook[]) => {
        res.send({ webhooks: appWebhooks.map((webhook) => webhooks.toRestWebhook(webhook)) });
      })
      .catch((error: error.CodePushError) => errorUtils.restErrorHandler(res, error, next));
  });

  router.post("/apps/:appName/webhooks", (req: Request, res: Response, next: (err?: any) => void): any => {
    const body: any = req.body || {};
    const url: string = typeof body.url === "string" ? body.url.trim() : "";
    const events: string[] = body.events === undefined ? ["*"] : body.events;
    const description: string = typeof body.description === "string" ? body.description.slice(0, 500) : undefined;

    const validationError: string = webhooks.validateWebhookUrl(url) || webhooks.validateEvents(events);
    if (validationError) {
      errorUtils.sendMalformedRequestError(res, validationError);
      return;
    }

    let storageApp: storageTypes.App;
    let webhook: webhooks.Webhook;
    nameResolver
      .resolveApp(req.user.id, routeParam(req, "appName"))
      .then((app: storageTypes.App) => {
        storageApp = app;
        throwIfInvalidPermissions(app, storageTypes.Permissions.Owner);
        return webhooks.listWebhooks(storage, app.id);
      })
      .then((existing: webhooks.Webhook[]) => {
        if (existing.length >= webhooks.MAX_WEBHOOKS_PER_APP) {
          throw errorUtils.restError(errorUtils.ErrorCode.Conflict, `An app can have at most ${webhooks.MAX_WEBHOOKS_PER_APP} webhooks.`);
        }

        webhook = {
          id: webhooks.newWebhookId(),
          url,
          events,
          secret: webhooks.generateSecret(),
          description,
          createdTime: Date.now(),
          createdBy: audit.getActorEmail(storageApp, req.user.id),
        };
        return webhooks.addWebhook(storage, storageApp.id, webhook);
      })
      .then(() => {
        res.setHeader("Location", urlEncode([`/apps/${routeParam(req, "appName")}/webhooks/${webhook.id}`]));
        // The secret is only returned here, once.
        res.status(201).send({ webhook: webhooks.toRestWebhook(webhook, /*includeSecret*/ true) });
        recordAudit(req, storageApp, "webhook.added", { details: { id: webhook.id, url, events } });
      })
      .catch((error: error.CodePushError) => errorUtils.restErrorHandler(res, error, next));
  });

  router.delete("/apps/:appName/webhooks/:webhookId", (req: Request, res: Response, next: (err?: any) => void): any => {
    let storageApp: storageTypes.App;
    nameResolver
      .resolveApp(req.user.id, routeParam(req, "appName"))
      .then((app: storageTypes.App) => {
        storageApp = app;
        throwIfInvalidPermissions(app, storageTypes.Permissions.Owner);
        return webhooks.getWebhook(storage, app.id, routeParam(req, "webhookId"));
      })
      .then((webhook: webhooks.Webhook) => {
        if (!webhook) {
          throw errorUtils.restError(errorUtils.ErrorCode.NotFound, `Webhook "${routeParam(req, "webhookId")}" does not exist.`);
        }

        return webhooks.removeWebhook(storage, storageApp.id, webhook.id);
      })
      .then(() => {
        res.sendStatus(204);
        recordAudit(req, storageApp, "webhook.removed", { details: { id: routeParam(req, "webhookId") } });
      })
      .catch((error: error.CodePushError) => errorUtils.restErrorHandler(res, error, next));
  });

  router.post("/apps/:appName/webhooks/:webhookId/test", (req: Request, res: Response, next: (err?: any) => void): any => {
    let storageApp: storageTypes.App;
    nameResolver
      .resolveApp(req.user.id, routeParam(req, "appName"))
      .then((app: storageTypes.App) => {
        storageApp = app;
        throwIfInvalidPermissions(app, storageTypes.Permissions.Owner);
        return webhooks.getWebhook(storage, app.id, routeParam(req, "webhookId"));
      })
      .then((webhook: webhooks.Webhook) => {
        if (!webhook) {
          throw errorUtils.restError(errorUtils.ErrorCode.NotFound, `Webhook "${routeParam(req, "webhookId")}" does not exist.`);
        }

        if (!webhooks.takeTestSlot(webhook.id)) {
          res.setHeader("Retry-After", "5");
          throw errorUtils.restError(errorUtils.ErrorCode.Conflict, "A test event was just sent to this webhook. Wait a few seconds and try again.");
        }

        return webhooks.sendTestEvent(webhook, storageApp.name);
      })
      .then((result: webhooks.DeliveryResult) => {
        res.send({ result });
      })
      .catch((error: error.CodePushError) => errorUtils.restErrorHandler(res, error, next));
  });

  // ---- Daily metrics ----

  router.get(
    "/apps/:appName/deployments/:deploymentName/metrics/daily",
    (req: Request, res: Response, next: (err?: any) => void): any => {
      const accountId: string = req.user.id;
      const days: number = Math.max(1, Math.min(parseInt(<string>req.query.days, 10) || 14, redis.DAILY_METRICS_RETENTION_DAYS));

      if (!redisManager.isEnabled) {
        res.send({ days: [], metricsEnabled: false });
        return;
      }

      nameResolver
        .resolveApp(accountId, routeParam(req, "appName"))
        .then((app: storageTypes.App) => {
          throwIfInvalidPermissions(app, storageTypes.Permissions.Viewer);
          return nameResolver.resolveDeployment(accountId, app.id, routeParam(req, "deploymentName"));
        })
        .then((deployment: storageTypes.Deployment) => redisManager.getDailyMetrics(deployment.key, days))
        .then((dailyMetrics: redis.DailyDeploymentMetrics[]) => {
          res.send({
            days: dailyMetrics.map((day: redis.DailyDeploymentMetrics) => ({
              date: day.date,
              metrics: converterUtils.toRestDailyMetrics(day.metrics),
            })),
            metricsEnabled: true,
          });
        })
        .catch((error: error.CodePushError) => errorUtils.restErrorHandler(res, error, next));
    }
  );

  // ---- Previews (dry runs) ----

  // What a release would do, without uploading anything. The CLI can call this with the hash
  // of the package it built (packageHash) and the binary version it targets (appVersion).
  router.get(
    "/apps/:appName/deployments/:deploymentName/release-preview",
    (req: Request, res: Response, next: (err?: any) => void): any => {
      const accountId: string = req.user.id;
      const kind: string = req.query.kind === "promote" ? "promote" : "upload";
      const appVersion: string = req.query.appVersion ? String(req.query.appVersion) : undefined;
      const packageHash: string = req.query.packageHash ? String(req.query.packageHash) : undefined;
      const checks: { name: string; ok: boolean; message?: string }[] = [];
      let deployment: storageTypes.Deployment;
      let appId: string;

      if (appVersion !== undefined && !semver.validRange(appVersion)) {
        errorUtils.sendMalformedRequestError(res, `"appVersion" must be a semver version or range.`);
        return;
      }

      nameResolver
        .resolveApp(accountId, routeParam(req, "appName"))
        .then((app: storageTypes.App) => {
          appId = app.id;
          try {
            throwIfInvalidPermissions(app, storageTypes.Permissions.Collaborator);
            checks.push({ name: "permission", ok: true });
          } catch (permissionError) {
            checks.push({ name: "permission", ok: false, message: permissionError.message });
          }

          return nameResolver.resolveDeployment(accountId, appId, routeParam(req, "deploymentName"));
        })
        .then((resolvedDeployment: storageTypes.Deployment) => {
          deployment = resolvedDeployment;
          return checkReleaseGates(req, deployment, kind)
            .then(() => checks.push({ name: "releaseGates", ok: true }))
            .catch((gateError: any) => checks.push({ name: "releaseGates", ok: false, message: gateError.message }));
        })
        .then(() => {
          const existingPackage: storageTypes.Package = deployment.package;
          const unfinishedRollout: boolean = !!existingPackage && isUnfinishedRollout(existingPackage.rollout) && !existingPackage.isDisabled;
          checks.push({
            name: "noUnfinishedRollout",
            ok: !unfinishedRollout,
            message: unfinishedRollout ? "Please update the previous release to 100% rollout before releasing a new package." : undefined,
          });

          return storage.getPackageHistory(accountId, appId, deployment.id);
        })
        .then((history: storageTypes.Package[]) => {
          if (packageHash && appVersion) {
            const identical: boolean = packageHash === getLastPackageHashWithSameAppVersion(history, appVersion);
            checks.push({
              name: "notIdenticalToCurrentRelease",
              ok: !identical,
              message: identical ? "The package is identical to the contents of the deployment's current release." : undefined,
            });
          }

          res.send({
            ok: checks.every((check) => check.ok),
            checks,
            nextLabel: "v" + ((history || []).reduce((max: number, entry: storageTypes.Package) => {
              const labelNumber: number = parseInt((entry.label || "").replace(/^v/, ""), 10);
              return isNaN(labelNumber) ? max : Math.max(max, labelNumber);
            }, 0) + 1),
          });
        })
        .catch((error: error.CodePushError) => errorUtils.restErrorHandler(res, error, next));
    }
  );

  // Which release a rollback would go back to, without changing anything. Same status codes and
  // messages as the rollback itself.
  router.get(
    "/apps/:appName/deployments/:deploymentName/rollback-preview{/:targetRelease}",
    (req: Request, res: Response, next: (err?: any) => void): any => {
      const accountId: string = req.user.id;
      let appId: string;

      nameResolver
        .resolveApp(accountId, routeParam(req, "appName"))
        .then((app: storageTypes.App) => {
          appId = app.id;
          throwIfInvalidPermissions(app, storageTypes.Permissions.Collaborator);
          return nameResolver.resolveDeployment(accountId, appId, routeParam(req, "deploymentName"));
        })
        .then((deployment: storageTypes.Deployment) => checkReleaseGates(req, deployment, "rollback").then(() => deployment))
        .then((deployment: storageTypes.Deployment) => storage.getPackageHistory(accountId, appId, deployment.id))
        .then((history: storageTypes.Package[]) => {
          const selection: RollbackSelection = selectRollbackTarget(history, routeParam(req, "targetRelease"));
          if (selection.error) {
            throw selection.error;
          }

          res.send({
            current: converterUtils.toRestPackage(history[history.length - 1]),
            target: converterUtils.toRestPackage(selection.target),
          });
        })
        .catch((error: error.CodePushError) => errorUtils.restErrorHandler(res, error, next));
    }
  );

  function invalidateCachedPackage(deploymentKey: string): Promise<void> {
    return redisManager.invalidateCache(redis.Utilities.getDeploymentKeyHash(deploymentKey));
  }

  function throwIfInvalidPermissions(app: storageTypes.App, requiredPermission: string): boolean {
    const collaboratorsMap: storageTypes.CollaboratorMap = app.collaborators;

    let isPermitted: boolean = false;

    if (collaboratorsMap) {
      for (const email of Object.keys(collaboratorsMap)) {
        if ((<storageTypes.CollaboratorProperties>collaboratorsMap[email]).isCurrentAccount) {
          const permission: string = collaboratorsMap[email].permission;
          // Owner > Collaborator > Viewer: a higher permission includes the lower ones.
          isPermitted = storageTypes.Permissions.satisfies(permission, requiredPermission);
          break;
        }
      }
    }

    if (!isPermitted)
      throw errorUtils.restError(
        errorUtils.ErrorCode.Unauthorized,
        "This action requires " + requiredPermission + " permissions on the app!"
      );

    return true;
  }

  interface RollbackSelection {
    target?: storageTypes.Package;
    error?: errorUtils.RestError;
  }

  /**
   * Pick the release a rollback goes back to (shared by rollback and rollback-preview).
   * Without targetRelease: the newest earlier release for the same binary version that is not
   * disabled (a disabled release was usually turned off because it was bad).
   */
  function selectRollbackTarget(packageHistory: storageTypes.Package[], targetRelease?: string): RollbackSelection {
    const sourcePackage: storageTypes.Package = packageHistory && packageHistory.length ? packageHistory[packageHistory.length - 1] : null;
    if (!sourcePackage) {
      return { error: errorUtils.restError(errorUtils.ErrorCode.NotFound, "Cannot perform rollback because there are no releases on this deployment.") };
    }

    let destinationPackage: storageTypes.Package;
    if (!targetRelease) {
      let newestEnabledPackage: storageTypes.Package;
      for (let i = packageHistory.length - 2; i >= 0; i--) {
        if (packageHistory[i].isDisabled) {
          continue;
        }

        newestEnabledPackage = newestEnabledPackage || packageHistory[i];
        if (packageHistory[i].appVersion === sourcePackage.appVersion) {
          destinationPackage = packageHistory[i];
          break;
        }
      }

      // No enabled release for this binary version: fall back to the newest enabled one, so
      // the app version check below gives the same 409 as before.
      destinationPackage = destinationPackage || newestEnabledPackage;
      if (!destinationPackage) {
        return {
          error: errorUtils.restError(errorUtils.ErrorCode.NotFound, "Cannot perform rollback because there are no prior enabled releases to rollback to."),
        };
      }
    } else {
      if (targetRelease === sourcePackage.label) {
        return {
          error: errorUtils.restError(
            errorUtils.ErrorCode.Conflict,
            `Cannot perform rollback because the target release (${targetRelease}) is already the latest release.`
          ),
        };
      }

      packageHistory.forEach((packageEntry: storageTypes.Package) => {
        if (packageEntry.label === targetRelease) {
          destinationPackage = packageEntry;
        }
      });

      if (!destinationPackage) {
        return {
          error: errorUtils.restError(
            errorUtils.ErrorCode.NotFound,
            `Cannot perform rollback because the target release (${targetRelease}) could not be found in the deployment history.`
          ),
        };
      }

      if (destinationPackage.isDisabled) {
        // Publishing a disabled copy would leave the current release as the newest enabled
        // one, so devices would keep receiving it.
        return {
          error: errorUtils.restError(
            errorUtils.ErrorCode.Conflict,
            `Cannot perform rollback because the target release (${targetRelease}) is disabled. Enable it first or choose another release.`
          ),
        };
      }
    }

    if (sourcePackage.appVersion !== destinationPackage.appVersion) {
      return {
        error: errorUtils.restError(
          errorUtils.ErrorCode.Conflict,
          "Cannot perform rollback to a different app version. Please perform a new release with the desired replacement package."
        ),
      };
    }

    return { target: destinationPackage };
  }

  function getPackageFromLabel(history: storageTypes.Package[], label: string): storageTypes.Package {
    if (!history) {
      return null;
    }

    for (let i = history.length - 1; i >= 0; i--) {
      if (history[i].label === label) {
        return history[i];
      }
    }

    return null;
  }

  function getLastPackageHashWithSameAppVersion(history: storageTypes.Package[], appVersion: string): string {
    if (!history || !history.length) {
      return null;
    }

    const lastPackageIndex: number = history.length - 1;
    if (!semver.valid(appVersion)) {
      // appVersion is a range
      const oldAppVersion: string = history[lastPackageIndex].appVersion;
      const oldRange: string = semver.validRange(oldAppVersion);
      const newRange: string = semver.validRange(appVersion);
      return oldRange === newRange ? history[lastPackageIndex].packageHash : null;
    } else {
      // appVersion is not a range
      for (let i = lastPackageIndex; i >= 0; i--) {
        if (semver.satisfies(appVersion, history[i].appVersion)) {
          return history[i].packageHash;
        }
      }
    }

    return null;
  }

  function addDiffInfoForPackage(
    accountId: string,
    appId: string,
    deploymentId: string,
    appPackage: storageTypes.Package,
    diffPackageMap: storageTypes.PackageHashToBlobInfoMap
  ) {
    let updateHistory: boolean = false;

    return storage
      .getApp(accountId, appId)
      .then((storageApp: storageTypes.App) => {
        throwIfInvalidPermissions(storageApp, storageTypes.Permissions.Collaborator);
        // Diffing takes a while; re-read the history under the lock so that patches or
        // releases made in the meantime are kept.
        return storage.withPackageHistoryLock(deploymentId, () =>
          storage.getPackageHistory(accountId, appId, deploymentId).then((history: storageTypes.Package[]) => {
            if (history) {
              for (let i = history.length - 1; i >= 0; i--) {
                if (history[i].label === appPackage.label && !history[i].diffPackageMap) {
                  history[i].diffPackageMap = diffPackageMap;
                  updateHistory = true;
                  break;
                }
              }

              if (updateHistory) {
                return storage.updatePackageHistory(accountId, appId, deploymentId, history);
              }
            }
          })
        );
      })
      .then(() => {
        if (updateHistory) {
          return storage.getDeployment(accountId, appId, deploymentId).then((deployment: storageTypes.Deployment) => {
            return invalidateCachedPackage(deployment.key);
          });
        }
      })
      .catch(diffErrorUtils.diffErrorHandler);
  }

  function processDiffInBackground(accountId: string, appId: string, deploymentId: string, appPackage: storageTypes.Package): Promise<void> {
    return processDiff(accountId, appId, deploymentId, appPackage).catch((error: any): void => {
      console.error(`Failed to generate diffs for package ${appPackage.label}:`, error);
    });
  }

  function processDiff(accountId: string, appId: string, deploymentId: string, appPackage: storageTypes.Package): Promise<void> {
    if (!appPackage.manifestBlobUrl || !isPackageDiffingEnabled()) {
      // No need to process diff because either:
      //   1. The release just contains a single file.
      //   2. Diffing is turned off with ENABLE_PACKAGE_DIFFING=false.
      return Promise.resolve();
    }

    console.log(`Processing package: ${appPackage.label}`);

    return packageDiffing
      .generateDiffPackageMap(accountId, appId, deploymentId, appPackage)
      .then((diffPackageMap: storageTypes.PackageHashToBlobInfoMap) => {
        console.log(`Package processed, adding diff info`);
        return addDiffInfoForPackage(accountId, appId, deploymentId, appPackage, diffPackageMap);
      });
  }

  return router;
}
