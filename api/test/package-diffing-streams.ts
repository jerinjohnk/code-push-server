// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import * as assert from "assert";
import * as crypto from "crypto";
import * as fs from "fs";
import * as http from "http";
import * as net from "net";
import * as os from "os";
import * as path from "path";
import yauzl = require("yauzl");
import yazl = require("yazl");

import { getTempDirectory } from "../script/environment";
import { PackageManifest } from "../script/utils/hash-utils";
import { PackageDiffer } from "../script/utils/package-diffing";

interface ZipEntry {
  name: string;
  data: Buffer;
  compress: boolean;
}

function writeZip(filePath: string, entries: ZipEntry[]): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const zipFile = new yazl.ZipFile();
    entries.forEach((entry: ZipEntry) => zipFile.addBuffer(entry.data, entry.name, { compress: entry.compress }));
    zipFile.outputStream
      .pipe(fs.createWriteStream(filePath))
      .on("close", () => resolve())
      .on("error", reject);
    zipFile.end();
  });
}

function readZip(filePath: string): Promise<Map<string, Buffer>> {
  return new Promise((resolve, reject) => {
    yauzl.open(filePath, { lazyEntries: true }, (error?: Error, zipFile?: yauzl.ZipFile) => {
      if (error) {
        reject(error);
        return;
      }

      const contents = new Map<string, Buffer>();
      zipFile.on("error", reject);
      zipFile.on("end", () => resolve(contents));
      zipFile.on("entry", (entry: yauzl.Entry) => {
        zipFile.openReadStream(entry, (streamError?: Error, readStream?: NodeJS.ReadableStream) => {
          if (streamError) {
            reject(streamError);
            return;
          }

          const chunks: Buffer[] = [];
          readStream.on("data", (chunk: Buffer) => chunks.push(chunk));
          readStream.on("error", reject);
          readStream.on("end", () => {
            contents.set(entry.fileName, Buffer.concat(chunks));
            zipFile.readEntry();
          });
        });
      });
      zipFile.readEntry();
    });
  });
}

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<T>((resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not finish within ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

describe("Package diffing streams", () => {
  let dir: string;
  const differ = new PackageDiffer(/*storage*/ null, /*maxPackagesToDiff*/ 1);

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "diff-streams-"));
  });

  after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("finishes a diff whose changed files are compressed", async function () {
    this.timeout(20000);

    // A compressed bundle and a stored asset, as in a React Native release. With the last changed
    // entry compressed, the diff used to wait for a stream count that never reached zero.
    const bundle = Buffer.from("var a = 1;\n".repeat(200000));
    const asset = crypto.randomBytes(64 * 1024);
    const newArchive = path.join(dir, "new.zip");
    await writeZip(newArchive, [
      { name: "CodePush/assets/image.png", data: asset, compress: false },
      { name: "CodePush/unchanged.txt", data: Buffer.from("same"), compress: true },
      { name: "CodePush/index.android.bundle", data: bundle, compress: true },
    ]);

    const oldManifest = new PackageManifest(
      new Map<string, string>()
        .set("CodePush/index.android.bundle", "oldhash")
        .set("CodePush/unchanged.txt", "samehash")
        .set("CodePush/removed.txt", "removedhash")
    );
    const newManifest = new PackageManifest(
      new Map<string, string>()
        .set("CodePush/index.android.bundle", "newhash")
        .set("CodePush/unchanged.txt", "samehash")
        .set("CodePush/assets/image.png", "assethash")
    );

    const diffPath: string = await withTimeout(differ.generateDiffArchive(oldManifest, newManifest, newArchive), 10000, "The diff");
    try {
      const contents = await readZip(diffPath);
      assert.deepStrictEqual(Array.from(contents.keys()).sort(), [
        "CodePush/assets/image.png",
        "CodePush/index.android.bundle",
        "hotcodepush.json",
      ]);
      assert.ok(contents.get("CodePush/index.android.bundle").equals(bundle));
      assert.ok(contents.get("CodePush/assets/image.png").equals(asset));
      assert.deepStrictEqual(JSON.parse(contents.get("hotcodepush.json").toString()), { deletedFiles: ["CodePush/removed.txt"] });
    } finally {
      fs.rmSync(diffPath, { force: true });
    }
  });

  it("rejects a diff of a damaged archive and removes the partial diff file", async () => {
    const damaged = path.join(dir, "damaged.zip");
    fs.writeFileSync(damaged, "this is not a zip file");
    const oldManifest = new PackageManifest(new Map<string, string>().set("CodePush/main.jsbundle", "oldhash"));
    const newManifest = new PackageManifest(new Map<string, string>().set("CodePush/main.jsbundle", "newhash"));

    const workDir: string = getTempDirectory();
    const countDiffFiles = (): number => fs.readdirSync(workDir).filter((name: string) => name.startsWith("diff_")).length;
    const before = countDiffFiles();
    await assert.rejects(withTimeout(differ.generateDiffArchive(oldManifest, newManifest, damaged), 5000, "The diff"));
    await new Promise((resolve) => setTimeout(resolve, 50)); // The partial file is unlinked asynchronously.
    assert.ok(countDiffFiles() <= before, "a partial diff was left in the temp folder");
  });

  describe("when the blob server drops the connection mid-download", () => {
    let server: http.Server;
    let url: string;
    const sockets = new Set<net.Socket>();

    before((done) => {
      server = http.createServer((req: http.IncomingMessage, res: http.ServerResponse) => {
        // Promise more bytes than are sent, then reset the connection.
        res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": "100000" });
        res.write(Buffer.alloc(1000, "x"), () => setTimeout(() => req.socket.destroy(), 20));
      });
      server.on("connection", (socket: net.Socket) => {
        sockets.add(socket);
        socket.on("close", () => sockets.delete(socket));
      });
      server.listen(0, "127.0.0.1", () => {
        url = `http://127.0.0.1:${(<net.AddressInfo>server.address()).port}/blob`;
        done();
      });
    });

    after((done) => {
      sockets.forEach((socket: net.Socket) => socket.destroy());
      server.close(() => done());
    });

    // Without an error handler on the response, the reset was an uncaught exception that ended the process.
    it("rejects the manifest download", async () => {
      await assert.rejects(withTimeout((<any>differ).getManifest({ manifestBlobUrl: url }), 5000, "The manifest download"));
    });

    it("rejects the archive download and removes the partial file", async () => {
      const workDir: string = getTempDirectory();
      const before = fs.readdirSync(workDir).filter((name: string) => name.startsWith("temp_")).length;
      await assert.rejects(withTimeout((<any>differ).downloadArchiveFromUrl(url), 5000, "The archive download"));
      await new Promise((resolve) => setTimeout(resolve, 50)); // The partial file is unlinked asynchronously.
      const after = fs.readdirSync(workDir).filter((name: string) => name.startsWith("temp_")).length;
      assert.ok(after <= before, "a partial download was left in the temp folder");
    });
  });
});
