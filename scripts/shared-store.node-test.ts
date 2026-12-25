// oxlint-disable effecttsgo/node-builtin-import -- run with node --test in a Windows worktree that has no packages.
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import * as NodeTimers from "node:timers";

import {
  childrenOf,
  createHome,
  install,
  link,
  lockedPackages,
  metadataOf,
  placesOf,
  storeOf,
} from "./fixtures/shared-checkout.ts";
import { inspectDependencies, recordDependencies } from "./readiness.ts";
import { lockedId, sharedPackagePaths, type JsonMap } from "./shared-store.ts";

// A test timeout alone cannot end this file: children a hung test left running keep it open.
// oxlint-disable-next-line effecttsgo/global-timers -- node:test runs before Effect is available.
NodeTimers.setTimeout(() => {
  process.stderr.write("shared-store.node-test.ts stopped itself after 3 minutes.\n");
  process.exit(1);
}, 180_000).unref();

const SHARED = { shared: true, peer: "1.0.0" };
const RECEIPT = "node_modules/.jeongu-dependencies.json";
const VITE = "vite-plus@1.9.0(peer@1.0.0)";

function edit(file: string, change: (value: Record<string, any>) => void): void {
  const value = JSON.parse(NodeFS.readFileSync(file, "utf8"));
  change(value);
  NodeFS.writeFileSync(file, JSON.stringify(value));
}

function setup(layout = SHARED) {
  const home = createHome();
  process.env.LOCALAPPDATA = home.local;
  const one = home.checkout("one", layout);
  install(one, layout);
  if (layout.shared) recordDependencies(one);
  return { home, one, places: placesOf(one, layout), store: storeOf(one) };
}

NodeTest.test("names shared directories the way pnpm 12.26.0 does", () => {
  const folders = ["1.0.0", "2.0.0"].flatMap((peer) => {
    const packages = lockedPackages(peer);
    const paths = sharedPackagePaths(
      "C:\\work\\one",
      Object.keys(packages),
      metadataOf(packages),
      childrenOf(packages),
      { builder: true, patched: false },
    );
    return [paths.get(`vite-plus@1.9.0(peer@${peer})`), paths.get("ring-a@1.0.0")];
  });
  // Printed by `pnpm licenses list --json` for this lockfile on Windows x64 with Node 26.
  const cycle =
    "@\\ring-a\\1.0.0\\5bb6d608fe280318569f60c0c4c7db065bf16eee92a8b7286024c8869a36030a";
  NodeAssert.deepEqual(folders, [
    "@\\vite-plus\\1.9.0\\f1ba975c9043939ab0a374e868675fc7a7d2d152411d1f40fb71d152d0125720",
    cycle,
    "@\\vite-plus\\1.9.0\\68b3f1ff85d0c7a0de95907aebb885b69cb5d799b465337f82cf1da63433e467",
    cycle,
  ]);
  // Taken from the folders a real offline install created.
  const alpha: Record<string, JsonMap> = {
    "alpha@file:t/alpha-1.0.0.tgz": {
      resolution:
        "{integrity: sha512-MQhY0yLUeO+HULjyOEs/d9KV/cselHTW5aoqcdCDPFNtsPgyHNbSDi9JzILCTW3mUP25/rjN3IZT0b096xEZcQ==, tarball: file:t/alpha-1.0.0.tgz}",
      version: "1.0.0",
    },
    "beta@file:t/beta-1.0.0.tgz": {
      resolution:
        "{integrity: sha512-1WVI/a7l3ZZgjTsyFM6swhs/DhxHCPpXDpK/imBM+QdnlfSZKQcgH7K/YVwC+vsRyCLBBCNCPufgzbqXRfD2hQ==, tarball: file:t/beta-1.0.0.tgz}",
      version: "1.0.0",
    },
  };
  const beta = "beta@file:t/beta-1.0.0.tgz";
  const id = `alpha@file:t/alpha-1.0.0.tgz(${beta})`;
  const real = sharedPackagePaths(
    "C:\\work\\one",
    [id, beta],
    (key) => alpha[key.split("(", 1).join("")] ?? {},
    (key) => new Map(key === id ? [["beta", lockedId("beta", beta.slice(5))]] : []),
    {},
  );
  NodeAssert.deepEqual(Array.from(real.values()), [
    "@\\alpha\\1.0.0\\772f8777a0cf2482ae0328ca85489a9724e6ff5df8a3d6fb1067f5bcb55ecc1c",
    "@\\beta\\1.0.0\\31e0244576b3195766bd2df9149bde68ea58ea6025c8902661f599c6eececc85",
  ]);
});

NodeTest.test("checkouts share equal packages, and a changed peer or local folder does not", () => {
  const { home, one, store } = setup();
  using _home = home;
  const two = home.checkout("two", SHARED);
  install(two, SHARED);
  const changed = { shared: true, peer: "2.0.0" };
  const three = home.checkout("three", changed);
  install(three, changed);
  for (const checkout of [one, two, three]) {
    recordDependencies(checkout);
    NodeAssert.equal(inspectDependencies(checkout), "ready");
  }
  const [mine, same, other] = [one, two, three].map((checkout) =>
    NodeFS.realpathSync.native(NodePath.join(checkout, "node_modules/vite-plus")),
  );
  // Independent pnpm 12.26.0 vectors (not derived from production sharedPackagePaths).
  NodeAssert.equal(
    mine,
    NodePath.join(
      store,
      "links\\@\\vite-plus\\1.9.0\\f1ba975c9043939ab0a374e868675fc7a7d2d152411d1f40fb71d152d0125720\\node_modules\\vite-plus",
    ),
  );
  NodeAssert.equal(mine, same);
  NodeAssert.equal(
    other,
    NodePath.join(
      store,
      "links\\@\\vite-plus\\1.9.0\\68b3f1ff85d0c7a0de95907aebb885b69cb5d799b465337f82cf1da63433e467\\node_modules\\vite-plus",
    ),
  );
  NodeAssert.notEqual(mine, other);
  const local = [one, two].map((checkout) =>
    NodeFS.realpathSync.native(
      NodePath.join(checkout, "apps/mobile/node_modules/mobile-native/index.js"),
    ),
  );
  NodeAssert.deepEqual(
    local.map((file) => NodeFS.readFileSync(file, "utf8")),
    ['"one";\n', '"two";\n'],
  );
});

NodeTest.test("a checkout that never asked to share keeps its own packages", () => {
  const { home, one } = setup({ shared: false, peer: "1.0.0" });
  using _home = home;
  // Legacy local compatibility: accepted even before a receipt is written.
  NodeAssert.equal(inspectDependencies(one), "ready");
  recordDependencies(one);
  NodeAssert.equal(inspectDependencies(one), "ready");
  const receipt = JSON.parse(NodeFS.readFileSync(NodePath.join(one, RECEIPT), "utf8"));
  NodeAssert.equal("sharedStore" in receipt, false);
});

NodeTest.test(
  "accepts a shared package with a real package-local node_modules/.bin directory",
  () => {
    const { home, one, places } = setup();
    using _home = home;
    const localBin = NodePath.join(places.get(VITE) ?? "", "node_modules", ".bin");
    NodeFS.mkdirSync(localBin, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(localBin, "helper.cmd"), "@echo off\n");
    NodeAssert.equal(inspectDependencies(one), "ready");
  },
);

type Tree = ReturnType<typeof setup> & { slot: (alias: string) => string };
const state = "node_modules/.pnpm-workspace-state-v1.json";
const at = ({ one }: Tree, path: string) => NodePath.join(one, path);

function redirect(directory: string): void {
  NodeFS.renameSync(directory, `${directory}-moved`);
  link(directory, `${directory}-moved`);
}

const tampering: [name: string, change: (tree: Tree) => void, reason: RegExp][] = [
  [
    "a store below a redirected folder",
    ({ home }) => redirect(NodePath.join(home.local, "JeonGu")),
    /missing or redirected/,
  ],
  [
    "a redirected package directory",
    ({ store }) => redirect(NodePath.join(store, "links")),
    /missing or redirected/,
  ],
  [
    "pnpm's global store",
    (tree) =>
      edit(at(tree, "node_modules/.modules.yaml"), (modules) => {
        modules.storeDir = NodePath.join(tree.home.local, "pnpm/store/v11");
      }),
    /store is missing or different/,
  ],
  [
    "conflicting workspace and installed store records",
    (tree) =>
      edit(at(tree, state), ({ settings }) => {
        settings.storeDir = NodePath.join(tree.home.local, "pnpm/store/v11");
      }),
    /store is missing or different/,
  ],
  [
    "packages outside the store's links",
    (tree) =>
      edit(at(tree, "node_modules/.modules.yaml"), (modules) => {
        modules.virtualStoreDir = at(tree, "node_modules/.pnpm");
      }),
    /the package directory is/,
  ],
  [
    "shared packages nobody asked for",
    (tree) => NodeFS.unlinkSync(at(tree, ".t3/shared-dependencies")),
    /without having asked/,
  ],
  [
    "a mix of shared and own packages",
    (tree) => NodeFS.mkdirSync(at(tree, "node_modules/.pnpm/peer@1.0.0")),
    /also have local copies/,
  ],
  [
    "another shared layout version",
    (tree) =>
      edit(at(tree, state), ({ settings }) => {
        settings.globalVirtualStoreLayoutVersion = 3;
      }),
    /shared layout is 3/,
  ],
  [
    "a dependency swapped for another package",
    ({ slot, places }) => link(slot("renamed"), places.get("builder@2.0.0") ?? ""),
    /renamed leads to .*builder/,
  ],
  ["a missing dependency", ({ slot }) => NodeFS.unlinkSync(slot("ring-a")), /ring-a is missing/],
  [
    "a dependency the lockfile lacks",
    ({ slot, places }) => link(slot("planted"), places.get("builder@2.0.0") ?? ""),
    /planted is not a locked dependency/,
  ],
  [
    "a substituted package deep in the graph",
    ({ places }) =>
      edit(NodePath.join(places.get("ring-b@1.0.0") ?? "", "package.json"), (manifest) => {
        manifest.version = "6.6.6";
      }),
    /ring-b version is "6.6.6"/,
  ],
  [
    "a redirected package",
    ({ places }) => redirect(places.get(VITE) ?? ""),
    /vite-plus is redirected/,
  ],
  [
    "a link into another checkout's graph",
    ({ home, one }) => {
      const layout = { shared: true, peer: "2.0.0" };
      const other = home.checkout("other", layout);
      install(other, layout);
      const foreign = placesOf(other, layout).get("vite-plus@1.9.0(peer@2.0.0)") ?? "";
      link(NodePath.join(one, "node_modules/vite-plus"), foreign);
    },
    /vite-plus leads to .*68b3f1ff/,
  ],
  [
    "a wrong public platform link",
    (tree) =>
      link(
        at(tree, "node_modules/@cursor/sdk-win32-x64"),
        tree.places.get("@cursor/sdk@1.5.5") ?? "",
      ),
    /sdk-win32-x64 leads to/,
  ],
  [
    "a wrong link for undeclared imports",
    (tree) => link(at(tree, "node_modules/.pnpm/node_modules/ring-a"), tree.places.get(VITE) ?? ""),
    /ring-a leads to .*vite-plus/,
  ],
  [
    "a workspace link into the store",
    (tree) => link(at(tree, "node_modules/leaf"), tree.places.get("ring-a@1.0.0") ?? ""),
    /leaf leads to .*ring-a/,
  ],
  [
    "a workspace link to another checkout",
    (tree) => {
      const other = tree.home.checkout("other", SHARED);
      link(
        at(tree, "apps/nitro/node_modules/voice"),
        NodePath.join(other, "apps/nitro/Modules/Voice"),
      );
    },
    /voice leads to .*other/,
  ],
  [
    "a lockfile that points a workspace link outside",
    ({ one }) => {
      const lock = NodeFS.readFileSync(NodePath.join(one, "pnpm-lock.yaml"), "utf8");
      const changed = lock.replace("link:packages/leaf", "link:../seed");
      const digest = (text: string) => NodeCrypto.hash("sha256", text).slice(0, 32);
      for (const file of ["pnpm-lock.yaml", "node_modules/.pnpm/lock.yaml"])
        NodeFS.writeFileSync(NodePath.join(one, file), changed);
      const text = NodeFS.readFileSync(NodePath.join(one, state), "utf8");
      NodeFS.writeFileSync(
        NodePath.join(one, state),
        text.replaceAll(digest(lock), digest(changed)),
      );
    },
    /leaf is locked to .*seed outside this checkout/,
  ],
  [
    "a changed copy of a local folder",
    ({ places }) =>
      NodeFS.writeFileSync(
        NodePath.join(
          places.get("mobile-native@file:apps/mobile/modules/native") ?? "",
          "index.js",
        ),
        "changed",
      ),
    /native\/index.js differs/,
  ],
  [
    "a nested package inside a shared package's node_modules",
    ({ places }) => {
      const shadowed = NodePath.join(places.get(VITE) ?? "", "node_modules", "ring-a");
      NodeFS.mkdirSync(shadowed, { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(shadowed, "package.json"),
        JSON.stringify({ name: "ring-a", version: "9.9.9" }),
      );
    },
    /unexpected nested entry/,
  ],
  [
    "a shared package whose node_modules is a link",
    ({ home, places }) => {
      const outside = NodePath.join(home.base, "outside-modules");
      NodeFS.mkdirSync(outside, { recursive: true });
      link(NodePath.join(places.get(VITE) ?? "", "node_modules"), outside);
    },
    /node_modules is missing or is a link/,
  ],
  [
    "a shared package whose node_modules/.bin is a link",
    ({ home, places }) => {
      const outside = NodePath.join(home.base, "outside-bin");
      NodeFS.mkdirSync(outside, { recursive: true });
      link(NodePath.join(places.get(VITE) ?? "", "node_modules", ".bin"), outside);
    },
    /unexpected nested entry/,
  ],
  [
    "a locked bin package missing its bin field",
    ({ places }) =>
      edit(NodePath.join(places.get(VITE) ?? "", "package.json"), (manifest) => {
        delete manifest.bin;
      }),
    /missing its locked bin field/,
  ],
  [
    "a locked bin package with an empty bin object",
    (tree) => {
      edit(NodePath.join(tree.places.get(VITE) ?? "", "package.json"), (manifest) => {
        manifest.bin = {};
      });
      NodeFS.unlinkSync(at(tree, "node_modules/.bin/vp"));
      NodeFS.unlinkSync(at(tree, "node_modules/.bin/vp.cmd"));
    },
    /empty locked bin field/,
  ],
  [
    "a locked bin package with an invalid bin entry",
    ({ places }) =>
      edit(NodePath.join(places.get(VITE) ?? "", "package.json"), (manifest) => {
        manifest.bin = { vp: "   " };
      }),
    /invalid bin entry/,
  ],
  [
    "a command that starts something else",
    (tree) => NodeFS.writeFileSync(at(tree, "node_modules/.bin/vp.cmd"), "node other.js"),
    /vp.cmd does not run/,
  ],
  [
    "unfinished build scripts",
    (tree) =>
      edit(at(tree, "node_modules/.modules.yaml"), (modules) => {
        modules.pendingBuilds = ["builder@2.0.0"];
      }),
    /unfinished build scripts/,
  ],
];

NodeTest.describe("refuses a shared install with", () => {
  for (const [name, change, reason] of tampering) {
    NodeTest.test(name, () => {
      const tree = setup();
      using _home = tree.home;
      const modules = NodePath.dirname(tree.places.get(VITE) ?? "");
      NodeAssert.equal(inspectDependencies(tree.one), "ready");
      change({ ...tree, slot: (alias) => NodePath.join(modules, alias) });
      NodeAssert.throws(() => inspectDependencies(tree.one), reason);
    });
  }
});

const receipts: [name: string, change: (tree: ReturnType<typeof setup>) => void, reason: RegExp][] =
  [
    [
      "missing on a shared checkout",
      ({ one }) => NodeFS.unlinkSync(NodePath.join(one, RECEIPT)),
      /Missing install receipt for shared dependencies/,
    ],
    [
      "from another checkout",
      ({ home, one }) => {
        const two = home.checkout("two", SHARED);
        install(two, SHARED);
        recordDependencies(two);
        NodeFS.copyFileSync(NodePath.join(two, RECEIPT), NodePath.join(one, RECEIPT));
      },
      /receipt has a different .*checkout, gitDir, branch/,
    ],
    [
      "from another branch",
      ({ one }) =>
        void NodeChildProcess.execFileSync("git", ["symbolic-ref", "HEAD", "refs/heads/moved"], {
          cwd: one,
        }),
      /receipt has a different branch/,
    ],
    [
      "without the shared store",
      ({ one }) => edit(NodePath.join(one, RECEIPT), (receipt) => delete receipt.sharedStore),
      /receipt has a different sharedStore/,
    ],
    [
      "linked from elsewhere",
      ({ home, one }) =>
        NodeFS.linkSync(NodePath.join(one, RECEIPT), NodePath.join(home.base, "receipt.json")),
      /Invalid install receipt/,
    ],
  ];

NodeTest.describe("refuses a receipt", () => {
  for (const [name, change, reason] of receipts) {
    NodeTest.test(name, () => {
      const tree = setup();
      using _home = tree.home;
      recordDependencies(tree.one);
      change(tree);
      NodeAssert.throws(() => inspectDependencies(tree.one), reason);
    });
  }
});

const RUNNER = "run-with-dependencies.ts";
const TASK = ["exec", "tool"];

/** Runs a checkout's own script with a stand-in vp.exe first on PATH and no real one behind it. */
function commandLine(home: ReturnType<typeof createHome>, layout = SHARED) {
  const bin = NodePath.join(home.base, "bin");
  NodeFS.mkdirSync(bin);
  NodeFS.copyFileSync(process.execPath, NodePath.join(bin, "vp.exe"));
  const log = NodePath.join(home.base, "install.json");
  const [git = ""] = NodeChildProcess.execFileSync("where.exe", ["git.exe"], { encoding: "utf8" })
    .trim()
    .split(/\r?\n/u);
  const windows = process.env.SystemRoot ?? "";
  const env = {
    SystemRoot: windows,
    PATH: [bin, NodePath.dirname(git), NodePath.join(windows, "System32")].join(";"),
    LOCALAPPDATA: home.local,
    TEMP: home.base,
    INSTALL_LOG: log,
    INSTALL_LAYOUT: JSON.stringify(layout),
    T3CODE_PROJECT_ROOT: NodePath.join(home.base, "seed"),
  };
  const started: NodeChildProcess.ChildProcess[] = [];
  return {
    /** Starts a script without waiting for it, unlike `run`. */
    start(checkout: string, script: string, args: string[] = [], extra = {}) {
      const path = NodePath.join(checkout, "scripts", script);
      const child = NodeChildProcess.spawn(process.execPath, [path, ...args], {
        cwd: checkout,
        env: { ...env, ...extra },
      });
      started.push(child);
      let output = "";
      const streams = [child.stdout, child.stderr];
      for (const stream of streams) stream.on("data", (chunk) => (output += String(chunk)));
      // Fires only after every descendant sharing these streams has exited too.
      const closed = new Promise<number | null>((resolve) => child.once("close", resolve));
      const said = (text: string) =>
        new Promise<void>((resolve, reject) => {
          const check = () => output.includes(text) && resolve();
          for (const stream of streams) stream.on("data", check);
          child.once("close", () => reject(new Error(`Never said "${text}": ${output}`)));
          check();
        });
      const stop = () => (child.kill(), closed);
      return { closed, said, stop, output: () => output };
    },
    [Symbol.dispose]() {
      for (const child of started) child.kill();
    },
    run(checkout: string, script: string, args: string[] = [], extra = {}) {
      const path = NodePath.join(checkout, "scripts", script);
      const { status, stdout, stderr } = NodeChildProcess.spawnSync(
        process.execPath,
        [path, ...args],
        { cwd: checkout, env: { ...env, ...extra }, encoding: "utf8" },
      );
      return { status, stdout, stderr };
    },
    installer: () =>
      NodeFS.existsSync(log) ? JSON.parse(NodeFS.readFileSync(log, "utf8")) : undefined,
  };
}

const marker = (checkout: string, name: string) =>
  NodeFS.existsSync(NodePath.join(checkout, ".t3", name));

NodeTest.test("one authorized install uses the private store and later tasks reuse it", () => {
  using home = createHome();
  const one = home.checkout("one", SHARED);
  const { run, installer } = commandLine(home);
  const denied = run(one, RUNNER, TASK);
  NodeAssert.match(denied.stderr, /put --allow-install before your task/);
  NodeAssert.equal(installer(), undefined);

  const inherited = {
    pnpm_config_offline: "true",
    pnpm_config_ignore_scripts: "true",
    PNPM_CONFIG_STORE_DIR: NodePath.join(home.local, "JeonGu\\pnpm-store"),
  };
  const first = run(one, RUNNER, ["--allow-install", ...TASK], inherited);
  NodeAssert.equal(first.status, 0, first.stderr);
  NodeAssert.deepEqual(installer(), {
    args: ["i", "--frozen-lockfile", "--", "--yes"],
    settings: {
      pnpm_config_offline: "true",
      pnpm_config_ignore_scripts: "true",
      pnpm_config_store_dir: NodePath.join(home.local, "JeonGu\\pnpm-store"),
      pnpm_config_enable_global_virtual_store: "true",
      pnpm_config_package_import_method: "hardlink",
      pnpm_config_verify_store_integrity: "true",
      pnpm_config_verify_deps_before_run: "error",
    },
    owned: true,
    VP_GIT_HOOKS: "0",
  });
  NodeFS.unlinkSync(NodePath.join(home.base, "install.json"));

  const second = run(one, RUNNER, TASK);
  NodeAssert.deepEqual(JSON.parse(second.stdout), {
    args: TASK,
    settings: { pnpm_config_verify_deps_before_run: "error" },
  });
  NodeAssert.equal(installer(), undefined);
});

NodeTest.test("conflicting pnpm settings stop the shared install before it starts", () => {
  using home = createHome();
  const one = home.checkout("one", SHARED);
  const { run, installer } = commandLine(home);
  for (const conflict of [
    { PNPM_CONFIG_STORE_DIR: "C:\\elsewhere" },
    { pnpm_config_virtual_store_dir: "C:\\elsewhere" },
    { pnpm_config_verify_store_integrity: "false" },
    { pnpm_config_dangerously_allow_all_builds: "true" },
  ]) {
    const result = run(one, RUNNER, ["--allow-install", ...TASK], conflict);
    NodeAssert.equal(result.status, 1);
    NodeAssert.match(result.stderr, /Conflicting pnpm setting/);
  }
  NodeAssert.equal(installer(), undefined);
  NodeAssert.equal(marker(one, "setup-failed"), false);
});

NodeTest.test("a wrong store or redirected index.db stops the install before it starts", () => {
  using home = createHome();
  const one = home.checkout("one", SHARED);
  const { run, installer } = commandLine(home);
  const v11 = NodePath.join(home.local, "JeonGu/pnpm-store/v11");
  NodeFS.mkdirSync(v11, { recursive: true });
  const decoy = NodePath.join(home.base, "decoy-index.db");
  NodeFS.writeFileSync(decoy, "");
  const index = NodePath.join(v11, "index.db");
  NodeFS.linkSync(decoy, index);
  const linkedIndex = run(one, RUNNER, ["--allow-install", ...TASK]);
  NodeFS.unlinkSync(index);
  link(index, home.base);
  const redirectedIndex = run(one, RUNNER, ["--allow-install", ...TASK]);
  NodeFS.unlinkSync(index);
  for (const { status, stderr } of [linkedIndex, redirectedIndex]) {
    NodeAssert.equal(status, 1);
    NodeAssert.match(stderr, /index\.db is redirected or invalid/);
  }

  const parent = NodePath.join(home.local, "JeonGu/pnpm-store");
  redirect(parent);
  const redirected = run(one, RUNNER, ["--allow-install", ...TASK]);
  NodeFS.unlinkSync(parent);
  const missing = run(one, RUNNER, ["--allow-install", ...TASK]);
  for (const { status, stderr } of [redirected, missing]) {
    NodeAssert.equal(status, 1);
    NodeAssert.match(stderr, /pnpm-store is missing or redirected/);
  }
  NodeAssert.equal(installer(), undefined);
  NodeAssert.equal(marker(one, "setup-failed"), false);
});

NodeTest.test("an install that falls back to own packages fails and is not retried", () => {
  using home = createHome();
  const one = home.checkout("one", SHARED);
  const { run } = commandLine(home, { shared: false, peer: "1.0.0" });
  const fallback = run(one, RUNNER, ["--allow-install", ...TASK]);
  NodeAssert.equal(fallback.status, 1);
  NodeAssert.match(fallback.stderr, /asked for shared packages but has its own/);
  NodeAssert.equal(marker(one, "setup-failed"), true);
  const retry = run(one, RUNNER, ["--allow-install", ...TASK]);
  NodeAssert.match(retry.stderr, /No automatic retry/);
});

NodeTest.test("a checkout that never asked to share installs without store settings", () => {
  using home = createHome();
  const own = { shared: false, peer: "1.0.0" };
  const one = home.checkout("one", own);
  const { run, installer } = commandLine(home, own);
  const result = run(one, RUNNER, ["--allow-install", ...TASK]);
  NodeAssert.equal(result.status, 0, result.stderr);
  NodeAssert.deepEqual(installer().settings, { pnpm_config_verify_deps_before_run: "error" });
});

NodeTest.test(
  "installs take turns, and ready checkouts wait out their temporary files",
  async () => {
    using home = createHome();
    const [one = "", two = "", three = ""] = ["one", "two", "three"].map((name) =>
      home.checkout(name, SHARED),
    );
    using cli = commandLine(home);
    const install = ["--allow-install", ...TASK];
    const ready = cli.run(one, RUNNER, install);
    NodeAssert.equal(ready.status, 0, ready.stderr);

    const gate = NodePath.join(home.base, "gate");
    NodeFS.writeFileSync(gate, "");
    const first = cli.start(two, RUNNER, install, { INSTALL_GATE: gate });
    await first.said("installing");

    // Ending a queued install leaves nothing to repair, so the next attempt just queues again.
    const cancelled = cli.start(three, RUNNER, install);
    await cancelled.said("Busy on this PC: shared packages");
    await cancelled.stop();
    for (const name of ["setup-running", "setup-failed"])
      NodeAssert.equal(marker(three, name), false, name);
    const queued = cli.start(three, RUNNER, install);
    await queued.said("Busy on this PC: shared packages");

    const readers = [cli.start(one, RUNNER, TASK), cli.start(one, "worktree-checks.ts")];
    for (const reader of readers) await reader.said("Busy on this PC: shared packages");
    NodeFS.unlinkSync(gate);
    for (const job of [first, queued, ...readers])
      NodeAssert.equal(await job.closed, 0, job.output());
    for (const checkout of [two, three]) NodeAssert.equal(marker(checkout, "setup-done"), true);
  },
);

NodeTest.test("a shared install starts beside a running test, and other jobs wait", async () => {
  using home = createHome();
  using cli = commandLine(home);
  const install = ["--allow-install", ...TASK];
  const running = cli.start(home.checkout("tests", SHARED), "hold.ts", ["test"]);
  await running.said("admitted");
  const shared = cli.start(home.checkout("shared", SHARED), RUNNER, install);
  const outcome = await Promise.race([shared.closed, shared.said("Busy on this PC")]);
  NodeAssert.equal(outcome, 0, shared.output());

  const own = cli.start(home.checkout("own", { shared: false, peer: "1.0.0" }), RUNNER, install);
  await own.said("Busy on this PC: test/check");
  await own.stop();
  const build = cli.start(home.checkout("build", SHARED), "hold.ts", ["build"]);
  await build.said("Busy on this PC: test/check");
  await build.stop();
  await running.stop();
});

NodeTest.test("starts are spaced out, and a waiting setup goes before new tests", async () => {
  using home = createHome();
  using cli = commandLine(home);
  const job = (name: string, kind: string) =>
    cli.start(home.checkout(name, SHARED), "hold.ts", [kind]);
  const one = job("one", "test");
  await one.said("admitted");
  const two = job("two", "check");
  await two.said("admitted");
  const three = job("three", "test");
  await three.said("Busy on this PC: another starting test/check");
  await two.stop();
  await three.said("admitted");

  const setup = job("setup", "setup");
  await setup.said("Busy on this PC: test/check");
  const later = job("later", "test");
  await later.said("Busy on this PC: a waiting setup/build");
  await one.stop();
  await three.stop();
  await setup.said("admitted");
  NodeAssert.doesNotMatch(later.output(), /admitted/);
  await setup.stop();
  await later.said("admitted");
});

NodeTest.test("commit checks run shared tools only from a verified checkout", () => {
  const { home, one, places } = setup();
  using _home = home;
  const { run } = commandLine(home);
  const commit = () => run(one, "worktree-checks.ts");
  const accepted = commit();
  NodeAssert.equal(accepted.status, 0, accepted.stderr);
  NodeAssert.deepEqual(JSON.parse(accepted.stdout).args, ["staged"]);

  const vite = NodePath.join(one, "node_modules/vite-plus");
  const stray = NodePath.join(home.base, "stray");
  NodeFS.cpSync(places.get(VITE) ?? "", stray, { recursive: true });
  link(vite, stray);
  NodeAssert.match(commit().stderr, /Commit stopped.*vite-plus leads to .*stray/);
  link(vite, places.get(VITE) ?? "");

  const request = NodePath.join(one, ".t3/shared-dependencies");
  NodeFS.unlinkSync(request);
  NodeAssert.match(commit().stderr, /Commit stopped. Staged checks need local tools/);
  NodeFS.writeFileSync(request, "");

  const ring = NodePath.join(NodePath.dirname(places.get(VITE) ?? ""), "ring-a");
  link(ring, places.get("builder@2.0.0") ?? "");
  NodeAssert.match(commit().stderr, /Commit stopped.*ring-a leads to .*builder/);
  link(ring, places.get("ring-a@1.0.0") ?? "");

  // Redirecting vite-plus/bin into another peer graph inside the same shared store must stop Git commits.
  const otherLayout = { shared: true, peer: "2.0.0" };
  const other = home.checkout("other", otherLayout);
  install(other, otherLayout);
  const foreignBin = NodePath.join(
    placesOf(other, otherLayout).get("vite-plus@1.9.0(peer@2.0.0)") ?? "",
    "bin",
  );
  const ownBin = NodePath.join(places.get(VITE) ?? "", "bin");
  NodeFS.renameSync(ownBin, `${ownBin}-saved`);
  link(ownBin, foreignBin);
  NodeAssert.match(commit().stderr, /Commit stopped.*bin\\vp is missing or redirected/);
  NodeFS.unlinkSync(ownBin);
  NodeFS.renameSync(`${ownBin}-saved`, ownBin);

  // Removing the shared receipt must stop Git commits (including after a branch switch).
  NodeFS.unlinkSync(NodePath.join(one, RECEIPT));
  NodeChildProcess.execFileSync("git", ["symbolic-ref", "HEAD", "refs/heads/moved"], { cwd: one });
  NodeAssert.match(commit().stderr, /Commit stopped.*Missing install receipt/);
});

NodeTest.test("commit checks still accept a checkout's own tools and no others", () => {
  const { home, one, places } = setup({ shared: false, peer: "1.0.0" });
  using _home = home;
  const { run } = commandLine(home);
  NodeAssert.equal(run(one, "worktree-checks.ts").status, 0);
  const stray = NodePath.join(home.base, "stray");
  NodeFS.cpSync(places.get(VITE) ?? "", stray, { recursive: true });
  link(NodePath.join(one, "node_modules/vite-plus"), stray);
  NodeAssert.match(run(one, "worktree-checks.ts").stderr, /Staged checks need local tools/);
});

NodeTest.test("source setup records a request to share only for a new checkout that asks", () => {
  using home = createHome();
  const { run } = commandLine(home);
  const own = { shared: false, peer: "1.0.0" };
  const [plain, asks, installed] = ["plain", "asks", "installed"].map((name) =>
    home.checkout(name, own),
  );
  install(installed ?? "", own);
  const ask = { JEONGU_SHARED_DEPENDENCIES: "1" };
  const outcomes = [
    run(plain ?? "", "setup-worktree.ts"),
    run(asks ?? "", "setup-worktree.ts", [], ask),
    run(asks ?? "", "setup-worktree.ts"),
    run(installed ?? "", "setup-worktree.ts", [], ask),
  ];
  NodeAssert.deepEqual(
    outcomes.map(({ stdout }) => /, (\w+) packages/u.exec(stdout)?.[1]),
    ["own", "shared", "shared", "own"],
  );
  NodeAssert.deepEqual(
    [plain, asks, installed].map((checkout) => marker(checkout ?? "", "shared-dependencies")),
    [false, true, false],
  );
});
