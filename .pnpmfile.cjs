const fs = require("node:fs");
const path = require("node:path");

// Our forks ship as tarballs in apps/mobile/deps and apps/web/deps. A pnpm patch on one is a
// second source of truth that the next tarball silently drops, so changes go to the fork (see
// the README beside each tarball).
const FORK_APPS = ["apps/mobile", "apps/web"];

function forkTarballPatches(patchedDependencies) {
  if (!patchedDependencies) return [];
  const forks = FORK_APPS.flatMap((app) => {
    const manifestPath = path.join(__dirname, app, "package.json");
    // Release staging installs a partial workspace without every app.
    if (!fs.existsSync(manifestPath)) return [];
    const { dependencies = {} } = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    return Object.keys(dependencies).filter((name) =>
      String(dependencies[name]).startsWith("file:deps/"),
    );
  });
  return Object.keys(patchedDependencies).filter((key) =>
    forks.some((name) => key === name || key.startsWith(`${name}@`)),
  );
}

// oxlint-disable t3code/no-global-process-runtime -- This hook is loaded before the workspace is installed.
function managedCheckout() {
  return (
    process.platform === "win32" &&
    !process.env.CI &&
    fs.lstatSync(path.join(__dirname, ".git"), { throwIfNoEntry: false })?.isFile() === true
  );
}

// pnpm reaches this hook before resolution, including when using a frozen lockfile.
function requireRunner() {
  if (!managedCheckout()) return;
  const marker = path.join(__dirname, ".t3", "setup-running");
  const owner = process.env.JEONGU_INSTALL_OWNER;
  if (
    !owner ||
    !/^[1-9]\d*$/.test(owner) ||
    !fs.lstatSync(marker, { throwIfNoEntry: false })?.isFile() ||
    fs.readFileSync(marker, "utf8").trim() !== owner
  ) {
    throw new Error(
      "Direct worktree installs are disabled. Use node scripts/run-with-dependencies.ts for the requested command.",
    );
  }
  process.kill(Number(owner), 0);
}
// oxlint-enable t3code/no-global-process-runtime

module.exports = {
  hooks: {
    preResolution: requireRunner,
    updateConfig(config) {
      const forkPatches = forkTarballPatches(config.patchedDependencies);
      if (forkPatches.length > 0) {
        throw new Error(
          `pnpm-workspace.yaml patches ${forkPatches.join(", ")}, which ships as a fork tarball in ` +
            "an app's deps directory. Change the fork and replace the tarball instead (deps/README.md).",
        );
      }
      // Windows installs need Linux x64 glibc binaries because WSL shares node_modules.
      // Keep other platforms native; release scripts set their own architectures.
      // oxlint-disable-next-line t3code/no-global-process-runtime -- pnpm loads this file before any Effect runtime exists.
      if (process.platform !== "win32") return config;
      return {
        ...config,
        // A non-frozen repeat can skip preResolution when the lock appears current.
        ...(managedCheckout() ? { frozenLockfile: true, verifyDepsBeforeRun: "error" } : {}),
        supportedArchitectures: {
          os: ["current", "linux"],
          cpu: ["current", "x64"],
          libc: ["current", "glibc"],
        },
      };
    },
  },
};
