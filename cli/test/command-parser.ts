// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import * as assert from "assert";
import * as childProcess from "child_process";
import * as os from "os";
import * as path from "path";

// The parser reads process.argv when its module loads, so each case runs in a child process.
const PARSER_PATH = path.join(__dirname, "..", "script", "command-parser.js");
const CLI_PATH = path.join(__dirname, "..", "script", "cli.js");

interface ParseResult {
  command: any;
  usageError: { failed: boolean; detail: string };
}

function parse(args: string[]): ParseResult {
  const script = `
    process.argv = [process.argv[0], "code-push-standalone"].concat(${JSON.stringify(args)});
    console.log = () => {}; // Help output
    const parser = require(${JSON.stringify(PARSER_PATH)});
    const command = parser.createCommand();
    process.stdout.write(JSON.stringify({ command: command || null, usageError: parser.getUsageError() }));
  `;
  const output: string = childProcess.execFileSync(process.execPath, ["-e", script], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  return JSON.parse(output);
}

function runCli(args: string[]): { status: number; stderr: string } {
  // An empty home folder: no saved login, so nothing can reach a server.
  const result = childProcess.spawnSync(process.execPath, [CLI_PATH].concat(args), {
    encoding: "utf8",
    env: Object.assign({}, process.env, { HOME: os.tmpdir(), USERPROFILE: os.tmpdir() }),
  });
  return { status: result.status, stderr: result.stderr };
}

describe("Command parser", function () {
  this.timeout(20000);

  it("keeps a positional target binary version as written", () => {
    const result = parse(["release", "MyApp", "./www", "1.10"]);
    assert.strictEqual(result.command.appStoreVersion, "1.10");
  });

  it("keeps a numeric app name as a string", () => {
    const result = parse(["app", "add", "123"]);
    assert.strictEqual(result.command.appName, "123");
  });

  it("accepts Hermes flags joined with =", () => {
    const result = parse(["release-react", "MyApp", "ios", "--extra-hermes-flags=-O", "--hf=-w"]);
    assert.deepStrictEqual(result.command.extraHermesFlags, ["-O", "-w"]);
  });

  it("rejects a Hermes flag given as a separate argument instead of dropping it", () => {
    const result = parse(["release-react", "MyApp", "ios", "--extra-hermes-flags", "-O"]);
    assert.strictEqual(result.command, null);
    assert.strictEqual(result.usageError.failed, true);
    assert.match(result.usageError.detail, /--extra-hermes-flags=-O/);
  });

  it("exits with an error code for invalid arguments", () => {
    assert.strictEqual(runCli(["release", "MyApp", "./www"]).status, 1);
    assert.strictEqual(runCli(["app"]).status, 1);
    assert.strictEqual(runCli(["notacommand"]).status, 1);

    const hermes = runCli(["release-react", "MyApp", "ios", "--hf", "-O"]);
    assert.strictEqual(hermes.status, 1);
    assert.match(hermes.stderr, /--hf=-O/);
  });

  it("exits with 0 when only showing the help or version", () => {
    assert.strictEqual(runCli([]).status, 0);
    assert.strictEqual(runCli(["--help"]).status, 0);
    assert.strictEqual(runCli(["--version"]).status, 0);
  });
});
