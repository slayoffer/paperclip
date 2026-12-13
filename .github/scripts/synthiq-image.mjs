import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

// Writes go through the writer host (SYNA-5295 migration, same as every other
// Synthiq image writer); reads stay anonymous on the read host. Both hostnames
// front the same registry and the same repository name, so a push to
// registry-write is pulled as registry.synthiq.ru/paperclip:<tag>.
const registryRead = "https://registry.synthiq.ru";
const registryWrite = "registry-write.synthiq.ru";
const writeImage = (version) => `${registryWrite}/paperclip:${version}`;
const source = "https://github.com/slayoffer/paperclip";
const digestPattern = /^sha256:[0-9a-f]{64}$/;
const revisionPattern = /^[0-9a-f]{40}$/;
const hash = (bytes) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

export function plan(env) {
  const base = env.REF_NAME?.replace(/^synthiq\//, "");
  if (!env.REF_NAME?.startsWith("synthiq/") || !/^\d+\.\d+\.\d+$/.test(base)) {
    throw new Error("Select a synthiq/<upstream version> branch.");
  }
  const recovery = [env.EXISTING_VERSION, env.EXISTING_REVISION, env.EXISTING_ID].filter(Boolean).length;
  if (recovery !== 0 && recovery !== 3) throw new Error("Supply all three existing-image fields.");
  if (!/^\d+$/.test(env.RUN_NUMBER)) throw new Error("Invalid run number.");
  const version = env.EXISTING_VERSION || `${base}-synthiq.${env.RUN_NUMBER}`;
  if (!version.startsWith(`${base}-synthiq.`) || !/^\d+\.\d+\.\d+-synthiq\.\d+$/.test(version)) {
    throw new Error("The image version must match the selected release branch.");
  }
  return validate({
    version,
    image: writeImage(version),
    revision: env.EXISTING_REVISION || env.GITHUB_SHA,
    image_id: env.EXISTING_ID || "",
  });
}

export function validate(spec, requireId = false) {
  if (!/^\d+\.\d+\.\d+-synthiq\.\d+$/.test(spec.version)) throw new Error("Invalid image version.");
  if (spec.image !== writeImage(spec.version)) throw new Error("Invalid image destination.");
  if (!revisionPattern.test(spec.revision)) throw new Error("Invalid source revision.");
  if ((requireId || spec.image_id) && !digestPattern.test(spec.image_id)) throw new Error("Invalid image identity.");
  return spec;
}

function checkLabels(labels, spec) {
  if (labels?.["org.opencontainers.image.revision"] !== spec.revision
    || labels?.["org.opencontainers.image.version"] !== spec.version
    || labels?.["org.opencontainers.image.source"] !== source) {
    throw new Error("Image labels do not match the selected artifact.");
  }
}

export function inspectImage(spec, exec = execFileSync) {
  validate(spec);
  const [image] = JSON.parse(exec("docker", ["image", "inspect", spec.image], { encoding: "utf8" }));
  if (!digestPattern.test(image?.Id) || (spec.image_id && image.Id !== spec.image_id)) {
    throw new Error("The original image is absent or its identity changed. Do not rebuild it.");
  }
  checkLabels(image.Config?.Labels, spec);
  return { ...spec, image_id: image.Id };
}

// The worker-03 prune holds the registry read-only for each run, and a write then answers 405
// "Method not allowed"; measured windows run from about two minutes to 42 minutes. The deploy helper
// (synthiq-bot scripts/deploy/registry-write.sh) already rides this out: poll while the answer is that
// maintenance rejection, start the clock at the first one, never reset it, and stop with a clear error.
// This publisher had three plain attempts and no wait, so it failed inside any window.
const maintenancePattern = /Method not allowed/i;

function streamPush(args) {
  return new Promise((resolve) => {
    const child = spawn("timeout", args, { stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    const forward = (chunk, stream) => {
      output += chunk.toString();
      stream.write(chunk);
    };
    child.stdout.on("data", (chunk) => forward(chunk, process.stdout));
    child.stderr.on("data", (chunk) => forward(chunk, process.stderr));
    child.on("error", (error) => resolve({ error }));
    child.on("close", (status, signal) => resolve({ status, signal, output }));
  });
}

export async function pushImage(spec, {
  inspect = inspectImage, run = streamPush,
  sleep = (ms) => new Promise((done) => setTimeout(done, ms)), clock = () => Date.now(),
  waitSeconds, pollSeconds,
} = {}) {
  validate(spec, true);
  // An unusable value must not become NaN: `now >= NaN` is false for every clock, which would let the
  // maintenance retries run until the workflow timeout (codex P2). Fall back to the documented default.
  const seconds = (value, fallback) => {
    const number = Number(value);
    return Number.isFinite(number) && number > 0 ? number : fallback;
  };
  const wait = seconds(waitSeconds ?? process.env.REGISTRY_WRITE_WAIT_SECONDS, 900);
  const poll = seconds(pollSeconds ?? process.env.REGISTRY_WRITE_POLL_SECONDS, 30);
  let deadline = 0;
  let failures = 0;
  // The maintenance clock only governs maintenance retries. A 90-minute push that times out after a 405 is
  // an ORDINARY failure and must keep its two remaining attempts (codex P2), so `waiting` scopes the check.
  let waiting = false;
  const expired = () => waiting && deadline !== 0 && clock() >= deadline;
  const timeout = () => new Error(`registry.synthiq.ru stayed read-only (worker-03 prune window) for ${wait}s; `
    + "check registry-standin-prune.service on worker-03.");
  for (;;) {
    // Checked on both sides of the inspection: a stalled inspection must not run past the deadline, and a
    // failed one must not mask the promised maintenance error (codex P2). `inspect` is a local image read.
    if (expired()) throw timeout();
    inspect(spec);
    if (expired()) throw timeout();
    const result = await run(["--signal=TERM", "--kill-after=30s", "5400", "docker", "push", spec.image]);
    if (result.error) throw result.error;
    if (result.status === 0) return;
    // A push killed by our own ceiling is a timeout, even when its stream already showed a maintenance
    // rejection: that is the measured stall (a push waiting forever on the read-only registry), and it must
    // keep its ordinary attempts instead of being reported as an expired maintenance window (codex P2).
    const timedOut = result.signal != null || result.status === 124;
    if (!timedOut && maintenancePattern.test(result.output ?? "")) {
      // A maintenance rejection is not an ordinary failure: it does not consume the three attempts,
      // and it is the only case that waits. The deadline does not move on later rejections.
      waiting = true;
      if (deadline === 0) deadline = clock() + wait * 1000;
      if (expired()) throw timeout();
      // Never sleep past the deadline: a poll interval longer than the remaining wait would overshoot it.
      const pause = Math.min(poll * 1000, deadline - clock());
      console.warn(`registry.synthiq.ru is read-only (worker-03 prune window); `
        + `pushing again in ${Math.ceil(pause / 1000)}s`);
      await sleep(pause);
      continue;
    }
    waiting = false;
    console.error(`Publication attempt ${++failures} failed (${result.status ?? result.signal}).`);
    if (failures >= 3) throw new Error("Publication failed after three attempts.");
  }
}

export async function receipt(spec, fetcher = fetch) {
  validate(spec, true);
  async function get(path, accept) {
    const response = await fetcher(`${registryRead}/v2/paperclip/${path}`, {
      headers: { Accept: accept }, redirect: "error", signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`Registry read failed (${response.status}).`);
    const chunks = [];
    let length = 0;
    for await (const chunk of response.body) {
      length += chunk.length;
      if (length > 2 * 1024 * 1024) throw new Error("Registry metadata exceeds the size limit.");
      chunks.push(chunk);
    }
    const bytes = Buffer.concat(chunks);
    return { bytes, digest: hash(bytes), header: response.headers.get("docker-content-digest") };
  }
  const manifest = await get(`manifests/${spec.version}`, "application/vnd.docker.distribution.manifest.v2+json");
  if (manifest.header !== manifest.digest) throw new Error("The manifest digest does not match its registry header.");
  const parsed = JSON.parse(manifest.bytes);
  if (parsed.schemaVersion !== 2 || parsed.config?.digest !== spec.image_id) {
    throw new Error("The published manifest does not name the original image configuration.");
  }
  const config = await get(`blobs/${spec.image_id}`, "application/octet-stream");
  if (config.digest !== spec.image_id) throw new Error("The image configuration digest does not match.");
  checkLabels(JSON.parse(config.bytes).config?.Labels, spec);
  return { ...spec, digest: manifest.digest, immutable: `registry.synthiq.ru/paperclip@${manifest.digest}` };
}

async function main() {
  const command = process.argv[2];
  if (command === "plan") {
    const spec = plan(process.env);
    for (const [key, value] of Object.entries(spec)) appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${value}\n`);
    return;
  }
  const spec = validate({ image: process.env.IMAGE, version: process.env.VERSION,
    revision: process.env.REVISION, image_id: process.env.IMAGE_ID || "" });
  if (command === "inspect") {
    const result = inspectImage(spec);
    appendFileSync(process.env.GITHUB_OUTPUT, `image_id=${result.image_id}\n`);
  } else if (command === "push") {
    await pushImage(spec);
  } else if (command === "receipt") {
    const result = await receipt(spec);
    writeFileSync("publication.json", `${JSON.stringify(result, null, 2)}\n`);
    appendFileSync(process.env.GITHUB_STEP_SUMMARY,
      `Published: ${result.immutable}\n\nVersion: ${result.version}\n\nRevision: ${result.revision}\n`);
  } else throw new Error("Unknown publication command.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
