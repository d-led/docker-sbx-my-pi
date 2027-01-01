import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const VOICE_STACK = path.join(REPO_ROOT, "scripts", "voice-stack.sh");

const SANDBOX = "My Sandbox";
const SLUG = "my-sandbox";
const SPEECH_CONTAINER = `my-pi-speech-${SLUG}`;
const VOICE_CONTAINER = `my-pi-voice-${SLUG}`;
const VOICE_NETWORK = "my-pi-voice";
const SPEECH_IMAGE = "ghcr.io/zubtsov/local-speech-server:latest";
const VOICE_IMAGE = "ghcr.io/zubtsov/pi-web-voice:latest";

// Stand-in for docker, sbx and curl. Every call lands in FAKE_LOG as a JSON
// line; container probes are answered from FAKE_CONTAINERS and image ids from
// canned values, so the tests describe what the launcher asks docker to do.
const FAKE_PROGRAM = `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

const program = path.basename(process.argv[1]);
const args = process.argv.slice(2);
const envFile = args.indexOf("--env-file");
const record = { program, args };
if (envFile >= 0 && args[envFile + 1] && fs.existsSync(args[envFile + 1])) {
  record.envFile = fs.readFileSync(args[envFile + 1], "utf8");
}
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(record) + "\\n");

const answer = (text) => { process.stdout.write(text + "\\n"); process.exit(0); };
const container = JSON.parse(process.env.FAKE_CONTAINERS || "{}")[args[args.length - 1]] || {};
const probe = {
  "State.Running": String(container.running === true),
  "NetworkSettings.Ports": container.hostPort,
  "Config.Cmd": JSON.stringify(container.cmd || []),
  "Networks": JSON.stringify(container.networks || {}),
};
const kitLabel = {
  "org.opencontainers.image.source": "https://github.com/zubtsov/docker-sbx-pi-web",
  "org.opencontainers.image.revision": "b".repeat(40),
  "org.opencontainers.image.created": "2026-12-30T09:00:00Z",
  "org.opencontainers.image.version": "0.5.0",
};

if (program === "curl") process.exit(0);
if (program === "sbx") answer(args.includes("--version") ? "1.12.0" : "0.27.0");
if (args[0] === "inspect") {
  const key = Object.keys(probe).find((name) => args[2].includes(name));
  if (key && probe[key]) answer(probe[key]);
  process.exit(1);
}
if (args[0] === "image") {
  const label = Object.keys(kitLabel).find((name) => args[3].includes(name));
  if (args[3].includes("RepoDigests")) answer(JSON.stringify(["ghcr.io/zubtsov/my-pi@sha256:" + "a".repeat(64)]));
  if (args[3].includes(".Created")) answer("2027-01-01T10:00:00Z");
  if (label) answer(kitLabel[label]);
  answer("<no value>");
}
if (["network", "volume"].includes(args[0]) && args[1] === "inspect") process.exit(1);
if (["info", "run", "rm", "network", "volume"].includes(args[0])) answer("ok");
process.exit(0);
`;

// The gateway command a healthy container started by run.ps1 carries.
function gatewayCmd({ piWebUrl = "http://host.docker.internal:30141" } = {}) {
  return [
    "--pi-web-url", piWebUrl,
    "--sandbox-label", SANDBOX,
    "--speech-server-url", `http://${SPEECH_CONTAINER}:7900`,
    "--stt-model", "tinyasr",
    "--tts-engine", "piper",
  ];
}

// FAKE_CONTAINERS for containers that are already up and healthy.
function runningContainers({ gateway = { hostPort: "7860", cmd: gatewayCmd() } } = {}) {
  const healthy = { running: true, networks: { [VOICE_NETWORK]: {} } };
  return JSON.stringify({
    [SPEECH_CONTAINER]: { ...healthy, hostPort: "7900" },
    [VOICE_CONTAINER]: { ...healthy, ...gateway },
  });
}

function workspace(t, env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "voice-stack-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, "bin");
  const repo = path.join(dir, "repo");
  fs.mkdirSync(bin);
  fs.mkdirSync(repo);
  fs.writeFileSync(path.join(repo, "set.yaml"), 'version: "0.8.1"\n');
  commitFixture(repo);
  for (const program of ["docker", "sbx", "curl"]) {
    fs.writeFileSync(path.join(bin, program), FAKE_PROGRAM, { mode: 0o755 });
  }
  const log = path.join(dir, "calls.jsonl");
  fs.writeFileSync(log, "");
  const runEnv = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    FAKE_LOG: log,
    FAKE_CONTAINERS: "{}",
    REPO_ROOT: repo,
    SANDBOX,
    KIT: "ghcr.io/zubtsov/my-pi:latest",
    UI_PORT: "7860",
    PI_WEB_HOST_PORT: "30141",
    VOICE_PLATFORM: "",
    ...env,
  };
  const run = (body) => {
    const scriptFile = path.join(dir, "run.sh");
    fs.writeFileSync(scriptFile, `set -euo pipefail\n. "${VOICE_STACK}"\n${body}\n`);
    const result = spawnSync("bash", [scriptFile], { env: runEnv, encoding: "utf8" });
    const calls = fs
      .readFileSync(log, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    return { ...result, calls };
  };
  return run;
}

function commitFixture(repo) {
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: "test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  for (const args of [["init", "-q", "-b", "main"], ["add", "set.yaml"], ["commit", "-qm", "fixture"]]) {
    spawnSync("git", ["-C", repo, ...args], { env: gitEnv });
  }
}

function dockerRuns(calls) {
  return calls.filter((call) => call.program === "docker" && call.args[0] === "run");
}

// The launched speech container and gateway, asserting both were started.
function startedContainers(result) {
  assert.equal(result.status, 0, result.stderr);
  const [speech, gateway] = dockerRuns(result.calls);
  assert.ok(speech && gateway, "starts the speech container and the Voice gateway");
  return { speech, gateway };
}

function flags(args, names) {
  const picked = {};
  for (const name of names) {
    if (args.includes(name)) {
      picked[name] = args[args.indexOf(name) + 1];
    }
  }
  return picked;
}

function commandFromImage(args, image) {
  return args.slice(args.indexOf(image));
}

test("starts the speech container and the Voice gateway the way run.ps1 does", (t) => {
  const { speech, gateway } = startedContainers(workspace(t)("start_voice_stack"));

  assert.deepEqual(flags(speech.args, ["--name", "--network", "-p", "-v"]), {
    "--name": SPEECH_CONTAINER,
    "--network": VOICE_NETWORK,
    "-p": "127.0.0.1:7900:7900",
    "-v": "my-pi-speech-data:/data",
  });
  assert.ok(speech.args.includes("--cap-drop=ALL"), "speech container drops all capabilities");
  assert.equal(speech.args.includes("--gpus"), false, "tinyasr needs no GPU");
  assert.deepEqual(commandFromImage(speech.args, SPEECH_IMAGE), [
    SPEECH_IMAGE,
    "--stt-model", "tinyasr",
    "--tts-engine", "piper",
  ]);

  assert.deepEqual(flags(gateway.args, ["--name", "--network", "-p", "-v"]), {
    "--name": VOICE_CONTAINER,
    "--network": VOICE_NETWORK,
    "-p": "127.0.0.1:7860:7860",
    "-v": "my-pi-voice-data:/data",
  });
  assert.ok(gateway.args.includes("--add-host=host.docker.internal:host-gateway"), "the gateway resolves the host");
  assert.deepEqual(commandFromImage(gateway.args, VOICE_IMAGE), [VOICE_IMAGE, ...gatewayCmd()]);
});

test("creates the voice network and the two volumes first", (t) => {
  const result = workspace(t)("start_voice_stack");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(
    result.calls.filter((call) => call.args[1] === "create").map((call) => call.args.join(" ")),
    ["network create my-pi-voice", "volume create my-pi-speech-data", "volume create my-pi-voice-data"]
  );
});

test("hands the gateway the host component versions as an env file", (t) => {
  const { gateway } = startedContainers(workspace(t)("start_voice_stack"));

  assert.match(gateway.envFile, /^PI_WEB_VOICE_COMPONENTS_JSON=\{.*\}\n$/s);
  const components = JSON.parse(gateway.envFile.slice("PI_WEB_VOICE_COMPONENTS_JSON=".length));
  assert.equal(components["my-pi"].version, "0.8.1");
  assert.equal(components["pi-web"].version, "0.27.0");
  assert.equal(components["pi-agent"].version, "1.12.0");
});

test("attaches to healthy containers instead of starting new ones", (t) => {
  const result = workspace(t, { FAKE_CONTAINERS: runningContainers() })("start_voice_stack");

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(dockerRuns(result.calls), [], "no container is started again");
  assert.match(result.stderr, /Attaching to running local-speech-server container/);
  assert.match(result.stderr, /Attaching to running pi-web-voice container/);
});

test("restarts the gateway when it points at a different pi-web origin", (t) => {
  const stale = { hostPort: "7860", cmd: gatewayCmd({ piWebUrl: "http://host.docker.internal:39999" }) };
  const result = workspace(t, { FAKE_CONTAINERS: runningContainers({ gateway: stale }) })("start_voice_stack");

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(
    dockerRuns(result.calls).map((call) => flags(call.args, ["--name"])["--name"]),
    [VOICE_CONTAINER]
  );
  assert.ok(result.calls.some((call) => call.args[0] === "rm" && call.args.includes(VOICE_CONTAINER)), "the stale gateway is removed first");
});

test("sends every version the gateway's Versions dialog shows", (t) => {
  const result = workspace(t)('printf "%s" "$(host_components_json My\\ Sandbox ghcr.io/zubtsov/my-pi:latest)"');
  assert.equal(result.status, 0, result.stderr);

  const components = JSON.parse(result.stdout);
  assert.deepEqual(components["my-pi"], {
    label: "My-Pi Sandbox Kit",
    status: "ok",
    repo_url: "https://github.com/zubtsov/docker-sbx-my-pi",
    pipeline_url: "https://github.com/zubtsov/docker-sbx-my-pi/actions/workflows/publish.yml",
    docker_image: "ghcr.io/zubtsov/my-pi:latest",
    version: "0.8.1",
    docker_digest: "sha256:" + "a".repeat(64),
    built_at: "2027-01-01T10:00:00Z",
  });
  assert.equal(components["sbx-pi-web"].docker_tag, "0.5.0");
  assert.equal(components["sbx-pi-web"].git_commit, "b".repeat(40));
  assert.equal(components["pi-web"].version, "0.27.0");
  assert.equal(components["pi-agent"].version, "1.12.0");
  assert.equal(components["docker-sbx-my-pi"].build_source, "source");
  assert.match(components["docker-sbx-my-pi"].git_commit, /^[0-9a-f]{40}$/);
  assert.equal(components["docker-sbx-my-pi"].git_ref, "main");
});

test("container names come from the sandbox name, run.ps1 style", (t) => {
  const result = workspace(t)(`printf "%s|%s" "$(sandbox_slug 'My Sandbox.1')" "$(sandbox_slug 'my-pi')"`);
  assert.equal(result.stdout, "my-sandbox.1|my-pi");
});

test("a non-tinyasr STT model switches to the faster-whisper image", (t) => {
  const result = workspace(t, { STT_MODEL: "large-v3" })("speech_image_for_stt_model");
  assert.equal(result.stdout, "ghcr.io/zubtsov/local-speech-server:whisper-cuda");
});

test("passes --platform when VOICE_PLATFORM is explicitly set", (t) => {
  const { speech, gateway } = startedContainers(workspace(t, { VOICE_PLATFORM: "linux/amd64" })("start_voice_stack"));

  assert.ok(speech.args.includes("--platform=linux/amd64"));
  assert.ok(gateway.args.includes("--platform=linux/amd64"));
});

test("omits --platform by default so Docker uses the native multi-arch image", (t) => {
  const { speech, gateway } = startedContainers(workspace(t, { VOICE_PLATFORM: undefined })("start_voice_stack"));

  assert.equal(speech.args.some((a) => a.startsWith("--platform=")), false);
  assert.equal(gateway.args.some((a) => a.startsWith("--platform=")), false);
});
