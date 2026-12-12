#!/usr/bin/env node

// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import * as parser from "./command-parser";
import * as execute from "./command-executor";
// chalk 5+ is an ES module: require() returns its namespace.
import chalkModule = require("chalk");
const chalk = chalkModule.default;

function run() {
  const command = parser.createCommand();

  if (!command) {
    parser.showHelp(/*showRootDescription*/ false);

    // Invalid arguments exit with an error code, so that scripts and CI notice. Running the CLI
    // with no arguments at all only shows the help.
    const usageError = parser.getUsageError();
    if (usageError.detail) {
      console.error(chalk.red(`[Error]  ${usageError.detail}`));
    }
    if (process.argv.length > 2) {
      process.exitCode = 1;
    }
    return;
  }

  execute
    .execute(command)
    .catch((error: any): void => {
      console.error(chalk.red(`[Error]  ${error.message}`));
      process.exit(1);
    })
    .done();
}

run();
