// Checks a prepared T3 Code (Nightly) candidate for Antigravity's Windows job limits, bound to the
// preparation id `t3-update -PrepareOnly` printed. Installs, deletes and edits nothing; keeps profiles.
//   node scripts/windows-job-packaged-probe.mjs --preparation <future-updates/preparations/<ID>.json>
//        --out <new evidence dir> [--build-commit <sha>]
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

const PROBE = "windows-job-packaged-probe.mjs";
const SCHEMA = "t3-windows-job-probe/result@1";
const RESULT_FILE = "windows-job-result.json";
const PASS_LINE = "packaged Windows job checks passed";
const OFF_LINE =
  "Windows job memory limits are off for Antigravity, Claude, and Codex (T3CODE_WINDOWS_JOB_LIMITS)";
const ON_LINE =
  "Windows job memory limits are on: Antigravity (8192 MiB per process, 16384 MiB per job), Claude (8192 MiB per process, 16384 MiB per job), Codex (8192 MiB per process, 20480 MiB per job)";
const MiB = 1024n * 1024n;
const STARTUP_TIMEOUT_MS = 180_000;
const SELF = NodeURL.fileURLToPath(import.meta.url);

const sha256 = (bytes) => NodeCrypto.createHash("sha256").update(bytes).digest("hex").toUpperCase();
const readJson = (bytes) => JSON.parse(bytes.toString("utf8").replace(/^\uFEFF/, ""));

/**
 * Everything the result is bound to, re-read from disk each time: the preparation hashes to its id,
 * accepted.json to the hash it names, and the candidate's server.asar is the one every probe passed on.
 */
function binding(preparationPath, buildCommit) {
  const bytes = NodeFS.readFileSync(preparationPath);
  const preparationId = sha256(bytes);
  NodeAssert.equal(
    NodePath.basename(preparationPath, ".json").toUpperCase(),
    preparationId,
    "the preparation file does not hash to its own id; prepare again",
  );
  const preparation = readJson(bytes);
  NodeAssert.equal(
    preparation.schema,
    "t3-future-update/preparation@2",
    "unknown preparation schema",
  );
  const {
    version: targetVersion,
    acceptedPath,
    acceptedSha256,
    portCommit,
  } = preparation.target ?? {};
  for (const [name, value] of Object.entries({
    targetVersion,
    acceptedPath,
    acceptedSha256,
    portCommit,
  })) {
    NodeAssert.ok(
      typeof value === "string" && value.length > 0,
      `the preparation names no ${name}`,
    );
  }
  const acceptedBytes = NodeFS.readFileSync(acceptedPath);
  NodeAssert.equal(
    sha256(acceptedBytes),
    acceptedSha256.toUpperCase(),
    "accepted.json changed after preparation",
  );
  const accepted = readJson(acceptedBytes);
  NodeAssert.equal(accepted.status, "accepted", "accepted.json is not an acceptance");
  NodeAssert.equal(accepted.version, targetVersion, "accepted.json names another version");
  NodeAssert.equal(accepted.port?.commit, portCommit, "accepted.json names another port commit");
  const candidateExe = accepted.candidateExe;
  NodeAssert.ok(
    typeof candidateExe === "string" && NodeFS.existsSync(candidateExe),
    "the accepted candidate is missing",
  );
  const serverAsar = NodePath.join(NodePath.dirname(candidateExe), "resources", "server.asar");
  const serverAsarSha256 = sha256(NodeFS.readFileSync(serverAsar));
  const tested = ["staged", "dispatch", "team", "proposalGate", "persistent"]
    .map((block) => [block, accepted[block]?.serverAsarSha256])
    .filter(([, value]) => typeof value === "string");
  NodeAssert.ok(tested.length > 0, "accepted.json records no tested server.asar");
  for (const [block, value] of tested) {
    NodeAssert.equal(
      value.toUpperCase(),
      serverAsarSha256,
      `the candidate's server.asar is not the one ${block} passed on`,
    );
  }
  if (buildCommit !== undefined) {
    const repo = accepted.port?.repo;
    NodeAssert.ok(typeof repo === "string", "accepted.json names no port repository");
    const ancestor = NodeChildProcess.spawnSync("git", [
      "-C",
      repo,
      "merge-base",
      "--is-ancestor",
      buildCommit,
      portCommit,
    ]);
    NodeAssert.equal(
      ancestor.status,
      0,
      `the port commit does not contain build commit ${buildCommit}`,
    );
  }
  return {
    preparationId,
    targetVersion,
    portCommit,
    acceptedSha256: acceptedSha256.toUpperCase(),
    serverAsarSha256,
    candidateExe,
    serverAsar,
    ...(buildCommit === undefined ? {} : { buildCommit }),
  };
}

// The packer keeps these names but does not export them. Append exports in memory, in a disposable
// process. If the packing format changes, refuse until this probe is reviewed.
async function loadPackaged(serverAsar) {
  const dist = NodePath.join(serverAsar, "apps", "server", "dist");
  const chunks = NodeFS.readdirSync(dist)
    .filter((name) => name.endsWith(".mjs"))
    .map((name) => ({
      url: NodeURL.pathToFileURL(NodePath.join(dist, name)).href,
      code: NodeFS.readFileSync(NodePath.join(dist, name), "utf8"),
    }));
  const unique = (what, test) => {
    const found = chunks.filter(({ code }) => test(code));
    NodeAssert.equal(found.length, 1, `cannot identify a unique packaged ${what}`);
    return found[0];
  };
  const jobs = unique(
    "Windows job manager",
    (code) =>
      code.includes("Windows refused the job memory limits") &&
      /function makeWindowsJobManager\(/.test(code) &&
      /function windowsJobNative\(/.test(code),
  );
  const policy = unique(
    "Windows job policy",
    (code) =>
      code.includes("T3CODE_WINDOWS_JOB_LIMITS") &&
      /function windowsJobLimitsFor\(/.test(code) &&
      /function windowsJobLimitsEnabled\(/.test(code),
  );
  const antigravity = unique(
    "Antigravity ACP runtime",
    (code) =>
      code.includes("makeAntigravityAcpRuntime") &&
      /scopeName\s*:\s*(["'`])antigravity\1/.test(code),
  );
  const acpDefault = chunks.some(({ code }) =>
    /name\s*:\s*[\w$.]+\.scopeName\s*\?\?\s*(["'`])acp\1/.test(code),
  );
  const expose = new Map();
  const add = (url, names) => expose.set(url, [...(expose.get(url) ?? []), ...names]);
  add(jobs.url, ["makeWindowsJobManager", "windowsJobNative"]);
  add(policy.url, ["windowsJobLimitsFor", "windowsJobLimitsEnabled"]);
  const hook = NodeModule.registerHooks({
    load(request, context, next) {
      const names = expose.get(request);
      if (names === undefined) return next(request, context);
      const source = chunks.find(({ url }) => url === request).code;
      const extra = names.map((name) => `${name} as __windowsJobProbe_${name}`).join(", ");
      return { format: "module", source: `${source}\nexport { ${extra} };\n`, shortCircuit: true };
    },
  });
  try {
    const jobModule = await import(jobs.url);
    const policyModule = policy.url === jobs.url ? jobModule : await import(policy.url);
    const windowsJobLimitsFor = policyModule.__windowsJobProbe_windowsJobLimitsFor;
    return {
      makeWindowsJobManager: jobModule.__windowsJobProbe_makeWindowsJobManager,
      windowsJobNative: jobModule.__windowsJobProbe_windowsJobNative,
      // The packer renames constants, so the limits come from the packaged policy that applies them.
      limits: windowsJobLimitsFor({ name: "antigravity" }, true),
      windowsJobLimitsFor,
      windowsJobLimitsEnabled: policyModule.__windowsJobProbe_windowsJobLimitsEnabled,
      acpDefault,
      antigravityChunk: NodePath.basename(NodeURL.fileURLToPath(antigravity.url)),
    };
  } finally {
    hook.deregister();
  }
}

const waitUntil = async (what, timeoutMs, probe) => {
  for (let waited = 0; ; waited += 50) {
    const value = probe();
    if (value) return value;
    if (waited >= timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await NodeTimersPromises.setTimeout(50);
  }
};

/** Runs inside the candidate's Node: the packaged code itself, on real processes. */
async function child(serverAsar, scratch) {
  NodeAssert.equal(process.env.ELECTRON_RUN_AS_NODE, "1");
  const packaged = await loadPackaged(serverAsar);
  const checks = [];
  const pass = (name, detail = {}) => checks.push({ name, pass: true, ...detail });

  const { windowsJobLimitsFor: limitsFor, windowsJobLimitsEnabled: enabled } = packaged;
  NodeAssert.deepEqual(limitsFor({ name: "antigravity" }, true), {
    processMemoryMiB: 8192,
    jobMemoryMiB: 16384,
  });
  for (const input of [
    { name: "acp" },
    { name: "claude" },
    { name: "codex", shared: true },
    { name: "terminal", survivesRestart: true },
    { name: "antigravity", shared: true },
    { name: "antigravity", survivesRestart: true },
  ]) {
    NodeAssert.equal(
      limitsFor(input, true),
      undefined,
      `${JSON.stringify(input)} must stay uncapped`,
    );
  }
  NodeAssert.equal(limitsFor({ name: "antigravity" }, false), undefined);
  for (const value of ["off", " OFF ", "0"])
    NodeAssert.equal(enabled({ T3CODE_WINDOWS_JOB_LIMITS: value }), false);
  for (const value of [undefined, "on", "1"])
    NodeAssert.equal(enabled({ T3CODE_WINDOWS_JOB_LIMITS: value }), true);
  pass("policy");
  NodeAssert.ok(packaged.acpDefault, "the packaged ACP runtime has no default acp scope");
  pass("scope-name", { chunk: packaged.antigravityChunk });

  const native = packaged.windowsJobNative();
  const manager = packaged.makeWindowsJobManager({
    onWarning: (warning) => console.error(`warning: ${warning.message}`),
  });
  const python = NodeChildProcess.execFileSync(
    "py",
    ["-I", "-c", "import sys; print(sys.executable)"],
    { encoding: "utf8" },
  ).trim();
  const sleeper = NodeChildProcess.spawn(python, ["-I", "-c", "import time; time.sleep(120)"], {
    stdio: "ignore",
    windowsHide: true,
  });
  const session = manager.hold(sleeper.pid, { limits: packaged.limits });
  NodeAssert.ok(session?.capped, "the packaged manager did not cap the sleeper");
  const readback = native.queryLimits(session.inspect().mainJob);
  NodeAssert.equal(readback?.flags, 0x2300);
  NodeAssert.equal(readback?.processMemoryLimit, 8192n * MiB);
  NodeAssert.equal(readback?.jobMemoryLimit, 16384n * MiB);
  pass("limits", {
    flags: readback.flags,
    processMiB: Number(readback.processMemoryLimit / MiB),
    jobMiB: Number(readback.jobMemoryLimit / MiB),
  });

  // A bare `py` from a shell, as agy's tool runs it: the WindowsApps alias starts outside the job.
  const report = NodePath.join(scratch, "alias.pid");
  const shell = NodeChildProcess.spawn(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `py -I -c "import os, time; open(r'${report}', 'w').write(str(os.getpid())); time.sleep(120)"`,
    ],
    { stdio: "ignore", windowsHide: true },
  );
  const aliasSession = manager.hold(shell.pid, { limits: packaged.limits });
  NodeAssert.ok(aliasSession?.capped, "the packaged manager did not cap the shell");
  const interpreter = Number(
    await waitUntil(
      "the bare py interpreter",
      60_000,
      () => NodeFS.existsSync(report) && NodeFS.readFileSync(report, "utf8"),
    ),
  );
  const adopted = await waitUntil("adoption into an escape job", 10_000, () => {
    const entry = aliasSession.inspect().tracked.find((row) => row.pid === interpreter);
    if (entry?.job !== "escape") return undefined;
    const handle = native.openProcess(interpreter);
    try {
      return aliasSession.inspect().escapeJobs.some((job) => native.isProcessInJob(handle, job))
        ? entry
        : undefined;
    } finally {
      native.closeHandle(handle);
    }
  });
  const handles = [sleeper.pid, interpreter].map((pid) => native.openProcess(pid));
  session.end();
  aliasSession.end();
  await waitUntil("both sessions' processes to end", 5_000, () =>
    handles.every((handle) => native.hasExited(handle)),
  );
  for (const handle of handles) native.closeHandle(handle);
  NodeAssert.equal(manager.polling(), false, "the poll kept running after the last capped session");
  pass("alias-adoption", { job: adopted.job });
  console.log(JSON.stringify({ checks }));
  console.log(PASS_LINE);
}

/** Trace events (log lines) the packaged server wrote under one isolated home, in file order. */
function traceEvents(t3Home) {
  const logs = NodePath.join(t3Home, "userdata", "logs");
  if (!NodeFS.existsSync(logs)) return [];
  const names = [];
  for (const file of NodeFS.readdirSync(logs)
    .filter((name) => name.startsWith("server.trace.ndjson"))
    .sort()
    .reverse()) {
    for (const line of NodeFS.readFileSync(NodePath.join(logs, file), "utf8").split("\n")) {
      if (!line.includes("Windows job memory limits")) continue;
      try {
        for (const event of JSON.parse(line).events ?? []) names.push(event.name);
      } catch {}
    }
  }
  return names;
}

/**
 * One full desktop launch on the shared isolated profile, until its server reports `line` and
 * never `opposite`. Its logs are then moved aside, so the next launch starts a fresh trace.
 */
async function desktopRun(exe, profile, env, line, opposite, label) {
  const app = NodeChildProcess.spawn(exe, [], { env, stdio: "ignore" });
  try {
    await waitUntil(`"${line}" from the packaged desktop's server`, STARTUP_TIMEOUT_MS, () => {
      if (app.exitCode !== null)
        throw new Error(`the packaged desktop exited early (${app.exitCode})`);
      return traceEvents(profile.t3Home).includes(line);
    });
    NodeAssert.ok(
      !traceEvents(profile.t3Home).includes(opposite),
      `the ${label} launch also reported "${opposite}"`,
    );
  } finally {
    // The whole tree: the desktop, its server and anything the server started. Only while the
    // desktop still runs: after it exits, Windows may give its pid to another process.
    if (app.exitCode === null && app.signalCode === null) {
      NodeChildProcess.spawnSync("taskkill.exe", ["/PID", String(app.pid), "/T", "/F"], {
        stdio: "ignore",
      });
    }
    await waitUntil(
      "the desktop to exit",
      30_000,
      () => app.exitCode !== null || app.signalCode !== null,
    );
  }
  const logs = NodePath.join(profile.t3Home, "userdata", "logs");
  NodeFS.renameSync(logs, `${logs}-${label}`);
}

async function held(values) {
  const out = NodePath.resolve(values.out);
  NodeFS.mkdirSync(out, { recursive: true });
  const resultPath = NodePath.join(out, RESULT_FILE);
  NodeAssert.ok(!NodeFS.existsSync(resultPath), "use a new evidence directory");
  const before = binding(NodePath.resolve(values.preparation), values["build-commit"]);
  console.log(
    `bound to preparation ${before.preparationId}: ${before.targetVersion}, port ${before.portCommit}, server.asar ${before.serverAsarSha256}`,
  );

  // The packaged code in the candidate's Node. The real LOCALAPPDATA stays: the WindowsApps aliases live there.
  const scratch = NodeFS.mkdtempSync(NodePath.join(out, "child-"));
  const childEnv = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: "1",
    T3CODE_HOME: NodePath.join(scratch, "t3"),
    T3CODE_DISABLE_AUTO_UPDATE: "true",
  };
  delete childEnv.NODE_OPTIONS;
  delete childEnv.ELECTRON_NO_ASAR;
  delete childEnv.T3CODE_WINDOWS_JOB_LIMITS;
  const run = NodeChildProcess.spawnSync(
    before.candidateExe,
    [SELF, "--child", before.serverAsar, scratch],
    {
      env: childEnv,
      windowsHide: true,
      timeout: 240_000,
      encoding: "utf8",
      cwd: scratch,
    },
  );
  NodeFS.writeFileSync(
    NodePath.join(out, "child.log"),
    `exit ${run.status}\n${run.stdout}\n${run.stderr}`,
  );
  const lines = (run.stdout ?? "").split(/\r?\n/);
  if (run.error || run.status !== 0 || !lines.includes(PASS_LINE)) {
    throw new Error(
      `packaged checks failed: ${run.error?.message ?? (run.stderr || run.stdout).slice(-1800)}`,
    );
  }
  const checks = JSON.parse(lines.find((line) => line.startsWith('{"checks"'))).checks;

  // A full relaunch of the packaged desktop on one isolated profile: off, then on again.
  const profileRoot = NodeFS.mkdtempSync(NodePath.join(out, "desktop-"));
  const profile = {
    t3Home: NodePath.join(profileRoot, "t3"),
    appData: NodePath.join(profileRoot, "appdata"),
  };
  NodeFS.mkdirSync(NodePath.join(profile.t3Home, "userdata"), { recursive: true });
  NodeFS.mkdirSync(profile.appData, { recursive: true });
  // An isolated desktop must never register its temporary CLI directory on the user's PATH.
  NodeFS.writeFileSync(NodePath.join(profile.t3Home, "userdata", "cli-command-first-launch"), "");
  const desktopEnv = {
    ...process.env,
    APPDATA: profile.appData,
    T3CODE_HOME: profile.t3Home,
    T3CODE_TELEMETRY_ENABLED: "false",
    T3CODE_DISABLE_AUTO_UPDATE: "true",
    // Log lines are trace events only while no OTLP log exporter replaces the trace logger.
    T3CODE_OTEL_SDK_DISABLED: "true",
    T3CODE_LOG_LEVEL: "Info",
    T3CODE_TRACE_MIN_LEVEL: "Info",
  };
  for (const name of Object.keys(desktopEnv)) {
    if (/^(OTEL_|T3CODE_OTLP_)/.test(name) || name === "T3CODE_TRACE_FILE") delete desktopEnv[name];
  }
  delete desktopEnv.ELECTRON_RUN_AS_NODE;
  delete desktopEnv.T3CODE_WINDOWS_JOB_LIMITS;
  await desktopRun(
    before.candidateExe,
    profile,
    { ...desktopEnv, T3CODE_WINDOWS_JOB_LIMITS: "off" },
    OFF_LINE,
    ON_LINE,
    "off",
  );
  checks.push({ name: "desktop-off", pass: true });
  await desktopRun(before.candidateExe, profile, desktopEnv, ON_LINE, OFF_LINE, "on");
  checks.push({ name: "desktop-on", pass: true });

  const after = binding(NodePath.resolve(values.preparation), values["build-commit"]);
  NodeAssert.deepEqual(after, before, "the preparation or candidate changed while testing");
  const result = {
    schema: SCHEMA,
    probe: PROBE,
    probeSha256: sha256(NodeFS.readFileSync(SELF)),
    // The four fields the preparation binds, then what was checked.
    targetVersion: before.targetVersion,
    portCommit: before.portCommit,
    acceptedSha256: before.acceptedSha256,
    serverAsarSha256: before.serverAsarSha256,
    preparationId: before.preparationId,
    ...(before.buildCommit === undefined ? {} : { buildCommit: before.buildCommit }),
    candidateExe: before.candidateExe,
    profile: profileRoot,
    checks,
  };
  NodeFS.writeFileSync(resultPath, `${JSON.stringify(result, null, 2)}\n`, { flag: "wx" });
  console.log(
    `Passed packaged Windows job checks for preparation ${before.preparationId} (${checks.map((check) => check.name).join(", ")})`,
  );
}

/** A candidate desktop re-points t3code:// links at itself, so the run holds prepare-update.mjs's guard. */
async function guarded(values) {
  const futureUpdates = NodePath.dirname(NodePath.dirname(NodePath.resolve(values.preparation)));
  const engine = await import(
    NodeURL.pathToFileURL(NodePath.join(futureUpdates, "prepare-update.mjs")).href
  );
  const paths = engine.enginePaths();
  const exe = binding(NodePath.resolve(values.preparation), values["build-commit"]).candidateExe;
  const args = [
    "--preparation",
    values.preparation,
    "--out",
    values.out,
    "--link-guard-held",
    ...(values["build-commit"] === undefined ? [] : ["--build-commit", values["build-commit"]]),
  ];
  NodeFS.mkdirSync(NodePath.resolve(values.out), { recursive: true });
  const { result, outcomes } = engine.withLinkHandlerGuard(
    {
      candidateExe: exe,
      testRoots: [paths.root, engine.DEPLOY],
      journal: NodePath.join(paths.state, "windows-job-probe-link-handler-guard.json"),
      archiveDir: NodePath.join(NodePath.resolve(values.out), "link-handler-archive"),
    },
    () =>
      NodeChildProcess.spawnSync(process.execPath, [SELF, ...args], {
        stdio: "inherit",
        timeout: 20 * 60_000,
        windowsHide: true,
      }),
  );
  console.log(`link handlers after the probe: ${JSON.stringify(outcomes)}`);
  if (result.error || typeof result.status !== "number")
    throw new Error(`the guarded run did not finish: ${result.error?.message ?? result.signal}`);
  return result.status;
}

if (process.argv[2] === "--child") {
  await child(process.argv[3], process.argv[4]);
  process.exit(0);
} else {
  const { values } = NodeUtil.parseArgs({
    options: {
      preparation: { type: "string" },
      out: { type: "string" },
      "build-commit": { type: "string" },
      "link-guard-held": { type: "boolean" },
    },
  });
  if (!values.preparation || !values.out) {
    console.error(
      `usage: node ${PROBE} --preparation <preparations/<ID>.json> --out <new dir> [--build-commit <sha>]`,
    );
    process.exit(2);
  }
  try {
    process.exitCode = values["link-guard-held"] ? (await held(values), 0) : await guarded(values);
  } catch (error) {
    console.error(`WINDOWS JOB PROBE FAILED: ${error?.message ?? error}`);
    process.exitCode = 6;
  }
}
