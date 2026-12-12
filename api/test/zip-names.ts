// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import * as assert from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import yazl = require("yazl");

import { generatePackageManifestFromZip } from "../script/utils/hash-utils";

function writeZip(filePath: string, entryName: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const zipFile = new yazl.ZipFile();
    zipFile.addBuffer(Buffer.from('console.log("bundle");'), entryName);
    zipFile.outputStream.pipe(fs.createWriteStream(filePath)).on("close", () => resolve()).on("error", reject);
    zipFile.end();
  });
}

describe("Zip entry names", () => {
  let dir: string;

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "zip-names-"));
  });

  after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("builds a manifest from a zip with forward-slash entry names", async () => {
    const zipPath = path.join(dir, "good.zip");
    await writeZip(zipPath, "CodePush/index.android.bundle");
    const manifest = await generatePackageManifestFromZip(zipPath);
    assert.deepEqual(Array.from(manifest.toMap().keys()), ["CodePush/index.android.bundle"]);
  });

  it("rejects a zip whose entry names contain backslashes, as yauzl 2 did", async () => {
    // Same zip with "\" in place of "/" in the stored names (same length, so the zip stays valid).
    // Android extracts such an entry as one file named "CodePush\index.android.bundle".
    const goodPath = path.join(dir, "source.zip");
    const badPath = path.join(dir, "backslash.zip");
    await writeZip(goodPath, "CodePush/index.android.bundle");
    const bytes = fs.readFileSync(goodPath).toString("latin1").split("CodePush/index").join("CodePush\\index");
    fs.writeFileSync(badPath, Buffer.from(bytes, "latin1"));

    await assert.rejects(generatePackageManifestFromZip(badPath), /invalid characters in fileName/);
  });
});
