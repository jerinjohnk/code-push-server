import * as assert from "assert";
import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import sign from "../script/sign";

describe("sign", () => {
  let workDir: string;
  let contentsDir: string;
  let privateKeyPath: string;
  const signaturePath = (): string => path.join(contentsDir, ".codepushrelease");

  beforeEach(() => {
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), "code-push-sign-test-"));
    contentsDir = path.join(workDir, "CodePush");
    fs.mkdirSync(contentsDir);
    fs.writeFileSync(path.join(contentsDir, "index.bundle"), "console.log('hello');");

    const { privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
    privateKeyPath = path.join(workDir, "private.pem");
    fs.writeFileSync(privateKeyPath, privateKey.export({ type: "pkcs8", format: "pem" }));
  });

  afterEach(() => {
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  it("writes a signature", async () => {
    await sign(privateKeyPath, contentsDir);
    assert.ok(fs.readFileSync(signaturePath(), "utf8").split(".").length === 3, "signature should be a JWT");
  });

  it("replaces a signature left by a previous run", async () => {
    await sign(privateKeyPath, contentsDir);
    fs.writeFileSync(path.join(contentsDir, "index.bundle"), "console.log('changed');");
    const firstSignature = fs.readFileSync(signaturePath(), "utf8");

    await sign(privateKeyPath, contentsDir);

    const secondSignature = fs.readFileSync(signaturePath(), "utf8");
    assert.notStrictEqual(secondSignature, firstSignature);
  });

  it("rejects an invalid key without writing a signature", async () => {
    const invalidKeyPath = path.join(workDir, "invalid.pem");
    fs.writeFileSync(invalidKeyPath, "not a key");

    await assert.rejects(sign(invalidKeyPath, contentsDir), /signing key file was not valid/);
    assert.strictEqual(fs.existsSync(signaturePath()), false);
  });
});
