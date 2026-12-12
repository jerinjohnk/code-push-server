// Tests for the release-react build improvements (React Native resolution, Hermes arguments,
// source map debug ids, Kotlin DSL Gradle files), release signing, GET retries and the CI
// access-key environment variables.

import * as assert from "assert";
import * as crypto from "crypto";
import * as fs from "fs";
import * as http from "http";
import * as os from "os";
import * as path from "path";
import AccountManager = require("../script/management-sdk");
import * as cmdexec from "../script/command-executor";
import sign from "../script/sign";
import {
  getBuildGradlePath,
  getGradlePropertiesCandidates,
  getHermesArgs,
  getReactNativeCliPath,
  getReactNativeVersion,
  readGradleDefaultConfigValue,
  readSourceMapDebugIdFields,
  restoreSourceMapDebugIdFields,
} from "../script/react-native-utils";

function writeFile(filePath: string, contents: string = ""): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, contents);
}

describe("release-react build improvements", () => {
  let originalCwd: string;
  let workDir: string;

  beforeEach(() => {
    originalCwd = process.cwd();
    workDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "code-push-tier3-")));
  });

  afterEach(() => {
    process.chdir(originalCwd);
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  describe("Hermes arguments", () => {
    it("adds no optimization level of its own (iOS releases deliberately ship without -O)", () => {
      assert.deepEqual(getHermesArgs("index.android.bundle", "/out", null, []), [
        "-emit-binary",
        "-out",
        path.join("/out", "index.android.bundle.hbc"),
        path.join("/out", "index.android.bundle"),
      ]);
    });

    it("passes the caller's optimization flag through unchanged", () => {
      for (const flag of ["-O0", "-Og", "-O", "-Os"]) {
        const args = getHermesArgs("b", "/out", null, [flag]);
        assert.equal(args.filter((arg) => /^-O/.test(arg)).length, 1, flag);
        assert(args.indexOf(flag) !== -1, flag);
      }
    });

    it("passes -output-source-map once", () => {
      assert.equal(getHermesArgs("b", "/out", "b.map", []).filter((arg) => arg === "-output-source-map").length, 1);
      assert.equal(
        getHermesArgs("b", "/out", "b.map", ["-output-source-map"]).filter((arg) => arg === "-output-source-map").length,
        1
      );
      assert.equal(getHermesArgs("b", "/out", null, []).indexOf("-output-source-map"), -1);
    });
  });

  describe("source map debug ids", () => {
    it("restores debugId fields that compose-source-maps dropped", () => {
      const mapPath = path.join(workDir, "index.map");
      writeFile(mapPath, JSON.stringify({ version: 3, mappings: "", debugId: "abc", debug_id: "abc" }));
      const fields = readSourceMapDebugIdFields(mapPath);
      assert.deepEqual(fields, { debugId: "abc", debug_id: "abc" });

      writeFile(mapPath, JSON.stringify({ version: 3, mappings: "AAAA" }));
      restoreSourceMapDebugIdFields(mapPath, fields);
      assert.deepEqual(JSON.parse(fs.readFileSync(mapPath, "utf-8")), { version: 3, mappings: "AAAA", debugId: "abc", debug_id: "abc" });
    });

    it("leaves maps without a debug id untouched", () => {
      const mapPath = path.join(workDir, "index.map");
      const contents = JSON.stringify({ version: 3, mappings: "" }, null, 2);
      writeFile(mapPath, contents);
      const fields = readSourceMapDebugIdFields(mapPath);
      assert.deepEqual(fields, {});
      restoreSourceMapDebugIdFields(mapPath, fields);
      assert.equal(fs.readFileSync(mapPath, "utf-8"), contents);
      assert.deepEqual(readSourceMapDebugIdFields(path.join(workDir, "missing.map")), {});
    });
  });

  describe("React Native resolution", () => {
    it("uses the installed version over the declared range, and accepts devDependencies", () => {
      writeFile(path.join(workDir, "package.json"), JSON.stringify({ name: "App", devDependencies: { "react-native": "workspace:*" } }));
      writeFile(path.join(workDir, "node_modules", "react-native", "package.json"), JSON.stringify({ name: "react-native", version: "0.76.3" }));
      process.chdir(workDir);
      assert.equal(getReactNativeVersion(), "0.76.3");
    });

    it("falls back to the declared version when react-native is not installed", () => {
      writeFile(path.join(workDir, "package.json"), JSON.stringify({ name: "App", dependencies: { "react-native": "^0.72.0" } }));
      process.chdir(workDir);
      assert.equal(getReactNativeVersion(), "^0.72.0");
    });

    it("is undefined for a project that doesn't declare react-native, even if one is installed", () => {
      writeFile(path.join(workDir, "package.json"), JSON.stringify({ name: "App", dependencies: {} }));
      writeFile(path.join(workDir, "node_modules", "react-native", "package.json"), JSON.stringify({ version: "0.76.3" }));
      process.chdir(workDir);
      assert(!getReactNativeVersion());
    });

    it("keeps the relative CLI path for a local install and finds a hoisted one in a monorepo", () => {
      const appDir = path.join(workDir, "apps", "mobile");
      writeFile(path.join(appDir, "package.json"), JSON.stringify({ name: "mobile", dependencies: { "react-native": "0.76.3" } }));
      writeFile(path.join(workDir, "node_modules", "react-native", "package.json"), JSON.stringify({ name: "react-native", version: "0.76.3" }));
      writeFile(path.join(workDir, "node_modules", "react-native", "cli.js"));
      process.chdir(appDir);
      assert.equal(getReactNativeCliPath(), path.join(workDir, "node_modules", "react-native", "cli.js"));
      assert.equal(getReactNativeVersion(), "0.76.3");

      writeFile(path.join(appDir, "node_modules", "react-native", "cli.js"));
      writeFile(path.join(appDir, "node_modules", "react-native", "package.json"), JSON.stringify({ name: "react-native", version: "0.76.3" }));
      assert.equal(getReactNativeCliPath(), path.join("node_modules", "react-native", "cli.js"));
    });
  });

  describe("Kotlin DSL Gradle files", () => {
    it("uses build.gradle.kts only when there is no build.gradle", () => {
      process.chdir(workDir);
      writeFile(path.join("android", "app", "build.gradle.kts"), "");
      assert.equal(getBuildGradlePath(null), path.join("android", "app", "build.gradle.kts"));
      writeFile(path.join("android", "app", "build.gradle"), "");
      assert.equal(getBuildGradlePath(null), path.join("android", "app", "build.gradle"));
      assert.equal(getBuildGradlePath(path.join("android", "app", "build.gradle.kts")), path.join("android", "app", "build.gradle.kts"));
      assert.throws(() => getBuildGradlePath(path.join("android", "missing")), /Unable to find gradle file/);
    });

    it("reads versionName from defaultConfig", () => {
      const gradle = `
plugins { id("com.android.application") }
android {
    namespace = "com.example"
    // versionName = "9.9.9"
    buildTypes {
        release { versionNameSuffix = "-release" }
    }
    defaultConfig {
        applicationId = "com.example"
        versionCode = 12
        versionName = "2.4.1"
        ndk { abiFilters += listOf("arm64-v8a") }
    }
}`;
      assert.equal(readGradleDefaultConfigValue(gradle, "versionName"), "2.4.1");
      assert.equal(readGradleDefaultConfigValue(gradle, "versionCode"), "12");
      assert.equal(readGradleDefaultConfigValue(`android { defaultConfig { versionName("3.0") } }`, "versionName"), "3.0");
      assert.equal(
        readGradleDefaultConfigValue(`android {\n defaultConfig {\n versionName = project.property("VERSION_NAME") as String\n }\n}`, "versionName"),
        'project.property("VERSION_NAME") as String'
      );
      assert.equal(readGradleDefaultConfigValue(`android { }`, "versionName"), null);
    });

    it("maps property references to gradle.properties keys", () => {
      const name = (expression: string) => cmdexec.getGradlePropertyReferenceName(expression);
      assert.equal(name("VERSION_NAME"), "VERSION_NAME");
      assert.equal(name("project.VERSION_NAME"), "VERSION_NAME");
      assert.equal(name('project.property("VERSION_NAME") as String'), "VERSION_NAME");
      assert.equal(name('findProperty("VERSION_NAME") as String?'), "VERSION_NAME");
      assert.equal(name('rootProject.extra["VERSION_NAME"] as String'), "VERSION_NAME");
      assert.equal(name('providers.gradleProperty("VERSION_NAME").get()'), "VERSION_NAME");
      assert.equal(name('project.properties["VERSION_NAME"] as String'), "VERSION_NAME");
      // More than one lookup: not treated as a property reference (fails later instead of mis-targeting).
      assert.notEqual(name("property('VERSION_NAME') + '-beta'"), "VERSION_NAME");
      assert.notEqual(name("findProperty('VERSION_NAME') ?: '1.0'"), "VERSION_NAME");
    });

    it("looks for gradle.properties up to the Gradle root", () => {
      writeFile(path.join(workDir, "android", "settings.gradle.kts"), "");
      writeFile(path.join(workDir, "android", "app", "build.gradle.kts"), "");
      process.chdir(workDir);
      const candidates = getGradlePropertiesCandidates(path.join("android", "app", "build.gradle.kts"));
      assert.deepEqual(candidates.slice(0, 2), [
        path.join(workDir, "android", "app", "gradle.properties"),
        path.join(workDir, "android", "gradle.properties"),
      ]);
      assert.equal(candidates.indexOf(path.join(workDir, "gradle.properties")), -1);
    });

    it("never looks for gradle.properties outside the project folder", () => {
      writeFile(path.join(workDir, "android", "app", "build.gradle"), "");
      process.chdir(workDir);
      const candidates = getGradlePropertiesCandidates(path.join("android", "app", "build.gradle"));
      assert(candidates.every((candidate) => candidate.startsWith(workDir + path.sep)), candidates.join(", "));
    });
  });
});

describe("release signing key type", () => {
  let workDir: string;

  beforeEach(() => {
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), "code-push-sign-type-"));
    writeFile(path.join(workDir, "CodePush", "index.bundle"), "1");
  });

  afterEach(() => {
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  it("rejects a non-RSA key with a clear message", async () => {
    const { privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const keyPath = path.join(workDir, "ec.pem");
    fs.writeFileSync(keyPath, privateKey.export({ type: "pkcs8", format: "pem" }));
    await assert.rejects(sign(keyPath, path.join(workDir, "CodePush")), /must be an RSA private key \(found "ec"\)/);
    assert(!fs.existsSync(path.join(workDir, "CodePush", ".codepushrelease")));
  });
});

describe("management SDK GET retries", () => {
  let server: http.Server;
  let serverUrl: string;
  let responses: number[];
  let requests: string[];
  const originalDelays: number[] = (<any>AccountManager).GET_RETRY_DELAYS_MS;

  before((done) => {
    (<any>AccountManager).GET_RETRY_DELAYS_MS = [5, 5];
    server = http.createServer((req, res) => {
      requests.push(`${req.method} ${req.url}`);
      const status = responses.length ? responses.shift() : 200;
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(status === 200 ? { apps: [] } : { message: `status ${status}` }));
    });
    server.listen(0, "127.0.0.1", () => {
      serverUrl = `http://127.0.0.1:${(<any>server.address()).port}`;
      done();
    });
  });

  after((done) => {
    (<any>AccountManager).GET_RETRY_DELAYS_MS = originalDelays;
    server.close(() => done());
  });

  beforeEach(() => {
    requests = [];
    responses = [];
  });

  it("retries a GET after a temporary gateway error", async () => {
    responses = [503, 502];
    const apps = await new AccountManager("key", null, serverUrl).getApps();
    assert.deepEqual(apps, []);
    assert.equal(requests.length, 3);
  });

  it("gives up after two retries", async () => {
    responses = [504, 504, 504, 504];
    await assert.rejects(Promise.resolve(new AccountManager("key", null, serverUrl).getApps()), (error: any) => error.statusCode === 504);
    assert.equal(requests.length, 3);
  });

  it("does not retry other errors or other methods", async () => {
    responses = [500];
    await assert.rejects(Promise.resolve(new AccountManager("key", null, serverUrl).getApps()), (error: any) => error.statusCode === 500);
    assert.equal(requests.length, 1);

    requests = [];
    responses = [503];
    await assert.rejects(Promise.resolve(new AccountManager("key", null, serverUrl).addApp("x")), (error: any) => error.statusCode === 503);
    assert.equal(requests.length, 1);
  });
});

describe("CI access key from the environment", () => {
  const saved = { key: process.env.CODE_PUSH_ACCESS_KEY, url: process.env.CODE_PUSH_SERVER_URL };

  afterEach(() => {
    for (const [name, value] of [
      ["CODE_PUSH_ACCESS_KEY", saved.key],
      ["CODE_PUSH_SERVER_URL", saved.url],
    ]) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  it("reads the key and optional server URL", () => {
    delete process.env.CODE_PUSH_ACCESS_KEY;
    delete process.env.CODE_PUSH_SERVER_URL;
    assert.strictEqual(cmdexec.getEnvironmentConnectionInfo(), undefined);

    process.env.CODE_PUSH_ACCESS_KEY = " abc ";
    assert.deepEqual(cmdexec.getEnvironmentConnectionInfo(), { accessKey: "abc" });

    process.env.CODE_PUSH_SERVER_URL = "https://codepush.example.com";
    assert.deepEqual(cmdexec.getEnvironmentConnectionInfo(), { accessKey: "abc", customServerUrl: "https://codepush.example.com" });
  });
});

describe("new CLI options against a server without the features", () => {
  let server: http.Server;
  let serverUrl: string;
  let requests: string[];
  // Behaves like the old server: ignores "apps", the collaborator role and deployment settings.
  before((done) => {
    server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        requests.push(`${req.method} ${req.url}`);
        const send = (status: number, payload?: any) => {
          res.writeHead(status, { "Content-Type": "application/json" });
          res.end(payload ? JSON.stringify(payload) : "");
        };
        if (req.method === "POST" && req.url === "/accessKeys/") {
          return send(201, { accessKey: { name: "secret", friendlyName: JSON.parse(body).friendlyName, createdTime: 1, expires: 2 } });
        }
        if (req.method === "POST" && /^\/apps\/a\/collaborators\//.test(req.url)) return send(201);
        if (req.method === "GET" && req.url === "/apps/a/collaborators") {
          return send(200, { collaborators: { "me@example.com": { permission: "Owner" }, "v@example.com": { permission: "Collaborator" } } });
        }
        if (req.method === "PATCH" && req.url === "/apps/a/deployments/Staging") {
          return send(200, { deployment: { name: "Staging", key: "k" } });
        }
        if (req.method === "DELETE") return send(204);
        send(404, { message: "not found" });
      });
    });
    server.listen(0, "127.0.0.1", () => {
      serverUrl = `http://127.0.0.1:${(<any>server.address()).port}`;
      done();
    });
  });

  after((done) => {
    server.close(() => done());
  });

  beforeEach(() => {
    requests = [];
  });

  it("removes a key that the server created without the app limit", async () => {
    await assert.rejects(
      Promise.resolve(new AccountManager("key", null, serverUrl).addAccessKey("ci", 1000, ["a"])),
      /does not support access keys limited to apps/
    );
    assert(requests.indexOf("DELETE /accessKeys/ci") !== -1, requests.join(", "));
  });

  it("removes a collaborator that the server added with more access than asked", async () => {
    await assert.rejects(
      Promise.resolve(new AccountManager("key", null, serverUrl).addCollaborator("a", "V@example.com", "Viewer")),
      /does not support the "Viewer" role/
    );
    assert(requests.indexOf("DELETE /apps/a/collaborators/v@example.com") !== -1, requests.join(", "));
  });

  it("adds a plain collaborator without an extra check", async () => {
    await new AccountManager("key", null, serverUrl).addCollaborator("a", "v@example.com");
    assert.deepEqual(requests, ["POST /apps/a/collaborators/v@example.com"]);
  });

  it("reports deployment settings the server ignored", async () => {
    await assert.rejects(
      Promise.resolve(new AccountManager("key", null, serverUrl).updateDeploymentSettings("a", "Staging", { requirePromotion: true })),
      /does not support deployment settings/
    );
  });
});
