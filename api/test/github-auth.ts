// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import * as assert from "assert";
import * as express from "express";
import * as path from "path";
import * as passportGitHub from "passport-github2";
import * as supertest from "supertest";

import { PassportAuthentication } from "../script/routes/passport-authentication";

// The GitHub OAuth round trip is replaced by a stub of the strategy's authenticate(), so these
// tests check only what the callback route does with each outcome.
describe("GitHub sign-in callback", () => {
  const ENV_NAMES = ["SERVER_URL", "GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET"];
  const savedEnv: { [name: string]: string } = {};
  let app: express.Express;
  const strategyPrototype: any = passportGitHub.Strategy.prototype;
  const realAuthenticate = strategyPrototype.authenticate;
  // Each test sets what the stubbed authenticate() does; it runs with passport's strategy actions bound to this.
  let fakeAuthenticate: (this: any) => void;

  before(() => {
    ENV_NAMES.forEach((name: string) => (savedEnv[name] = process.env[name]));
    process.env["SERVER_URL"] = "http://localhost:3000";
    process.env["GITHUB_CLIENT_ID"] = "test-client-id";
    process.env["GITHUB_CLIENT_SECRET"] = "test-client-secret";

    strategyPrototype.authenticate = function (this: any): void {
      fakeAuthenticate.call(this);
    };

    app = express();
    app.set("views", path.join(__dirname, "..", "script", "views"));
    app.set("view engine", "ejs");
    app.use(new PassportAuthentication({ storage: null }).getRouter());
  });

  after(() => {
    strategyPrototype.authenticate = realAuthenticate;
    ENV_NAMES.forEach((name: string) => {
      if (savedEnv[name] === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = savedEnv[name];
      }
    });
  });

  it("shows a page, not a 500, when GitHub lists no email addresses", async () => {
    // What passport-github2 0.1.12 does when /user/emails returns an empty list.
    fakeAuthenticate = function (this: any) {
      this.error(new Error("Failed to fetch user emails"));
    };

    const res = await supertest(app).get("/auth/callback/github").expect(403);
    assert.match(res.text, /couldn't get an email address/);
    assert.match(res.text, /GitHub/);
  });

  it("shows the same page when the GitHub profile has no primary email", async () => {
    fakeAuthenticate = function (this: any) {
      this.success({ id: "1", provider: "github", displayName: "No Email", _json: {} });
    };

    const res = await supertest(app).get("/auth/callback/github").expect(403);
    assert.match(res.text, /GitHub/);
  });

  it("still treats a failed request to GitHub as an error", async () => {
    fakeAuthenticate = function (this: any) {
      const error = new Error("Failed to fetch user emails");
      error.name = "InternalOAuthError";
      this.error(error);
    };

    await supertest(app).get("/auth/callback/github").expect(500);
  });
});
