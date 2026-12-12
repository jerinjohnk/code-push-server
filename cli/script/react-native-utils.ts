import * as fs from "fs";
import * as path from "path";
import * as childProcess from "child_process";
import { coerce, compare, valid } from "semver";
import { fileDoesNotExistOrIsDirectory } from "./utils/file-utils";

const g2js = require("gradle-to-js/lib/parser");

export function isValidVersion(version: string): boolean {
  return !!valid(version) || /^\d+\.\d+$/.test(version);
}

function formatProcessOutput(label: string, output: string): string {
  const trimmedOutput = output.trim();
  return trimmedOutput ? `\n${label}:\n${trimmedOutput}` : "";
}

/**
 * hermesc arguments: only the caller's flags, as before. No optimization level is added here:
 * apps choose it with --extra-hermes-flags (some ship iOS without -O on purpose).
 */
export function getHermesArgs(bundleName: string, outputFolder: string, sourcemapOutput: string, extraHermesFlags: string[]): string[] {
  const hermesExtraFlags: string[] = extraHermesFlags || [];
  const args: string[] = ["-emit-binary", "-out", path.join(outputFolder, bundleName + ".hbc"), path.join(outputFolder, bundleName)];

  args.push(...hermesExtraFlags);

  // hermesc refuses -output-source-map given twice.
  if (sourcemapOutput && hermesExtraFlags.indexOf("-output-source-map") === -1) {
    args.push("-output-source-map");
  }

  return args;
}

const SOURCE_MAP_DEBUG_ID_KEYS: string[] = ["debugId", "debug_id"];

/** debugId fields of a source map (used by crash reporters to match maps), or {} if none. */
export function readSourceMapDebugIdFields(sourcemapPath: string): { [key: string]: string } {
  const fields: { [key: string]: string } = {};
  let raw: string;
  try {
    raw = fs.readFileSync(sourcemapPath, "utf-8");
  } catch (error) {
    return fields;
  }

  // Cheap check before parsing: maps can be very large and most have no debug id.
  if (raw.indexOf("debugId") === -1 && raw.indexOf("debug_id") === -1) {
    return fields;
  }

  try {
    const parsed: any = JSON.parse(raw);
    for (const key of SOURCE_MAP_DEBUG_ID_KEYS) {
      if (parsed && typeof parsed[key] === "string") {
        fields[key] = parsed[key];
      }
    }
  } catch (error) {
    // Not JSON: nothing to keep.
  }

  return fields;
}

/** Put debugId fields back into a source map that lost them (compose-source-maps drops them). */
export function restoreSourceMapDebugIdFields(sourcemapPath: string, fields: { [key: string]: string }): void {
  if (!Object.keys(fields).length) {
    return;
  }

  const parsed: any = JSON.parse(fs.readFileSync(sourcemapPath, "utf-8"));
  let changed: boolean = false;
  for (const key of Object.keys(fields)) {
    if (parsed[key] === undefined) {
      parsed[key] = fields[key];
      changed = true;
    }
  }

  if (changed) {
    fs.writeFileSync(sourcemapPath, JSON.stringify(parsed));
  }
}

export async function runHermesEmitBinaryCommand(
    bundleName: string,
    outputFolder: string,
    sourcemapOutput: string,
    extraHermesFlags: string[],
    gradleFile: string
): Promise<void> {
  const hermesArgs: string[] = getHermesArgs(bundleName, outputFolder, sourcemapOutput, extraHermesFlags);

  const hermesCommand = await getHermesCommand(gradleFile);
  const hermesProcess = childProcess.spawn(hermesCommand, hermesArgs);
  const hermesCommandLine = `${hermesCommand} ${hermesArgs.join(" ")}`;
  let hermesStdout = "";
  let hermesStderr = "";

  return new Promise<void>((resolve, reject) => {
    hermesProcess.on("error", (error: Error) => {
      reject(new Error(`Could not run the Hermes compiler "${hermesCommand}": ${error.message}`));
    });

    hermesProcess.stdout.on("data", (data: Buffer) => {
      hermesStdout += data.toString();
    });

    hermesProcess.stderr.on("data", (data: Buffer) => {
      hermesStderr += data.toString();
    });

    hermesProcess.on("close", (exitCode: number, signal: string) => {
      if (exitCode !== 0) {
        reject(
          new Error(
            `"hermes" command failed (exitCode=${exitCode}, signal=${signal}).` +
              `\nCommand:\n${hermesCommandLine}` +
              formatProcessOutput("Hermes stdout", hermesStdout) +
              formatProcessOutput("Hermes stderr", hermesStderr)
          )
        );
        return;
      }
      // Copy HBC bundle to overwrite JS bundle
      const source = path.join(outputFolder, bundleName + ".hbc");
      const destination = path.join(outputFolder, bundleName);
      fs.copyFile(source, destination, (err) => {
        if (err) {
          console.error(err);
          reject(new Error(`Copying file ${source} to ${destination} failed. "hermes" previously exited with code ${exitCode}.`));
          return;
        }
        fs.unlink(source, (err) => {
          if (err) {
            console.error(err);
            reject(err);
            return;
          }
          resolve(null as void);
        });
      });
    });
  }).then(() => {
    if (!sourcemapOutput) {
      // skip source map compose if source map is not enabled
      return;
    }

    const composeSourceMapsPath = getComposeSourceMapsPath();
    if (!composeSourceMapsPath) {
      throw new Error("react-native compose-source-maps.js scripts is not found");
    }

    const jsCompilerSourceMapFile = path.join(outputFolder, bundleName + ".hbc" + ".map");
    if (!fs.existsSync(jsCompilerSourceMapFile)) {
      throw new Error(`sourcemap file ${jsCompilerSourceMapFile} is not found`);
    }

    // compose-source-maps drops the packager map's debugId; keep it for crash symbolication.
    const debugIdFields = readSourceMapDebugIdFields(sourcemapOutput);

    return new Promise<void>((resolve, reject) => {
      const composeSourceMapsArgs = [composeSourceMapsPath, sourcemapOutput, jsCompilerSourceMapFile, "-o", sourcemapOutput];

      // https://github.com/facebook/react-native/blob/master/react.gradle#L211
      // https://github.com/facebook/react-native/blob/master/scripts/react-native-xcode.sh#L178
      // packager.sourcemap.map + hbc.sourcemap.map = sourcemap.map
      const composeSourceMapsProcess = childProcess.spawn("node", composeSourceMapsArgs);
      console.log(`${composeSourceMapsPath} ${composeSourceMapsArgs.join(" ")}`);

      composeSourceMapsProcess.stdout.on("data", (data: Buffer) => {
        console.log(data.toString().trim());
      });

      composeSourceMapsProcess.stderr.on("data", (data: Buffer) => {
        console.error(data.toString().trim());
      });

      composeSourceMapsProcess.on("close", (exitCode: number, signal: string) => {
        if (exitCode !== 0) {
          reject(new Error(`"compose-source-maps" command failed (exitCode=${exitCode}, signal=${signal}).`));
          return;
        }

        try {
          restoreSourceMapDebugIdFields(sourcemapOutput, debugIdFields);
        } catch (error) {
          console.warn(`Could not keep the source map's debugId; crash symbolication may not work for this release (${error.message}).`);
        }

        // Delete the HBC sourceMap, otherwise it will be included in 'code-push' bundle as well
        fs.unlink(jsCompilerSourceMapFile, (err) => {
          if (err) {
            console.error(err);
            reject(err);
            return;
          }

          resolve(null);
        });
      });
    });
  });
}

/**
 * The app module's Gradle file: the given file, or build.gradle (else build.gradle.kts) in the given
 * folder (default android/app).
 */
export function getBuildGradlePath(gradleFile: string): string {
  let buildGradlePath: string = path.join("android", "app");
  if (gradleFile) {
    buildGradlePath = gradleFile;
  }
  if (directoryExistsSync(buildGradlePath)) {
    const groovyFile: string = path.join(buildGradlePath, "build.gradle");
    const kotlinFile: string = path.join(buildGradlePath, "build.gradle.kts");
    buildGradlePath = fileDoesNotExistOrIsDirectory(groovyFile) && !fileDoesNotExistOrIsDirectory(kotlinFile) ? kotlinFile : groovyFile;
  }

  if (fileDoesNotExistOrIsDirectory(buildGradlePath)) {
    throw new Error(`Unable to find gradle file "${buildGradlePath}".`);
  }

  return buildGradlePath;
}

export function isKotlinGradleFile(buildGradlePath: string): boolean {
  return /\.kts$/i.test(buildGradlePath);
}

function parseBuildGradleFile(gradleFile: string) {
  const buildGradlePath = getBuildGradlePath(gradleFile);

  // The Groovy parser can't read Kotlin DSL files; they have no legacy project.ext.react block.
  if (isKotlinGradleFile(buildGradlePath)) {
    return Promise.resolve({});
  }

  return g2js.parseFile(buildGradlePath).catch(() => {
    throw new Error(`Unable to parse the "${buildGradlePath}" file. Please ensure it is a well-formed Gradle file.`);
  });
}

/**
 * Read a static value set in android { defaultConfig { ... } } of a Kotlin DSL (or Groovy) Gradle
 * file, e.g. versionName = "1.2.3" or versionName("1.2.3"). Returns the literal string, the
 * expression text for a non-literal value, or null if it isn't set there.
 */
export function readGradleDefaultConfigValue(content: string, property: string): string {
  const withoutComments: string = content.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'])\/\/[^\n]*/g, "$1");
  const blockContent = (source: string, name: string): string => {
    const match: RegExpExecArray = new RegExp(`(^|[^\\w.])${name}\\s*\\{`).exec(source);
    if (!match) {
      return null;
    }

    let depth: number = 1;
    const start: number = match.index + match[0].length;
    for (let i = start; i < source.length; i++) {
      if (source[i] === "{") depth++;
      if (source[i] === "}" && --depth === 0) return source.slice(start, i);
    }

    return null;
  };

  const android: string = blockContent(withoutComments, "android");
  const defaultConfig: string = android && blockContent(android, "defaultConfig");
  if (!defaultConfig) {
    return null;
  }

  // Only statements directly in defaultConfig (not nested blocks).
  let direct: string = "";
  let depth: number = 0;
  for (const character of defaultConfig) {
    if (character === "{") depth++;
    if (depth === 0) direct += character;
    if (character === "}") depth--;
  }

  // versionName = value, versionName(value) or (Groovy) versionName value, to the end of the statement.
  const valueMatch: RegExpExecArray = new RegExp(`(?:^|[\\s;])${property}\\s*(=|\\(|\\s)\\s*([^\\n;]+)`).exec(direct);
  if (!valueMatch) {
    return null;
  }

  let raw: string = valueMatch[2].trim();
  if (valueMatch[1] === "(") {
    raw = raw.replace(/\)\s*$/, "").trim();
  }

  const literal: RegExpMatchArray = raw.match(/^"([^"$\\]*)"$|^'([^'\\]*)'$/);
  return literal ? (literal[1] !== undefined ? literal[1] : literal[2]) : raw;
}

/**
 * gradle.properties files to look in for a property, nearest first: the module folder, then each
 * parent up to the Gradle root (the folder with settings.gradle[.kts]), plus the usual android/
 * locations.
 */
export function getGradlePropertiesCandidates(buildGradlePath: string): string[] {
  const candidates: string[] = [];
  const projectRoot: string = path.resolve(process.cwd());
  let directory: string = path.resolve(path.dirname(buildGradlePath));
  for (let i = 0; i < 10; i++) {
    candidates.push(path.join(directory, "gradle.properties"));
    if (fs.existsSync(path.join(directory, "settings.gradle")) || fs.existsSync(path.join(directory, "settings.gradle.kts"))) {
      break;
    }

    // Never look outside the project folder.
    const parent: string = path.dirname(directory);
    if (parent === directory || directory === projectRoot || path.relative(projectRoot, parent).startsWith("..")) {
      break;
    }

    directory = parent;
  }

  for (const known of [path.join("android", "app", "gradle.properties"), path.join("android", "gradle.properties")]) {
    if (candidates.indexOf(path.resolve(known)) === -1) {
      candidates.push(path.resolve(known));
    }
  }

  return candidates;
}

async function getHermesCommandFromGradle(gradleFile: string): Promise<string> {
  const buildGradle: any = await parseBuildGradleFile(gradleFile);
  const hermesCommandProperty: any = Array.from(buildGradle["project.ext.react"] || []).find((prop: string) =>
    prop.trim().startsWith("hermesCommand:")
  );
  if (hermesCommandProperty) {
    return hermesCommandProperty.replace("hermesCommand:", "").trim().slice(1, -1);
  } else {
    return "";
  }
}

function getAndroidGradlePropertiesPath(gradleFile: string): string {
  const buildGradlePath = getBuildGradlePath(gradleFile);
  return path.join(path.dirname(path.dirname(buildGradlePath)), "gradle.properties");
}

/** hermesEnabled from the nearest gradle.properties that sets it (see getGradlePropertiesCandidates). */
function findGradleHermesProperty(gradleFile: string): string {
  // The Android project's gradle.properties (next to the app module) first, as before.
  const primary: string = getGradleProperty(getAndroidGradlePropertiesPath(gradleFile), "hermesEnabled");
  if (primary !== null) {
    return primary;
  }

  for (const candidate of getGradlePropertiesCandidates(getBuildGradlePath(gradleFile))) {
    const value: string = getGradleProperty(candidate, "hermesEnabled");
    if (value !== null) {
      return value;
    }
  }

  return null;
}

function getGradleProperty(gradlePropertiesPath: string, propertyName: string): string {
  if (fileDoesNotExistOrIsDirectory(gradlePropertiesPath)) {
    return null;
  }

  const gradleProperties = fs.readFileSync(gradlePropertiesPath, "utf-8");
  for (const line of gradleProperties.split(/\r?\n/)) {
    const trimmedLine = line.trim();
    if (!trimmedLine || trimmedLine.startsWith("#")) {
      continue;
    }

    const propertyMatch = /^([^=]+)=(.*)$/.exec(trimmedLine);
    if (propertyMatch && propertyMatch[1].trim() === propertyName) {
      return propertyMatch[2].trim();
    }
  }

  return null;
}

function getReactNativeMajorMinorVersion(): string {
  const reactNativeVersion = coerce(getReactNativeVersion());
  return reactNativeVersion && reactNativeVersion.version;
}

/** Whether the project's react-native is at least `version` (false if the version is unknown). */
function isReactNativeAtLeast(version: string): boolean {
  const current: string = getReactNativeMajorMinorVersion();
  return !!current && compare(current, version) >= 0;
}

export function getAndroidHermesEnabled(gradleFile: string): Promise<boolean> {
  return parseBuildGradleFile(gradleFile).then((buildGradle: any) => {
    const legacyHermesFlag = Array.from(buildGradle["project.ext.react"] || []).find((line: string) =>
      /^enableHermes\s{0,}:\s{0,}(true|false)/.test(line)
    );
    if (legacyHermesFlag) {
      return /^enableHermes\s{0,}:\s{0,}true/.test(legacyHermesFlag as string);
    }

    const hermesEnabledProperty = findGradleHermesProperty(gradleFile);
    if (hermesEnabledProperty !== null) {
      return hermesEnabledProperty.toLowerCase() === "true";
    }

    return isReactNativeAtLeast("0.84.0");
  });
}

export function getiOSHermesEnabled(podFile: string): boolean {
  let podPath = podFile;
  const defaultPodPaths = [path.join("ios", "Podfile"), path.join("iOS", "Podfile")];
  if (!podPath) {
    podPath = defaultPodPaths.find((podFilePath: string) => !fileDoesNotExistOrIsDirectory(podFilePath));
  }

  if (fileDoesNotExistOrIsDirectory(podPath)) {
    if (podFile) {
      throw new Error(`Unable to find Podfile file "${podFile}".`);
    }

    throw new Error(`Unable to find Podfile file "${defaultPodPaths[0]}" or "${defaultPodPaths[1]}".`);
  }

  // Only a literal `hermes_enabled => true` turns Hermes on, exactly as earlier CLI versions did.
  // Apps whose Podfile computes the flag (Expo's `podfile_properties[...]` form) keep getting
  // plain JS unless --useHermes is passed, so an upgrade never changes what a release ships.
  const podFileContents = fs.readFileSync(podPath).toString();
  return /([^#\n]*:?hermes_enabled(\s+|\n+)?(=>|:)(\s+|\n+)?true)/.test(podFileContents);
}

function getHermesOSBin(): string {
  switch (process.platform) {
    case "win32":
      return "win64-bin";
    case "darwin":
      return "osx-bin";
    case "freebsd":
    case "linux":
    case "sunos":
    default:
      return "linux64-bin";
  }
}

function getHermesOSExe(): string {
  // Unknown version: assume a current react-native ("hermesc").
  const react63orAbove = !getReactNativeMajorMinorVersion() || isReactNativeAtLeast("0.63.0");
  const hermesExecutableName = react63orAbove ? "hermesc" : "hermes";
  switch (process.platform) {
    case "win32":
      return hermesExecutableName + ".exe";
    default:
      return hermesExecutableName;
  }
}

async function getHermesCommand(gradleFile: string): Promise<string> {
  const fileExists = (file: string): boolean => {
    try {
      return fs.statSync(file).isFile();
    } catch (e) {
      return false;
    }
  };
  // Hermes is bundled with react-native since 0.69
  const bundledHermesEngine = path.join(getReactNativePackagePath(), "sdks", "hermesc", getHermesOSBin(), getHermesOSExe());
  if (fileExists(bundledHermesEngine)) {
    return bundledHermesEngine;
  }

  const gradleHermesCommand = await getHermesCommandFromGradle(gradleFile);
  if (gradleHermesCommand) {
    return path.join("android", "app", gradleHermesCommand.replace("%OS-BIN%", getHermesOSBin()));
  } else {
    // assume if hermes-engine exists it should be used instead of hermesvm
    const hermesEngine = path.join("node_modules", "hermes-engine", getHermesOSBin(), getHermesOSExe());
    if (fileExists(hermesEngine)) {
      return hermesEngine;
    }

    const hermesCompilerPackagePath = getPackagePath("hermes-compiler", [process.cwd(), getReactNativePackagePath()]);
    if (hermesCompilerPackagePath) {
      const hermesCompiler = path.join(hermesCompilerPackagePath, "hermesc", getHermesOSBin(), getHermesOSExe());
      if (fileExists(hermesCompiler)) {
        return hermesCompiler;
      }
    }

    return path.join("node_modules", "hermesvm", getHermesOSBin(), "hermes");
  }
}

function getPackagePath(packageName: string, searchPaths: string[]): string {
  try {
    return path.dirname(require.resolve(`${packageName}/package.json`, { paths: searchPaths }));
  } catch (e) {
    return null;
  }
}

function getComposeSourceMapsPath(): string {
  // detect if compose-source-maps.js script exists
  const composeSourceMaps = path.join(getReactNativePackagePath(), "scripts", "compose-source-maps.js");
  if (fs.existsSync(composeSourceMaps)) {
    return composeSourceMaps;
  }
  return null;
}

/**
 * The installed react-native package folder, resolved the way Node resolves it from the project
 * (the project's node_modules, then each parent's), so a package hoisted to a monorepo root is found.
 */
export function getReactNativePackagePath(): string {
  const packagePath: string = getPackagePath("react-native", [process.cwd()]);
  if (packagePath && directoryExistsSync(packagePath)) {
    return packagePath;
  }

  return path.join("node_modules", "react-native");
}

/** The version of the installed react-native package, or null if it can't be read. */
function getInstalledReactNativeVersion(): string {
  try {
    const packageJson: any = JSON.parse(fs.readFileSync(path.join(getReactNativePackagePath(), "package.json"), "utf-8"));
    return packageJson && typeof packageJson.version === "string" && valid(packageJson.version) ? packageJson.version : null;
  } catch (error) {
    return null;
  }
}

/**
 * The react-native CLI script to run "bundle" with. Kept as the familiar relative path when
 * react-native is in the project's own node_modules; otherwise resolved like Node does (monorepos).
 */
export function getReactNativeCliPath(): string {
  const oldCli: string = path.join("node_modules", "react-native", "local-cli", "cli.js");
  if (fs.existsSync(oldCli)) {
    return oldCli;
  }

  const localCli: string = path.join("node_modules", "react-native", "cli.js");
  if (fs.existsSync(localCli)) {
    return localCli;
  }

  const resolvedCli: string = path.join(getReactNativePackagePath(), "cli.js");
  return fs.existsSync(resolvedCli) ? resolvedCli : localCli;
}

export function directoryExistsSync(dirname: string): boolean {
  try {
    return fs.statSync(dirname).isDirectory();
  } catch (err) {
    if (err.code !== "ENOENT") {
      throw err;
    }
  }
  return false;
}

export function getReactNativeVersion(): string {
  let packageJsonFilename;
  let projectPackageJson;
  try {
    packageJsonFilename = path.join(process.cwd(), "package.json");
    projectPackageJson = JSON.parse(fs.readFileSync(packageJsonFilename, "utf-8"));
  } catch (error) {
    throw new Error(
      `Unable to find or read "package.json" in the CWD. The "release-react" command must be executed in a React Native project folder.`
    );
  }

  const projectName: string = projectPackageJson.name;
  if (!projectName) {
    throw new Error(`The "package.json" file in the CWD does not have the "name" field set.`);
  }

  const declaredVersion: string =
    (projectPackageJson.dependencies && projectPackageJson.dependencies["react-native"]) ||
    (projectPackageJson.devDependencies && projectPackageJson.devDependencies["react-native"]);

  if (!declaredVersion) {
    return declaredVersion;
  }

  // Prefer the installed version: the declared one can be a range or a reference that isn't a
  // version at all (e.g. "workspace:*", "catalog:", a git URL).
  return getInstalledReactNativeVersion() || declaredVersion;
}
