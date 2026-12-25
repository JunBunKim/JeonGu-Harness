// oxlint-disable effecttsgo/node-builtin-import -- node --test runs this before dependencies exist.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import {
  lockedId,
  packageName,
  sharedPackagePaths,
  sharedStoreRequest,
  withoutPeers,
  type JsonMap,
} from "../shared-store.ts";

export type Layout = { shared: boolean; peer: string };
type Package = {
  bin?: Record<string, string>;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  platform?: [os: string, cpu: string];
  folder?: string;
};

const SCRIPTS = NodePath.dirname(import.meta.dirname);
const PATCH = "diff --git a/index.js b/index.js\n";
const PATCHED = `patched@3.0.0(patch_hash=${NodeCrypto.hash("sha256", PATCH)})`;
const HOOK = "module.exports = {};\n";
const PROJECTS = [".", "apps/mobile", "apps/nitro", "apps/nitro/Modules/Voice", "packages/leaf"];
const DARWIN = "@cursor/sdk-darwin-arm64@1.5.5";
const WORKSPACE = `packages:
  - apps/*
  - apps/nitro/Modules/*
  - packages/*

allowBuilds:
  builder: true
  patched: false

publicHoistPattern:
  - "@cursor/sdk-*"

permissions:
  builder:
    skills: false

patchedDependencies:
  patched@3.0.0: patches/patched.patch
`;
// Prints what a task receives, so tests can see which settings reach it.
const VP = `const names = Object.keys(process.env).filter((name) => /^pnpm_config_/i.test(name));
const settings = Object.fromEntries(names.map((name) => [name, process.env[name]]));
process.stdout.write(JSON.stringify({ args: process.argv.slice(2), settings }));
`;

// Fixture jobs must not queue behind this PC's real jobs, block them, or depend on its free memory.
const ISOLATE: [live: string, isolated: (base: string) => string][] = [
  [`"Global\\\\JeonGu-work-"`, (base) => JSON.stringify(`Local\\${NodePath.basename(base)}-`)],
  ["physical: 12 * 1024, commit: 16 * 1024", () => "physical: 0, commit: 0"],
];
// Holds a job of the requested kind until the test ends it.
const HOLD = `import { enterWorkload } from "./lib/windows-workload.ts";
await enterWorkload(process.argv[2]);
process.stdout.write("admitted");
process.stdin.resume();
`;

/** A cycle, a patch, a build script, a peer, an alias, platform packages and a local folder. */
export const lockedPackages = (peer: string): Record<string, Package> => ({
  [`vite-plus@1.9.0(peer@${peer})`]: {
    bin: { vp: "bin/vp" },
    dependencies: { builder: "2.0.0", peer, renamed: PATCHED, "ring-a": "1.0.0" },
  },
  [`peer@${peer}`]: {},
  "builder@2.0.0": {},
  "ring-a@1.0.0": { dependencies: { "ring-b": "1.0.0" } },
  "ring-b@1.0.0": { dependencies: { "ring-a": "1.0.0" } },
  [PATCHED]: {},
  "@effect/tsgo@0.76.2": { bin: { "effect-tsgo": "dist/effect-tsgo.cjs" } },
  "@cursor/sdk@1.5.5": {
    optionalDependencies: { "@cursor/sdk-darwin-arm64": "1.5.5", "@cursor/sdk-win32-x64": "1.5.5" },
  },
  "@cursor/sdk-win32-x64@1.5.5": { platform: ["win32", "x64"] },
  [DARWIN]: { platform: ["darwin", "arm64"] },
  "mobile-native@file:apps/mobile/modules/native": { folder: "apps/mobile/modules/native" },
});

const importers = (peer: string): Record<string, Record<string, string>> => ({
  ".": {
    "@cursor/sdk": "1.5.5",
    "@effect/tsgo": "0.76.2",
    leaf: "link:packages/leaf",
    peer,
    "vite-plus": `1.9.0(peer@${peer})`,
  },
  "apps/mobile": { "mobile-native": "file:apps/mobile/modules/native" },
  "apps/nitro": { voice: "link:Modules/Voice" },
  "apps/nitro/Modules/Voice": {},
  "packages/leaf": {},
});

export const metadataOf = (packages: Record<string, Package>) => (id: string) => {
  const { bin, folder, platform } = packages[id] ?? {};
  const integrity = `sha512-${NodeCrypto.hash("sha512", withoutPeers(id), "base64")}`;
  const metadata: JsonMap = {
    resolution: folder ? `{directory: ${folder}, type: directory}` : `{integrity: ${integrity}}`,
  };
  if (platform) Object.assign(metadata, { cpu: `[${platform[1]}]`, os: `[${platform[0]}]` });
  if (bin) metadata.hasBin = true;
  return metadata;
};

export const childrenOf = (packages: Record<string, Package>) => (id: string) => {
  const { dependencies, optionalDependencies } = packages[id] ?? {};
  const versions = Object.entries({ ...dependencies, ...optionalDependencies });
  return new Map(versions.map(([alias, version]) => [alias, lockedId(alias, version)]));
};

function yaml(value: object, indent = ""): string {
  return Object.entries(value)
    .map(([key, child]) => {
      const name = key.startsWith("@") ? `'${key}'` : key;
      if (typeof child !== "object") return `${indent}${name}: ${String(child)}\n`;
      const body = yaml(child as object, `${indent}  `);
      return body ? `${indent}${name}:\n${body}` : `${indent}${name}: {}\n`;
    })
    .join("");
}

export function lockfile(peer: string): string {
  const packages = lockedPackages(peer);
  const metadata = metadataOf(packages);
  const checksum = NodeCrypto.hash("sha256", HOOK, "base64");
  const locked = Object.entries(importers(peer)).map(([project, dependencies]) => {
    const entries = Object.entries(dependencies).map(([alias, version]) => [
      alias,
      { specifier: version.startsWith("link:") ? "workspace:*" : withoutPeers(version), version },
    ]);
    return [project, entries.length ? { dependencies: Object.fromEntries(entries) } : {}];
  });
  const snapshots = Object.entries(packages).map(([id, { dependencies, ...item }]) => {
    const { optionalDependencies, platform } = item;
    const optional = platform ? { optional: true } : {};
    const groups = { ...(dependencies && { dependencies }), ...optional };
    return [id, { ...groups, ...(optionalDependencies && { optionalDependencies }) }];
  });
  return yaml({
    lockfileVersion: "'9.0'",
    pnpmfileChecksum: `sha256-${checksum}`,
    patchedDependencies: { "patched@3.0.0": NodeCrypto.hash("sha256", PATCH) },
    importers: Object.fromEntries(locked),
    packages: Object.fromEntries(
      Object.keys(packages).map((id) => [withoutPeers(id), metadata(id)]),
    ),
    snapshots: Object.fromEntries(snapshots),
  });
}

function write(path: string, content: string | object): void {
  NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
  NodeFS.writeFileSync(path, typeof content === "string" ? content : JSON.stringify(content));
}

export function link(path: string, target: string): void {
  NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
  if (NodeFS.lstatSync(path, { throwIfNoEntry: false })) NodeFS.unlinkSync(path);
  NodeFS.symlinkSync(target, path, "junction");
}

function manifest(project: string, peer: string): JsonMap {
  if (project !== ".") return { name: NodePath.basename(project).toLowerCase(), version: "1.0.0" };
  const engines = { node: process.versions.node };
  return { name: "stand-in", packageManager: "pnpm@12.26.0", engines, dependencies: { peer } };
}

const localAppData = (checkout: string) => NodePath.join(NodePath.dirname(checkout), "local");
export const storeOf = (checkout: string) =>
  NodePath.join(localAppData(checkout), "JeonGu", "pnpm-store", "v11");

/** Where `install` puts a locked package's own directory. */
export function placesOf(checkout: string, { shared, peer }: Layout): Map<string, string> {
  const packages = lockedPackages(peer);
  const ids = Object.keys(packages);
  const own = (id: string) => {
    const name = id.replace(/[/:]/gu, "+").replace("(", "_").replace(")", "");
    const digest = NodeCrypto.hash("sha256", name).slice(0, 32);
    return name.length <= 60 ? name : `${name.slice(0, 27)}_${digest}`;
  };
  const paths = shared
    ? sharedPackagePaths(checkout, ids, metadataOf(packages), childrenOf(packages), {
        builder: true,
        patched: false,
      })
    : new Map(ids.map((id) => [id, own(id)]));
  const base = shared
    ? NodePath.join(storeOf(checkout), "links")
    : NodePath.join(checkout, "node_modules/.pnpm");
  return new Map(
    Array.from(paths, ([id, path]) => [
      id,
      NodePath.join(base, path, "node_modules", packageName(id)),
    ]),
  );
}

/** Writes the packages, links and metadata a frozen pnpm install leaves behind. */
export function install(checkout: string, layout: Layout): void {
  const packages = lockedPackages(layout.peer);
  const places = placesOf(checkout, layout);
  const place = (id: string) => places.get(id) ?? "";
  const store = layout.shared
    ? storeOf(checkout)
    : NodePath.join(localAppData(checkout), "pnpm/store/v11");
  const modules = NodePath.join(checkout, "node_modules");
  NodeFS.mkdirSync(NodePath.join(store, "files"), { recursive: true });
  write(NodePath.join(store, "index.db"), "");
  for (const [id, { bin = {}, folder }] of Object.entries(packages)) {
    if (id === DARWIN) continue;
    const name = packageName(id);
    const target = place(id);
    if (folder) NodeFS.cpSync(NodePath.join(checkout, folder), target, { recursive: true });
    else {
      const version = withoutPeers(id).slice(name.length + 1);
      write(NodePath.join(target, "package.json"), { name, version, bin });
      for (const file of Object.values(bin)) write(NodePath.join(target, file), VP);
    }
    const slot = NodePath.join(target, name.startsWith("@") ? "../.." : "..");
    for (const [alias, child] of childrenOf(packages)(id))
      if (child !== DARWIN) link(NodePath.join(slot, alias), place(child));
  }
  for (const [project, dependencies] of Object.entries(importers(layout.peer))) {
    const directory = NodePath.join(checkout, project, "node_modules");
    for (const [alias, version] of Object.entries(dependencies)) {
      const id = lockedId(alias, version);
      const linked = version.startsWith("link:");
      const target = linked ? NodePath.join(checkout, project, version.slice(5)) : place(id);
      link(NodePath.join(directory, alias), target);
      for (const [command, file] of Object.entries(packages[id]?.bin ?? {})) {
        const shim = NodePath.join(directory, ".bin", command);
        const program = NodePath.join(directory, alias, file);
        write(shim, `# cmd-shim-target=${program.replaceAll("\\", "/")}\n`);
        const relative = NodePath.relative(NodePath.dirname(shim), program);
        write(`${shim}.cmd`, `node "%~dp0\\${relative}" %*\n`);
      }
    }
  }
  const native = "@cursor/sdk-win32-x64";
  link(NodePath.join(modules, native), place(`${native}@1.5.5`));
  link(NodePath.join(modules, ".pnpm/node_modules/ring-a"), place("ring-a@1.0.0"));
  link(NodePath.join(modules, ".pnpm/node_modules/leaf"), NodePath.join(checkout, "packages/leaf"));
  const lock = lockfile(layout.peer);
  const common = {
    allowBuilds: { builder: true, patched: false },
    hoistPattern: ["*"],
    nodeLinker: "isolated",
    publicHoistPattern: ["@cursor/sdk-*"],
    storeDir: store,
    virtualStoreDirMaxLength: 60,
  };
  write(NodePath.join(modules, ".pnpm/lock.yaml"), lock);
  write(NodePath.join(modules, ".modules.yaml"), {
    ...common,
    hoistedDependencies: {
      [`${native}@1.5.5`]: { [native]: "public" },
      "packages/leaf": { leaf: "private" },
      "ring-a@1.0.0": { "ring-a": "private" },
    },
    included: { dependencies: true, devDependencies: true, optionalDependencies: true },
    layoutVersion: 5,
    packageManager: "pnpm@12.26.0",
    pendingBuilds: [],
    skipped: [DARWIN],
    virtualStoreDir: NodePath.join(...(layout.shared ? [store, "links"] : [modules, ".pnpm"])),
  });
  const digest = NodeCrypto.hash("sha256", lock).slice(0, 32);
  const fields = PROJECTS.map((project) => [project, { fields: manifest(project, layout.peer) }]);
  write(NodePath.join(modules, ".pnpm-workspace-state-v1.json"), {
    projects: Object.fromEntries(PROJECTS.map((project) => [NodePath.join(checkout, project), {}])),
    pnpmfiles: [".pnpmfile.cjs"].map((file) => NodePath.join(checkout, file)),
    filteredInstall: false,
    settings: {
      ...common,
      ...(layout.shared && { enableGlobalVirtualStore: true, globalVirtualStoreLayoutVersion: 4 }),
      allowSkills: { builder: false },
      catalogs: {},
      dangerouslyAllowAllBuilds: false,
      patchedDependencies: { "patched@3.0.0": "patches/patched.patch" },
      supportedArchitectures: {
        os: ["current", "linux"],
        cpu: ["current", "x64"],
        libc: ["current", "glibc"],
      },
      workspacePackagePatterns: ["apps/*", "apps/nitro/Modules/*", "packages/*"],
    },
    validation: {
      lockfile: digest,
      localDependencies: {
        [digest]: { directories: [NodePath.join(checkout, "apps/mobile/modules/native")] },
      },
      manifestFiles: Object.fromEntries(fields),
      recordedAtNs: Number.MAX_VALUE,
    },
  });
}

/** Stands in for `vp i`: records what the runner passed, then installs what the test asked for. */
export function runInstaller(): void {
  const { INSTALL_LOG = "", INSTALL_LAYOUT = "", INSTALL_GATE } = process.env;
  const settings = Object.entries(process.env).filter(([name]) => /^pnpm_config_/iu.test(name));
  const { JEONGU_INSTALL_OWNER, VP_GIT_HOOKS } = process.env;
  const owner = NodeFS.readFileSync(".t3/setup-running", "utf8").trim();
  write(INSTALL_LOG, {
    args: process.argv.slice(1).map((arg, index) => (index ? arg : NodePath.basename(arg))),
    settings: Object.fromEntries(settings),
    owned: JEONGU_INSTALL_OWNER === owner && owner === String(process.ppid),
    VP_GIT_HOOKS,
  });
  const layout = JSON.parse(INSTALL_LAYOUT) as Layout;
  install(process.cwd(), layout);
  if (!INSTALL_GATE) return;
  // pnpm keeps a temporary folder like this in a shared package while it works.
  const vite = placesOf(process.cwd(), layout).get(`vite-plus@1.9.0(peer@${layout.peer})`) ?? "";
  const temporary = NodePath.join(vite, "node_modules/.pnpm-8f44a58b");
  NodeFS.mkdirSync(temporary, { recursive: true });
  process.stdout.write("installing");
  const idle = new Int32Array(new SharedArrayBuffer(4));
  while (NodeFS.existsSync(INSTALL_GATE)) Atomics.wait(idle, 0, 0, 20);
  NodeFS.rmdirSync(temporary);
}

/** Creates a folder with a private LOCALAPPDATA and a repository that can hold linked checkouts. */
export function createHome() {
  const base = NodeFS.realpathSync.native(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "jeongu-shared-")),
  );
  const seed = NodePath.join(base, "seed");
  const git = (...args: string[]) =>
    NodeChildProcess.execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t.t", ...args], {
      cwd: seed,
      env: { ...process.env, GIT_CONFIG_GLOBAL: "NUL", GIT_CONFIG_NOSYSTEM: "1" },
      stdio: "pipe",
    });
  NodeFS.mkdirSync(NodePath.join(base, "local/JeonGu/pnpm-store"), { recursive: true });
  NodeFS.mkdirSync(seed);
  git("init", "--quiet");
  git("config", "core.hooksPath", ".vite-hooks/_");
  git("commit", "--quiet", "--allow-empty", "--no-verify", "-m", "seed");
  return {
    base,
    local: NodePath.join(base, "local"),
    checkout(name: string, { shared, peer }: Layout): string {
      const checkout = NodePath.join(base, name);
      git("worktree", "add", "--quiet", "--no-checkout", "-b", name, checkout);
      const at = (path: string) => NodePath.join(checkout, path);
      for (const project of PROJECTS) write(at(`${project}/package.json`), manifest(project, peer));
      write(at("apps/mobile/modules/native/package.json"), { name: "mobile-native" });
      write(at("apps/mobile/modules/native/index.js"), `"${name}";\n`);
      write(at("patches/patched.patch"), PATCH);
      write(at(".pnpmfile.cjs"), HOOK);
      write(at("pnpm-workspace.yaml"), WORKSPACE);
      write(at("pnpm-lock.yaml"), lockfile(peer));
      for (const hook of ["pre-commit", "_/pre-commit", "_/h"])
        write(at(`.vite-hooks/${hook}`), "");
      write(at("scripts/package.json"), { type: "module" });
      for (const file of NodeFS.globSync(
        "*{store,readiness,checks,dependencies,setup-worktree}.ts",
        {
          cwd: SCRIPTS,
        },
      ))
        NodeFS.copyFileSync(NodePath.join(SCRIPTS, file), at(`scripts/${file}`));
      const lib = (file: string) =>
        NodeFS.readFileSync(NodePath.join(SCRIPTS, "lib", file), "utf8");
      let workload = lib("windows-workload.ts");
      for (const [live, isolated] of ISOLATE) {
        if (workload.split(live).length !== 2) throw new Error(`Cannot isolate ${live}`);
        workload = workload.replace(live, () => isolated(base));
      }
      write(at("scripts/lib/windows-workload.ts"), workload);
      write(at("scripts/lib/workload-memory.ts"), lib("workload-memory.ts"));
      write(at("scripts/hold.ts"), HOLD);
      // The stand-in vp.exe is Node, so `vp.exe i` runs this file.
      const fixture = NodeURL.pathToFileURL(import.meta.filename).href;
      write(at("i"), `import(${JSON.stringify(fixture)}).then((it) => it.runInstaller());\n`);
      if (shared) write(sharedStoreRequest(checkout), "");
      return checkout;
    },
    [Symbol.dispose]() {
      // Removes links before anything else, so cleanup never reaches through one.
      const unlink = (directory: string) => {
        for (const entry of NodeFS.readdirSync(directory, { withFileTypes: true })) {
          const path = NodePath.join(directory, entry.name);
          if (entry.isSymbolicLink()) NodeFS.unlinkSync(path);
          else if (entry.isDirectory()) unlink(path);
        }
      };
      unlink(base);
      NodeFS.rmSync(base, { recursive: true, force: true, maxRetries: 5 });
    },
  };
}
