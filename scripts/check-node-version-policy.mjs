import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isNode24ImageTag } from "./node-image-policy.mjs";
import { applicationNodePolicy, applicationNodeWorkflows } from "./application-node-policy.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pinnedDistributionManifests = new Set([
  path.join(repoRoot, "packages/paperclip-runner/scripts/pi-distribution/package.json"),
  path.join(repoRoot, "packages/paperclip-runner/scripts/kimi-distribution/package.json"),
]);
const expectedEngine = ">=24.22.1";
const expectedTypes = "^24.0.0";
const failures = [];
const skippedDirectories = new Set([".git", ".paperclip", "coverage", "data", "dist", "node_modules", "provider-assets"]);

function relative(filePath) {
  return path.relative(repoRoot, filePath) || ".";
}

function walk(directory, visit) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory() && skippedDirectories.has(entry.name)) continue;
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) walk(entryPath, visit);
    else if (entry.isFile()) visit(entryPath);
  }
}

walk(repoRoot, (filePath) => {
  if (path.basename(filePath) !== "package.json") return;
  const manifest = JSON.parse(fs.readFileSync(filePath, "utf8"));
  for (const section of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
    const specifier = manifest[section]?.["@types/node"];
    if (specifier && specifier !== expectedTypes) {
      failures.push(`${relative(filePath)}: ${section}.@types/node must be ${expectedTypes}, found ${specifier}`);
    }
  }
  // These isolated manifests are hashed into their provider runtime closures.
  // Their runtimes use pinned provider Node releases, independently of the
  // application's Node requirement.
  const manifestEngine = pinnedDistributionManifests.has(filePath)
    ? ">=24.11.0"
    : expectedEngine;
  if (manifest.engines?.node !== manifestEngine) {
    failures.push(`${relative(filePath)}: engines.node must be ${manifestEngine}, found ${manifest.engines?.node ?? "missing"}`);
  }
});

const workflowRoot = path.join(repoRoot, ".github", "workflows");
walk(workflowRoot, (filePath) => {
  if (!/\.ya?ml$/.test(filePath)) return;
  const source = fs.readFileSync(filePath, "utf8");
  if (applicationNodeWorkflows.includes(relative(filePath))) return;
  for (const match of source.matchAll(/node-version:\s*["']?([^\s"'#]+)/g)) {
    const selected = match[1];
    const pinned = /^24\.(\d+)\.(\d+)$/.exec(selected);
    const securePin = pinned && (Number(pinned[1]) > 22 || (Number(pinned[1]) === 22 && Number(pinned[2]) >= 1));
    if (selected !== "24" && !securePin) {
      failures.push(`${relative(filePath)}: node-version must be 24 or a pinned Node >= 24.22.1, found ${selected}`);
    }
  }
});

failures.push(...applicationNodePolicy({
  version: fs.readFileSync(path.join(repoRoot, ".nvmrc"), "utf8").trim(),
  dockerfile: fs.readFileSync(path.join(repoRoot, "Dockerfile"), "utf8"),
  workflows: Object.fromEntries(applicationNodeWorkflows.map(file => [file, fs.readFileSync(path.join(repoRoot, file), "utf8")])),
}));

walk(repoRoot, (filePath) => {
  if (!path.basename(filePath).startsWith("Dockerfile")) return;
  const source = fs.readFileSync(filePath, "utf8");
  for (const match of source.matchAll(/^\s*FROM\s+node:([^\s]+)/gm)) {
    if (!isNode24ImageTag(match[1])) failures.push(`${relative(filePath)}: Node base image must use the Node 24 major, found node:${match[1]}`);
  }
  for (const match of source.matchAll(/^\s*ARG\s+NODE_(?:MAJOR|VERSION)=([^\s]+)/gm)) {
    if (match[1] !== "24") failures.push(`${relative(filePath)}: Node build argument must be 24, found ${match[1]}`);
  }
});

const requiredSourceFragments = [
  [".nvmrc", "24"],
  ["packages/shared/src/node-version.ts", 'MINIMUM_NODE_VERSION = "24.22.1"'],
  ["scripts/install.sh", "MIN_NODE_VERSION=\"${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}.${MIN_NODE_PATCH}\""],
  ["scripts/install.sh", "MIN_NODE_MAJOR=24"],
  ["scripts/install.sh", "MIN_NODE_MINOR=22"],
  ["scripts/install.sh", "MIN_NODE_PATCH=1"],
  ["scripts/install.sh", "DEFAULT_NODE_MAJOR=24"],
  ["docker/agent-runtime/Dockerfile.base", "ARG NODE_VERSION=24"],
  ["packages/adapter-utils/src/sandbox-install-command.ts", "NODE_VERSION=\"v24.22.1\""],
  ["packages/plugins/sandbox-providers/exe-dev/src/plugin.ts", "nodesource.com/setup_24.x"],
  ["packages/plugins/sandbox-providers/modal/src/manifest.ts", 'default: "node:24"'],
  ["cli/esbuild.config.mjs", 'target: "node24"'],
  ["packages/plugins/sdk/src/bundlers.ts", 'target: "node24"'],
  ["scripts/generate-npm-package-json.mjs", `engines: { node: "${expectedEngine}" }`],
];

for (const [filePath, fragment] of requiredSourceFragments) {
  const source = fs.readFileSync(path.join(repoRoot, filePath), "utf8");
  if (!source.includes(fragment)) failures.push(`${filePath}: missing Node 24 policy fragment ${JSON.stringify(fragment)}`);
}
{
  const pinnedVersion = fs.readFileSync(path.join(repoRoot, ".nvmrc"), "utf8").trim();
  const match = /^24\.(\d+)\.(\d+)$/.exec(pinnedVersion);
  if (!match || Number(match[1]) < 22 || (Number(match[1]) === 22 && Number(match[2]) < 1)) {
    failures.push(`.nvmrc: must pin Node 24.22.1 or newer, found ${pinnedVersion}`);
  }
}

if (failures.length > 0) {
  console.error("Node version policy check failed:");
  for (const failure of failures) console.error(`- ${failure}`);
  process.exit(1);
}

console.log("Node version policy check passed (host Node >=24.22.1, pinned Pi manifest preserved, @types/node 24.x).");
