// CLI tests for the commands that use the newer server features: collaborator roles, deployment
// settings, app-scoped access keys, webhooks and the audit log.

import * as assert from "assert";
import * as sinon from "sinon";
import Q = require("q");
import * as cli from "../script/types/cli";
import * as cmdexec from "../script/command-executor";
import { SdkStub } from "./cli";

class ExtrasSdkStub extends SdkStub {
  public updateCollaboratorPermission(): Q.Promise<void> {
    return Q(<void>null);
  }

  public updateDeploymentSettings(appName: string, deploymentName: string, settings: any): Q.Promise<any> {
    const deployment: any = { name: deploymentName, key: "6" };
    if (settings.requirePromotion) deployment.requirePromotion = true;
    if (settings.requireAccessKey) deployment.requireAccessKey = true;
    if (settings.autoDisable) deployment.autoDisable = { minReports: 50, ...settings.autoDisable };
    return Q(deployment);
  }

  public getWebhooks(): Q.Promise<any[]> {
    return Q([{ id: "wh_1", url: "https://example.com/hook", events: ["*"], createdTime: 1471460856191 }]);
  }

  public addWebhook(appName: string, url: string, events?: string[]): Q.Promise<any> {
    return Q({ id: "wh_2", url, events: events || ["*"], createdTime: 1471460856191, secret: "whsec_abc" });
  }

  public removeWebhook(): Q.Promise<void> {
    return Q(<void>null);
  }

  public testWebhook(): Q.Promise<any> {
    return Q({ ok: false, statusCode: 500 });
  }

  public getAuditLog(): Q.Promise<any[]> {
    return Q([{ time: 1471460856191, action: "release.created", accountId: "a1", actorEmail: "dev@example.com", deploymentName: "Staging", label: "v1" }]);
  }
}

describe("CLI extras", () => {
  let log: sinon.SinonStub;
  let sandbox: sinon.SinonSandbox;
  let sdk: ExtrasSdkStub;

  beforeEach((): void => {
    sandbox = sinon.createSandbox();
    sandbox.stub(cmdexec, "confirm").callsFake(() => Q(true));
    log = sandbox.stub(cmdexec, "log").callsFake(() => {});
    sdk = new ExtrasSdkStub();
    (cmdexec as any).sdk = sdk;
  });

  afterEach((): void => {
    sandbox.restore();
  });

  function run(command: cli.ICommand): Q.Promise<void> {
    return <Q.Promise<void>>(<any>cmdexec.execute(command));
  }

  function expectFailure(command: cli.ICommand, message: RegExp): Q.Promise<void> {
    return run(command).then(
      () => assert.fail("should have failed"),
      (error: Error) => assert(message.test(error.message), error.message)
    );
  }

  describe("collaborators", () => {
    it("adds a collaborator without a role as before", () => {
      const addCollaborator: sinon.SinonSpy = <any>sandbox.spy(sdk, "addCollaborator");
      return run(<cli.ICollaboratorAddCommand>{ type: cli.CommandType.collaboratorAdd, appName: "a", email: "b@b.com" }).then(() => {
        sinon.assert.calledWithExactly(addCollaborator, "a", "b@b.com", undefined);
        sinon.assert.calledWithExactly(log, 'Successfully added "b@b.com" as a collaborator to the app "a".');
      });
    });

    it("adds a viewer, whatever the case of the role", () => {
      const addCollaborator: sinon.SinonSpy = <any>sandbox.spy(sdk, "addCollaborator");
      return run(<cli.ICollaboratorAddCommand>{ type: cli.CommandType.collaboratorAdd, appName: "a", email: "b@b.com", role: "viewer" }).then(
        () => {
          sinon.assert.calledWithExactly(addCollaborator, "a", "b@b.com", "Viewer");
          sinon.assert.calledWithExactly(log, 'Successfully added "b@b.com" as a viewer (read-only) to the app "a".');
        }
      );
    });

    it("rejects an unknown role", () => {
      return expectFailure(
        <cli.ICollaboratorRoleCommand>{ type: cli.CommandType.collaboratorRole, appName: "a", email: "b@b.com", role: "Owner" },
        /not a valid role/
      );
    });

    it("changes a role", () => {
      const update: sinon.SinonSpy = <any>sandbox.spy(sdk, "updateCollaboratorPermission");
      return run(<cli.ICollaboratorRoleCommand>{ type: cli.CommandType.collaboratorRole, appName: "a", email: "b@b.com", role: "Collaborator" }).then(
        () => sinon.assert.calledWithExactly(update, "a", "b@b.com", "Collaborator")
      );
    });
  });

  describe("deployment settings", () => {
    function settingsCommand(fields: Partial<cli.IDeploymentSettingsCommand>): cli.IDeploymentSettingsCommand {
      return <cli.IDeploymentSettingsCommand>{ type: cli.CommandType.deploymentSettings, appName: "a", deploymentName: "Production", format: "json", ...fields };
    }

    it("only reads the settings when no option is given", () => {
      const update: sinon.SinonSpy = <any>sandbox.spy(sdk, "updateDeploymentSettings");
      const get: sinon.SinonSpy = <any>sandbox.spy(sdk, "getDeployment");
      return run(settingsCommand({})).then(() => {
        sinon.assert.notCalled(update);
        sinon.assert.calledOnce(get);
        assert.deepEqual(JSON.parse(log.args[0][0]), { requirePromotion: false, requireAccessKey: false, autoDisable: null });
      });
    });

    it("sends only the options given", () => {
      const update: sinon.SinonSpy = <any>sandbox.spy(sdk, "updateDeploymentSettings");
      return run(settingsCommand({ requirePromotion: true, autoDisableRate: 20, autoDisableMinReports: 100 })).then(() => {
        sinon.assert.calledWithExactly(update, "a", "Production", { requirePromotion: true, autoDisable: { failureRate: 0.2, minReports: 100 } });
      });
    });

    it("turns settings off", () => {
      const update: sinon.SinonSpy = <any>sandbox.spy(sdk, "updateDeploymentSettings");
      return run(settingsCommand({ requireAccessKey: false, noAutoDisable: true })).then(() => {
        sinon.assert.calledWithExactly(update, "a", "Production", { requireAccessKey: false, autoDisable: null });
      });
    });

    it("validates the auto-disable options", () => {
      return expectFailure(settingsCommand({ autoDisableRate: 0 }), /percentage/)
        .then(() => expectFailure(settingsCommand({ autoDisableRate: 150 }), /percentage/))
        .then(() => expectFailure(settingsCommand({ autoDisableMinReports: 10 }), /needs --autoDisableRate/))
        .then(() => expectFailure(settingsCommand({ autoDisableRate: 10, autoDisableMinReports: 1.5 }), /whole number/))
        .then(() => expectFailure(settingsCommand({ noAutoDisable: true, autoDisableRate: 10 }), /cannot be combined/));
    });
  });

  describe("access keys", () => {
    it("passes the app scope through", () => {
      const addAccessKey: sinon.SinonSpy = <any>sandbox.stub(sdk, "addAccessKey").callsFake((name: string) =>
        Q(<any>{ key: "key123", name, createdTime: 1, expires: 2, apps: ["MyApp"] })
      );
      return run(<cli.IAccessKeyAddCommand>{ type: cli.CommandType.accessKeyAdd, name: "ci", ttl: 1000, apps: ["MyApp"] }).then(() => {
        sinon.assert.calledWithExactly(addAccessKey, "ci", 1000, ["MyApp"]);
        sinon.assert.calledWithExactly(log, "The key can only be used for these apps: MyApp.");
      });
    });

    it("creates an unscoped key as before", () => {
      const addAccessKey: sinon.SinonSpy = <any>sandbox.spy(sdk, "addAccessKey");
      return run(<cli.IAccessKeyAddCommand>{ type: cli.CommandType.accessKeyAdd, name: "ci", ttl: 1000 }).then(() => {
        sinon.assert.calledWithExactly(addAccessKey, "ci", 1000, undefined);
        assert.equal(log.callCount, 2);
      });
    });
  });

  describe("webhooks", () => {
    it("shows the secret once when adding", () => {
      const addWebhook: sinon.SinonSpy = <any>sandbox.spy(sdk, "addWebhook");
      return run(<cli.IWebhookAddCommand>{ type: cli.CommandType.webhookAdd, appName: "a", url: "https://example.com/hook", events: ["release.created"] }).then(
        () => {
          sinon.assert.calledWithExactly(addWebhook, "a", "https://example.com/hook", ["release.created"], undefined);
          sinon.assert.calledWithExactly(log, "Signing secret: whsec_abc");
        }
      );
    });

    it("lists webhooks as JSON", () => {
      return run(<cli.IWebhookListCommand>{ type: cli.CommandType.webhookList, appName: "a", format: "json" }).then(() => {
        assert.equal(JSON.parse(log.args[0][0])[0].id, "wh_1");
      });
    });

    it("removes a webhook after confirmation", () => {
      const removeWebhook: sinon.SinonSpy = <any>sandbox.spy(sdk, "removeWebhook");
      return run(<cli.IWebhookRemoveCommand>{ type: cli.CommandType.webhookRemove, appName: "a", webhookId: "wh_1" }).then(() =>
        sinon.assert.calledWithExactly(removeWebhook, "a", "wh_1")
      );
    });

    it("fails when the test event is not accepted", () => {
      return run(<cli.IWebhookTestCommand>{ type: cli.CommandType.webhookTest, appName: "a", webhookId: "wh_1" }).then(
        () => assert.fail("should have failed"),
        (error: Error) => assert(/HTTP 500/.test(error.message))
      );
    });
  });

  describe("audit", () => {
    it("prints the audit log", () => {
      const getAuditLog: sinon.SinonSpy = <any>sandbox.spy(sdk, "getAuditLog");
      return run(<cli.IAuditListCommand>{ type: cli.CommandType.auditList, appName: "a", limit: 10, format: "json" }).then(() => {
        sinon.assert.calledWithExactly(getAuditLog, "a", 10);
        assert.equal(JSON.parse(log.args[0][0])[0].action, "release.created");
      });
    });
  });
});
