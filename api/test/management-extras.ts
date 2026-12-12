// Tests for the management features added on top of the original API: Viewer role, app-scoped
// access keys, release gates, auto-disable settings, audit log, webhooks, Idempotency-Key,
// previews, daily metrics and blob caching. Also checks that responses are unchanged for
// clients and deployments that don't use them.

import * as assert from "assert";
import * as crypto from "crypto";
import * as express from "express";
import * as http from "http";
import * as path from "path";
import * as request from "supertest";

import * as defaultServer from "../script/default-server";
import * as storageTypes from "../script/storage/storage";
import * as testUtils from "./utils";
import * as webhooks from "../script/utils/webhooks";
import { evaluateAfterFailure, shouldDisable } from "../script/utils/auto-disable";
import { idempotencyMiddleware } from "../script/utils/idempotency";
import { getAutoDisablePolicy, parseDeploymentSettings } from "../script/utils/deployment-settings";

const BLOB_ZIP: string = path.join(__dirname, "resources", "blob.zip");
const TEST_ZIP: string = path.join(__dirname, "resources", "test.zip");

describe("Management API extras", function () {
  this.timeout(20000);

  let server: express.Express;
  let storage: storageTypes.Storage;
  let owner: storageTypes.Account;
  let member: storageTypes.Account;
  let ownerKey: storageTypes.AccessKey;
  let memberKey: storageTypes.AccessKey;
  let app: storageTypes.App;
  let staging: storageTypes.Deployment;
  let production: storageTypes.Deployment;

  before(async () => {
    await new Promise<void>((resolve, reject) => {
      defaultServer.start((err: Error, expressApp: express.Express, serverStorage: storageTypes.Storage) => {
        if (err) {
          reject(err);
          return;
        }

        server = expressApp;
        storage = serverStorage;
        resolve();
      });
    });

    owner = testUtils.makeAccount();
    owner.id = await storage.addAccount(owner);
    member = testUtils.makeAccount();
    member.id = await storage.addAccount(member);
    ownerKey = testUtils.makeStorageAccessKey();
    ownerKey.id = await storage.addAccessKey(owner.id, ownerKey);
    memberKey = testUtils.makeStorageAccessKey();
    memberKey.id = await storage.addAccessKey(member.id, memberKey);
  });

  beforeEach(async () => {
    app = await storage.addApp(owner.id, testUtils.makeStorageApp());
    staging = testUtils.makeStorageDeployment();
    staging.id = await storage.addDeployment(owner.id, app.id, staging);
    production = testUtils.makeStorageDeployment();
    production.id = await storage.addDeployment(owner.id, app.id, production);
  });

  function api(method: "get" | "post" | "patch" | "delete", url: string, key: string = ownerKey.name): request.Test {
    return (<any>request(server))[method](url).set("Authorization", `Bearer ${key}`);
  }

  function release(deploymentName: string, appVersion: string = "1.0.0", file: string = BLOB_ZIP, key?: string): request.Test {
    return api("post", `/apps/${app.name}/deployments/${deploymentName}/release`, key)
      .field("packageInfo", JSON.stringify({ appVersion, description: "test", isMandatory: false }))
      .attach("package", file);
  }

  function deploymentUrl(deployment: storageTypes.Deployment): string {
    return `/apps/${app.name}/deployments/${deployment.name}`;
  }

  async function addMember(permission?: string): Promise<void> {
    await storage.addCollaborator(owner.id, app.id, member.email, permission);
  }

  describe("unchanged responses", () => {
    it("a deployment without settings has the same fields as before", async () => {
      const response = await api("get", deploymentUrl(staging)).expect(200);
      Object.keys(response.body.deployment).forEach((field: string) => assert(["key", "name", "package"].indexOf(field) !== -1, field));
    });

    it("a deployment rename with an older CLI body changes no settings", async () => {
      await api("patch", deploymentUrl(staging)).send({ requirePromotion: true }).expect(200);
      const newName = "Renamed" + crypto.randomBytes(3).toString("hex");
      const response = await api("patch", deploymentUrl(staging)).send({ name: newName }).expect(200);
      assert.strictEqual(response.body.deployment.requirePromotion, true);
    });

    it("adding a collaborator without a body still adds a Collaborator", async () => {
      await api("post", `/apps/${app.name}/collaborators/${member.email}`).expect(201);
      const response = await api("get", `/apps/${app.name}/collaborators`).expect(200);
      assert.equal(response.body.collaborators[member.email].permission, "Collaborator");
    });

    it("a release without an Idempotency-Key header works as before", async () => {
      await release(staging.name).expect(201);
      await release(staging.name).expect(409); // identical package
    });
  });

  describe("Viewer role", () => {
    it("Permissions.satisfies ranks Owner > Collaborator > Viewer", () => {
      const P = storageTypes.Permissions;
      assert(P.satisfies(P.Owner, P.Collaborator));
      assert(P.satisfies(P.Collaborator, P.Viewer));
      assert(!P.satisfies(P.Viewer, P.Collaborator));
      assert(!P.satisfies(P.Collaborator, P.Owner));
      assert(!P.satisfies("Unknown", P.Viewer));
    });

    it("a Viewer can read but not release", async () => {
      await addMember("Viewer");
      await release(staging.name).expect(201);

      await api("get", "/apps", memberKey.name).expect(200);
      await api("get", `/apps/${app.name}/deployments`, memberKey.name).expect(200);
      await api("get", deploymentUrl(staging), memberKey.name).expect(200);
      await api("get", deploymentUrl(staging) + "/history", memberKey.name).expect(200);
      const collaboratorsResponse = await api("get", `/apps/${app.name}/collaborators`, memberKey.name);
      assert.equal(collaboratorsResponse.status, 200, collaboratorsResponse.text + " app=" + app.name);
      await api("get", `/apps/${app.name}/audit`, memberKey.name).expect(200);

      await release(staging.name, "1.0.0", TEST_ZIP, memberKey.name).expect(403);
      await api("patch", deploymentUrl(staging) + "/release", memberKey.name).send({ packageInfo: { rollout: 50 } }).expect(403);
      await api("post", deploymentUrl(staging) + `/promote/${production.name}`, memberKey.name).send({}).expect(403);
      await api("post", deploymentUrl(staging) + "/rollback", memberKey.name).expect(403);
      await api("get", `/apps/${app.name}/webhooks`, memberKey.name).expect(403);
    });

    it("a Viewer can leave the app", async () => {
      await addMember("Viewer");
      await api("delete", `/apps/${app.name}/collaborators/${member.email}`, memberKey.name).expect(204);
    });

    it("the owner can add a Viewer and change the role", async () => {
      await api("post", `/apps/${app.name}/collaborators/${member.email}`).send({ permission: "Viewer" }).expect(201);
      let response = await api("get", `/apps/${app.name}/collaborators`).expect(200);
      assert.equal(response.body.collaborators[member.email].permission, "Viewer");

      await api("patch", `/apps/${app.name}/collaborators/${member.email}`).send({ permission: "Collaborator" }).expect(204);
      response = await api("get", `/apps/${app.name}/collaborators`).expect(200);
      assert.equal(response.body.collaborators[member.email].permission, "Collaborator");
    });

    it("matches the email without regard to case when changing a role", async () => {
      await addMember();
      await api("patch", `/apps/${app.name}/collaborators/${member.email.toUpperCase()}`).send({ permission: "Viewer" }).expect(204);
      const response = await api("get", `/apps/${app.name}/collaborators`).expect(200);
      assert.equal(response.body.collaborators[member.email].permission, "Viewer");
    });

    it("rejects bad roles and owner changes", async () => {
      await api("post", `/apps/${app.name}/collaborators/${member.email}`).send({ permission: "Owner" }).expect(400);
      await addMember();
      await api("patch", `/apps/${app.name}/collaborators/${member.email}`).send({ permission: "Owner" }).expect(400);
      await api("patch", `/apps/${app.name}/collaborators/${owner.email}`).send({ permission: "Viewer" }).expect(409);
      await api("patch", `/apps/${app.name}/collaborators/nobody@example.com`).send({ permission: "Viewer" }).expect(404);
      await api("patch", `/apps/${app.name}/collaborators/${member.email}`, memberKey.name).send({ permission: "Viewer" }).expect(403);
    });
  });

  describe("app-scoped access keys", () => {
    it("limits the key to its apps", async () => {
      const otherApp: storageTypes.App = await storage.addApp(owner.id, testUtils.makeStorageApp());
      const created = await api("post", "/accessKeys")
        .send({ friendlyName: "ci-" + crypto.randomBytes(4).toString("hex"), ttl: 60 * 60 * 1000, apps: [app.name] })
        .expect(201);
      assert.deepEqual(created.body.accessKey.apps, [app.name]);
      const scopedKey: string = created.body.accessKey.name;

      const apps = await api("get", "/apps", scopedKey).expect(200);
      assert.deepEqual(
        apps.body.apps.map((a: any) => a.name),
        [app.name]
      );
      await api("get", "/account", scopedKey).expect(200);
      await api("get", deploymentUrl(staging), scopedKey).expect(200);
      await release(staging.name, "1.0.0", BLOB_ZIP, scopedKey).expect(201);

      await api("get", `/apps/${otherApp.name}`, scopedKey).expect(403);
      await api("get", `/apps/${encodeURIComponent(otherApp.name)}/deployments`, scopedKey).expect(403);
      await api("post", "/apps", scopedKey).send(testUtils.makeRestApp()).expect(403);
      await api("get", "/accessKeys", scopedKey).expect(403);
      await api("post", "/accessKeys", scopedKey).send({ friendlyName: "x" + Date.now() }).expect(403);
      await api("delete", "/sessions/someone", scopedKey).expect(403);

      // The owner's key list shows the scope by app name.
      const keys = await api("get", "/accessKeys").expect(200);
      const listed = keys.body.accessKeys.find((k: any) => k.friendlyName === created.body.accessKey.friendlyName);
      assert.deepEqual(listed.apps, [app.name]);
      assert.strictEqual(listed.appScope, undefined);
    });

    it("single-key responses show the scope by app name", async () => {
      const friendlyName = "ci-" + crypto.randomBytes(4).toString("hex");
      await api("post", "/accessKeys").send({ friendlyName, ttl: 60 * 60 * 1000, apps: [app.name] }).expect(201);
      const got = await api("get", `/accessKeys/${friendlyName}`).expect(200);
      assert.deepEqual(got.body.accessKey.apps, [app.name]);
      assert.strictEqual(got.body.accessKey.appScope, undefined);
      const patched = await api("patch", `/accessKeys/${friendlyName}`).send({ ttl: 2 * 60 * 60 * 1000 }).expect(200);
      assert.deepEqual(patched.body.accessKey.apps, [app.name]);
      assert.strictEqual(patched.body.accessKey.appScope, undefined);
      const plain = await api("get", `/accessKeys/${ownerKey.friendlyName}`).expect(200);
      assert.strictEqual(plain.body.accessKey.appScope, undefined);
      assert.strictEqual(plain.body.accessKey.apps, undefined);
    });

    it("rejects an unknown app or a bad list", async () => {
      await api("post", "/accessKeys").send({ friendlyName: "k" + Date.now(), apps: ["no-such-app"] }).expect(404);
      await api("post", "/accessKeys").send({ friendlyName: "k" + Date.now(), apps: [] }).expect(400);
      await api("post", "/accessKeys").send({ friendlyName: "k" + Date.now(), apps: "x" }).expect(400);
    });

    it("unscoped keys are unaffected", async () => {
      const keys = await api("get", "/accessKeys").expect(200);
      const listed = keys.body.accessKeys.find((k: any) => k.friendlyName === ownerKey.friendlyName);
      assert(listed);
      assert.strictEqual(listed.apps, undefined);
      assert.strictEqual(listed.appScope, undefined);
    });
  });

  describe("release gates", () => {
    it("requirePromotion blocks direct releases but allows promotion", async () => {
      await release(staging.name).expect(201);
      const patched = await api("patch", deploymentUrl(production)).send({ requirePromotion: true }).expect(200);
      assert.strictEqual(patched.body.deployment.requirePromotion, true);

      const blocked = await release(production.name, "1.0.0", TEST_ZIP).expect(403);
      assert(/promot/i.test(blocked.text));
      await api("post", deploymentUrl(staging) + `/promote/${production.name}`).send({}).expect(201);

      await api("patch", deploymentUrl(production)).send({ requirePromotion: false }).expect(200);
      const response = await api("get", deploymentUrl(production)).expect(200);
      assert.strictEqual(response.body.deployment.requirePromotion, undefined);
      await release(production.name, "1.0.0", TEST_ZIP).expect(201);
    });

    it("requireAccessKey blocks login sessions", async () => {
      const sessionKey: storageTypes.AccessKey = testUtils.makeStorageAccessKey();
      sessionKey.isSession = true;
      await storage.addAccessKey(owner.id, sessionKey);

      await api("patch", deploymentUrl(staging)).send({ requireAccessKey: true }).expect(200);
      await release(staging.name, "1.0.0", BLOB_ZIP, sessionKey.name).expect(403);
      await release(staging.name).expect(201);
      await api("post", deploymentUrl(staging) + "/rollback", sessionKey.name).expect(403);
      await api("patch", deploymentUrl(staging) + "/release", sessionKey.name).send({ packageInfo: { description: "x" } }).expect(403);
      // Reading is still fine with a session.
      await api("get", deploymentUrl(staging), sessionKey.name).expect(200);
    });

    it("validates settings", async () => {
      await api("patch", deploymentUrl(staging)).send({ requirePromotion: "yes" }).expect(400);
      await api("patch", deploymentUrl(staging)).send({ autoDisable: { failureRate: 2 } }).expect(400);
      await api("patch", deploymentUrl(staging)).send({ autoDisable: { failureRate: 0.2, minReports: 0 } }).expect(400);
      await api("patch", deploymentUrl(staging)).send({ autoDisable: "on" }).expect(400);
    });

    it("stores and clears auto-disable settings", async () => {
      const patched = await api("patch", deploymentUrl(staging)).send({ autoDisable: { failureRate: 0.25 } }).expect(200);
      assert.deepEqual(patched.body.deployment.autoDisable, { failureRate: 0.25, minReports: 50 });
      let response = await api("get", deploymentUrl(staging)).expect(200);
      assert.deepEqual(response.body.deployment.autoDisable, { failureRate: 0.25, minReports: 50 });

      await api("patch", deploymentUrl(staging)).send({ autoDisable: null }).expect(200);
      response = await api("get", deploymentUrl(staging)).expect(200);
      assert.strictEqual(response.body.deployment.autoDisable, undefined);
    });

    it("the deployment list shows settings like a single deployment does", async () => {
      await api("patch", deploymentUrl(staging)).send({ autoDisable: { failureRate: 0.25 }, requirePromotion: true }).expect(200);
      let list = await api("get", `/apps/${app.name}/deployments`).expect(200);
      let listed = list.body.deployments.find((deployment: any) => deployment.name === staging.name);
      assert.deepEqual(listed.autoDisable, { failureRate: 0.25, minReports: 50 });
      assert.strictEqual(listed.requirePromotion, true);
      assert.strictEqual(listed.autoDisableFailureRate, undefined);
      assert.strictEqual(listed.autoDisableMinReports, undefined);

      await api("patch", deploymentUrl(staging)).send({ autoDisable: null, requirePromotion: false }).expect(200);
      list = await api("get", `/apps/${app.name}/deployments`).expect(200);
      listed = list.body.deployments.find((deployment: any) => deployment.name === staging.name);
      ["autoDisable", "requirePromotion", "autoDisableFailureRate", "autoDisableMinReports"].forEach((field) =>
        assert.strictEqual(listed[field], undefined, field)
      );
      assert(listed.key);
    });

        it("only the owner can change settings", async () => {
      await addMember();
      await api("patch", deploymentUrl(staging), memberKey.name).send({ requirePromotion: true }).expect(403);
    });
  });

  describe("auto-disable policy", () => {
    it("parses settings", () => {
      assert.deepEqual(parseDeploymentSettings({ name: "x" }).changes, {});
      assert.deepEqual(parseDeploymentSettings({ autoDisable: { failureRate: 0.1, minReports: 10 } }).changes, {
        autoDisableFailureRate: 0.1,
        autoDisableMinReports: 10,
      });
      assert.deepEqual(parseDeploymentSettings({ autoDisable: null }).changes, { autoDisableFailureRate: 0, autoDisableMinReports: 0 });
      assert(parseDeploymentSettings({ autoDisable: { failureRate: 0 } }).error);
    });

    it("disables the latest release when too many installs fail", async () => {
      await api("patch", deploymentUrl(staging)).send({ autoDisable: { failureRate: 0.2, minReports: 10 } }).expect(200);
      await release(staging.name).expect(201);
      await release(staging.name, "1.0.0", TEST_ZIP).expect(201);

      let invalidated: string;
      const metrics: any = { "v2:DeploymentSucceeded": "7", "v2:DeploymentFailed": "3", "v1:DeploymentFailed": "100" };
      const fakeRedis: any = {
        isEnabled: true,
        getMetricsWithDeploymentKey: () => Promise.resolve(metrics),
        invalidateCache: (key: string) => {
          invalidated = key;
          return Promise.resolve();
        },
      };

      // v1 is not the latest release: left alone.
      await evaluateAfterFailure(storage, fakeRedis, staging.key, "v1");
      let history = await api("get", deploymentUrl(staging) + "/history").expect(200);
      assert.deepEqual(history.body.history.map((p: any) => !!p.isDisabled), [false, false]);

      await evaluateAfterFailure(storage, fakeRedis, staging.key, "v2");
      history = await api("get", deploymentUrl(staging) + "/history").expect(200);
      assert.deepEqual(history.body.history.map((p: any) => !!p.isDisabled), [false, true]);
      assert(invalidated && invalidated.indexOf(staging.key) !== -1);

      const deployment = await api("get", deploymentUrl(staging)).expect(200);
      assert.strictEqual(deployment.body.deployment.package.isDisabled, true);

      await new Promise((resolve) => setTimeout(resolve, 300));
      const auditLog = await api("get", `/apps/${app.name}/audit`).expect(200);
      assert.equal(auditLog.body.entries[0].action, "release.auto_disabled");
      assert.equal(auditLog.body.entries[0].label, "v2");
    });

    it("does nothing when the deployment has no policy", async () => {
      await release(staging.name).expect(201);
      const fakeRedis: any = {
        isEnabled: true,
        getMetricsWithDeploymentKey: () => Promise.resolve({ "v1:DeploymentFailed": "1000" }),
        invalidateCache: () => Promise.resolve(),
      };
      await evaluateAfterFailure(storage, fakeRedis, staging.key, "v1");
      const history = await api("get", deploymentUrl(staging) + "/history").expect(200);
      assert.strictEqual(!!history.body.history[0].isDisabled, false);
    });

    it("decides when to disable", () => {
      const policy = getAutoDisablePolicy(<any>{ autoDisableFailureRate: 0.2, autoDisableMinReports: 10 });
      assert(!shouldDisable(policy, 5, 4)); // 9 reports, under the minimum
      assert(shouldDisable(policy, 8, 2)); // 20%
      assert(!shouldDisable(policy, 9, 1)); // 10%
      assert.strictEqual(getAutoDisablePolicy(<any>{ autoDisableFailureRate: 0 }), null);
      assert.strictEqual(getAutoDisablePolicy(<any>{}), null);
    });
  });

  describe("audit log", () => {
    it("records release changes with the actor", async () => {
      await release(staging.name).expect(201);
      await api("patch", deploymentUrl(staging) + "/release").send({ packageInfo: { description: "new" } }).expect(200);
      await api("post", deploymentUrl(staging) + `/promote/${production.name}`).send({}).expect(201);
      await api("post", `/apps/${app.name}/collaborators/${member.email}`).send({ permission: "Viewer" }).expect(201);

      // Audit entries are written right after the response; give them a moment.
      await new Promise((resolve) => setTimeout(resolve, 300));
      const response = await api("get", `/apps/${app.name}/audit`).expect(200);
      const actions: string[] = response.body.entries.map((entry: any) => entry.action);
      assert.deepEqual(actions.slice(0, 4), ["collaborator.added", "release.promoted", "release.updated", "release.created"]);
      assert.equal(response.body.entries[0].actorEmail, owner.email);
      assert.equal(response.body.entries[1].deploymentName, production.name);
    });

    it("shows IP addresses only to the owner", async () => {
      await addMember("Viewer");
      await release(staging.name).expect(201);
      await new Promise((resolve) => setTimeout(resolve, 300));
      const asOwner = await api("get", `/apps/${app.name}/audit`).expect(200);
      assert(asOwner.body.entries[0].ip);
      const asViewer = await api("get", `/apps/${app.name}/audit`, memberKey.name).expect(200);
      assert.strictEqual(asViewer.body.entries[0].ip, undefined);
      assert.strictEqual(asViewer.body.entries[0].userAgent, undefined);
    });

    it("limits the number of entries returned", async () => {
      await release(staging.name).expect(201);
      await release(staging.name, "1.0.0", TEST_ZIP).expect(201);
      await new Promise((resolve) => setTimeout(resolve, 300));
      const response = await api("get", `/apps/${app.name}/audit?limit=1`).expect(200);
      assert.equal(response.body.entries.length, 1);
    });
  });

  describe("webhooks", () => {
    let receiver: http.Server;
    let receiverUrl: string;
    let received: { headers: http.IncomingHttpHeaders; body: string }[];
    let receiverStatus: number;

    before(async () => {
      process.env.WEBHOOK_ALLOW_HTTP = "true";
      process.env.WEBHOOK_ALLOW_PRIVATE_TARGETS = "true";
      receiver = http.createServer((req, res) => {
        let body = "";
        req.on("data", (chunk) => (body += chunk));
        req.on("end", () => {
          received.push({ headers: req.headers, body });
          res.statusCode = receiverStatus;
          res.end();
        });
      });
      await new Promise<void>((resolve) => receiver.listen(0, "127.0.0.1", () => resolve()));
      receiverUrl = `http://127.0.0.1:${(<any>receiver.address()).port}/hook`;
    });

    after(() => {
      delete process.env.WEBHOOK_ALLOW_HTTP;
      delete process.env.WEBHOOK_ALLOW_PRIVATE_TARGETS;
      receiver.close();
    });

    beforeEach(() => {
      received = [];
      receiverStatus = 200;
    });

    async function waitForDeliveries(count: number): Promise<void> {
      for (let i = 0; i < 50 && received.length < count; i++) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }

    it("delivers signed events for subscribed releases", async () => {
      const created = await api("post", `/apps/${app.name}/webhooks`).send({ url: receiverUrl, events: ["release.created"] }).expect(201);
      const secret: string = created.body.webhook.secret;
      assert(/^whsec_/.test(secret));

      const list = await api("get", `/apps/${app.name}/webhooks`).expect(200);
      assert.equal(list.body.webhooks.length, 1);
      assert.strictEqual(list.body.webhooks[0].secret, undefined);

      await release(staging.name).expect(201);
      await waitForDeliveries(1);
      assert.equal(received.length, 1);

      const delivery = received[0];
      const payload = JSON.parse(delivery.body);
      assert.equal(payload.type, "release.created");
      assert.equal(payload.data.app, app.name);
      assert.equal(payload.data.deployment, staging.name);
      assert.equal(payload.data.release.label, "v1");

      const expected: string = webhooks.sign(
        secret,
        <string>delivery.headers["webhook-id"],
        parseInt(<string>delivery.headers["webhook-timestamp"], 10),
        delivery.body
      );
      assert.equal(delivery.headers["webhook-signature"], expected);

      // Not subscribed to promotions.
      await api("post", deploymentUrl(staging) + `/promote/${production.name}`).send({}).expect(201);
      await new Promise((resolve) => setTimeout(resolve, 500));
      assert.equal(received.length, 1);
    });

    it("sends a test event and reports the result", async () => {
      const created = await api("post", `/apps/${app.name}/webhooks`).send({ url: receiverUrl }).expect(201);
      let response = await api("post", `/apps/${app.name}/webhooks/${created.body.webhook.id}/test`).expect(200);
      assert.deepEqual(response.body.result, { ok: true, statusCode: 200 });

      receiverStatus = 500;
      const another = await api("post", `/apps/${app.name}/webhooks`).send({ url: receiverUrl }).expect(201);
      response = await api("post", `/apps/${app.name}/webhooks/${another.body.webhook.id}/test`).expect(200);
      assert.deepEqual(response.body.result, { ok: false, statusCode: 500 });
    });

    it("removes webhooks", async () => {
      const created = await api("post", `/apps/${app.name}/webhooks`).send({ url: receiverUrl }).expect(201);
      await api("delete", `/apps/${app.name}/webhooks/${created.body.webhook.id}`).expect(204);
      await api("delete", `/apps/${app.name}/webhooks/${created.body.webhook.id}`).expect(404);
      const list = await api("get", `/apps/${app.name}/webhooks`).expect(200);
      assert.equal(list.body.webhooks.length, 0);
    });

    it("validates URLs and events", async () => {
      await api("post", `/apps/${app.name}/webhooks`).send({ url: "not a url" }).expect(400);
      await api("post", `/apps/${app.name}/webhooks`).send({ url: receiverUrl, events: ["nope"] }).expect(400);

      delete process.env.WEBHOOK_ALLOW_HTTP;
      delete process.env.WEBHOOK_ALLOW_PRIVATE_TARGETS;
      try {
        await api("post", `/apps/${app.name}/webhooks`).send({ url: receiverUrl }).expect(400);
        await api("post", `/apps/${app.name}/webhooks`).send({ url: "https://127.0.0.1/hook" }).expect(400);
        await api("post", `/apps/${app.name}/webhooks`).send({ url: "https://169.254.169.254/latest" }).expect(400);
        await api("post", `/apps/${app.name}/webhooks`).send({ url: "https://user:pass@example.com/hook" }).expect(400);
      } finally {
        process.env.WEBHOOK_ALLOW_HTTP = "true";
        process.env.WEBHOOK_ALLOW_PRIVATE_TARGETS = "true";
      }
    });

    it("blocks private addresses", () => {
      ["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "::1", "fd00::1", "::ffff:127.0.0.1", "0.0.0.0"].forEach(
        (address) => assert(webhooks.isDisallowedAddress(address), address)
      );
      ["8.8.8.8", "2606:4700:4700::1111"].forEach((address) => assert(!webhooks.isDisallowedAddress(address), address));
    });

    it("blocks IPv4 addresses hidden in IPv6 forms", () => {
      [
        "::ffff:7f00:1", // ::ffff:127.0.0.1 as new URL() writes it
        "::ffff:a9fe:a9fe", // 169.254.169.254
        "::ffff:a00:1",
        "0:0:0:0:0:ffff:7f00:1",
        "::7f00:1", // IPv4-compatible ::127.0.0.1
        "::127.0.0.1",
        "2002:7f00:1::", // 6to4
        "64:ff9b::a00:1", // NAT64
        "fe80::1%en0",
        "fec0::1",
        "not-an-ip",
      ].forEach((address) => assert(webhooks.isDisallowedAddress(address), address));
      assert(!webhooks.isDisallowedAddress("::ffff:808:808"), "::ffff:8.8.8.8 is public");
    });

    it("rejects webhook URLs with IPv4-mapped private hosts", async () => {
      delete process.env.WEBHOOK_ALLOW_PRIVATE_TARGETS;
      try {
        for (const url of ["https://[::ffff:127.0.0.1]/", "https://[::ffff:169.254.169.254]/latest", "https://[::127.0.0.1]/", "https://[2002:7f00:1::]/"]) {
          assert(webhooks.validateWebhookUrl(url), url);
          const result = await webhooks.deliverOnce({ id: "wh_x", url, events: ["*"], secret: "s", createdTime: 0 }, "msg_1", "{}");
          assert.strictEqual(result.ok, false, url);
        }
      } finally {
        process.env.WEBHOOK_ALLOW_PRIVATE_TARGETS = "true";
      }
    });

    it("limits how often a test event can be sent", async () => {
      const created = await api("post", `/apps/${app.name}/webhooks`).send({ url: receiverUrl }).expect(201);
      await api("post", `/apps/${app.name}/webhooks/${created.body.webhook.id}/test`).expect(200);
      const second = await api("post", `/apps/${app.name}/webhooks/${created.body.webhook.id}/test`).expect(409);
      assert.equal(second.headers["retry-after"], "5");
    });

    it("removes webhooks when the app changes owner or is deleted", async () => {
      await api("post", `/apps/${app.name}/webhooks`).send({ url: receiverUrl }).expect(201);
      const appId = app.id;
      await api("post", `/apps/${app.name}/transfer/${member.email}`).expect(201);
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.equal((await webhooks.listWebhooks(storage, appId)).length, 0);

      const otherApp: storageTypes.App = await storage.addApp(owner.id, testUtils.makeStorageApp());
      await webhooks.addWebhook(storage, otherApp.id, { id: webhooks.newWebhookId(), url: receiverUrl, events: ["*"], secret: "s", createdTime: 0 });
      await api("delete", `/apps/${otherApp.name}`).expect(204);
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.equal((await webhooks.listWebhooks(storage, otherApp.id)).length, 0);
    });

    it("only the owner can manage webhooks", async () => {
      await addMember();
      await api("post", `/apps/${app.name}/webhooks`, memberKey.name).send({ url: receiverUrl }).expect(403);
    });
  });

  describe("Idempotency-Key", () => {
    it("replays a promotion instead of repeating it", async () => {
      await release(staging.name).expect(201);
      const key = "promote-" + crypto.randomBytes(6).toString("hex");
      const url = deploymentUrl(staging) + `/promote/${production.name}`;

      const first = await api("post", url).set("Idempotency-Key", key).send({}).expect(201);
      const second = await api("post", url).set("Idempotency-Key", key).send({}).expect(201);
      assert.deepEqual(second.body, first.body);
      assert.equal(second.headers["idempotent-replayed"], "true");

      const history = await api("get", deploymentUrl(production) + "/history").expect(200);
      assert.equal(history.body.history.length, 1);

      // Same key, different request.
      await api("post", deploymentUrl(production) + `/promote/${staging.name}`).set("Idempotency-Key", key).send({}).expect(422);
    });

    it("replays a release upload", async () => {
      const key = "release-" + crypto.randomBytes(6).toString("hex");
      const first = await release(staging.name).set("Idempotency-Key", key).expect(201);
      const second = await release(staging.name).set("Idempotency-Key", key).expect(201);
      assert.equal(second.body.package.label, first.body.package.label);

      // A different file with the same key is a different request.
      await release(staging.name, "1.0.0", TEST_ZIP).set("Idempotency-Key", key).expect(422);
    });

    it("does not store failed requests", async () => {
      const key = "rollback-" + crypto.randomBytes(6).toString("hex");
      await api("post", deploymentUrl(staging) + "/rollback").set("Idempotency-Key", key).expect(404);
      await release(staging.name).expect(201);
      await release(staging.name, "1.0.0", TEST_ZIP).expect(201);
      await api("post", deploymentUrl(staging) + "/rollback").set("Idempotency-Key", key).expect(201);
    });

    it("stores the response even when the client disconnected first", async () => {
      const records: any = {};
      const memoryStorage: any = {
        getExtensionRecord: (pk: string, rk: string) => Promise.resolve(records[pk + rk] ? { data: records[pk + rk], etag: "*" } : null),
        insertExtensionRecord: (pk: string, rk: string, data: any) => {
          records[pk + rk] = data;
          return Promise.resolve();
        },
        updateExtensionRecord: (pk: string, rk: string, data: any) => {
          records[pk + rk] = data;
          return Promise.resolve();
        },
        deleteExtensionRecord: (pk: string, rk: string) => {
          delete records[pk + rk];
          return Promise.resolve();
        },
      };
      const express = require("express");
      const http = require("http");
      const miniApp = express();
      miniApp.use((req: any, res: any, next: any) => {
        req.user = { id: "acct" };
        next();
      });
      let handled: () => void;
      const handlerDone = new Promise<void>((resolve) => (handled = resolve));
      miniApp.post("/slow", idempotencyMiddleware(memoryStorage), (req: any, res: any) => {
        setTimeout(() => {
          res.status(201).send({ ok: true });
          handled();
        }, 200);
      });
      const server = http.createServer(miniApp);
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      try {
        const port = server.address().port;
        const request = http.request({ host: "127.0.0.1", port, method: "POST", path: "/slow", headers: { "Idempotency-Key": "k1" } });
        request.on("error", () => {});
        request.end();
        setTimeout(() => request.destroy(), 50);
        await handlerDone;
        await new Promise((resolve) => setTimeout(resolve, 50));
        const stored: any = Object.values(records)[0];
        assert.equal(stored.state, "completed");
        assert.equal(stored.statusCode, 201);
      } finally {
        server.close();
      }
    });

        it("runs the request normally when the idempotency store fails", async () => {
      const failingStorage: any = {
        getExtensionRecord: () => Promise.reject(new Error("TableNotFound")),
      };
      let nextCalled = false;
      const fakeReq: any = { header: () => "key-1", user: { id: "a" }, method: "POST", baseUrl: "", path: "/x", body: {} };
      const fakeRes: any = { headersSent: false, on: () => {} };
      idempotencyMiddleware(failingStorage)(fakeReq, fakeRes, () => {
        nextCalled = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert(nextCalled);
    });

    it("rejects an over-long key", async () => {
      await api("post", deploymentUrl(staging) + "/rollback").set("Idempotency-Key", "x".repeat(300)).expect(400);
    });
  });

  describe("previews", () => {
    it("rollback-preview names the target without changing anything", async () => {
      await release(staging.name).expect(201);
      await release(staging.name, "1.0.0", TEST_ZIP).expect(201);

      const preview = await api("get", deploymentUrl(staging) + "/rollback-preview").expect(200);
      assert.equal(preview.body.current.label, "v2");
      assert.equal(preview.body.target.label, "v1");

      await api("get", deploymentUrl(staging) + "/rollback-preview/v2").expect(409);
      await api("get", deploymentUrl(staging) + "/rollback-preview/v9").expect(404);
      const history = await api("get", deploymentUrl(staging) + "/history").expect(200);
      assert.equal(history.body.history.length, 2);
    });

    it("release-preview reports gates, rollouts and identical packages", async () => {
      const first = await release(staging.name).expect(201);
      let preview = await api("get", deploymentUrl(staging) + "/release-preview").expect(200);
      assert.equal(preview.body.ok, true);
      assert.equal(preview.body.nextLabel, "v2");

      preview = await api("get", deploymentUrl(staging) + `/release-preview?appVersion=1.0.0&packageHash=${first.body.package.packageHash}`).expect(200);
      assert.equal(preview.body.ok, false);
      assert(preview.body.checks.some((check: any) => check.name === "notIdenticalToCurrentRelease" && !check.ok));

      await api("patch", deploymentUrl(staging)).send({ requirePromotion: true }).expect(200);
      preview = await api("get", deploymentUrl(staging) + "/release-preview").expect(200);
      assert(preview.body.checks.some((check: any) => check.name === "releaseGates" && !check.ok));
      preview = await api("get", deploymentUrl(staging) + "/release-preview?kind=promote").expect(200);
      assert(preview.body.checks.some((check: any) => check.name === "releaseGates" && check.ok));

      await api("get", deploymentUrl(staging) + "/release-preview?appVersion=not-a-version").expect(400);
    });
  });

  describe("daily metrics", () => {
    it("reports that metrics are off without Redis", async () => {
      const response = await api("get", deploymentUrl(staging) + "/metrics/daily").expect(200);
      assert.deepEqual(response.body, { days: [], metricsEnabled: false });
    });
  });

  describe("package caching", () => {
    it("uploads packages with an immutable Cache-Control header", async () => {
      const response = await release(staging.name).expect(201);
      const blob = await request(response.body.package.blobUrl).head("").expect(200);
      assert.equal(blob.headers["cache-control"], "public, max-age=31536000, immutable");
    });
  });
});

describe("Redis metrics clear", () => {
  it("also deletes the per-day hashes, so a cleared deployment's daily metrics start empty", async () => {
    const redisModule = await import("../script/redis-manager");
    const manager: any = new redisModule.RedisManager();
    const deleted: string[] = [];
    // A fake connected client: only what clearMetricsForDeploymentKey touches.
    manager._opsClient = {};
    manager._metricsClient = {};
    manager._setupMetricsClientPromise = Promise.resolve();
    manager._promisifiedMetricsClient = {
      del: (...keys: string[]) => {
        deleted.push(...keys);
        return Promise.resolve(keys.length);
      },
    };

    await manager.clearMetricsForDeploymentKey("key1");

    const utilities = redisModule.Utilities;
    assert(deleted.indexOf(utilities.getDeploymentKeyLabelsHash("key1")) !== -1);
    assert(deleted.indexOf(utilities.getDeploymentKeyClientsHash("key1")) !== -1);
    for (let i = 0; i < redisModule.DAILY_METRICS_RETENTION_DAYS; i++) {
      const date = utilities.getUtcDate(Date.now() - i * 24 * 60 * 60 * 1000);
      assert(deleted.indexOf(utilities.getDeploymentKeyLabelsDailyHash("key1", date)) !== -1, date);
    }
  });
});
