// oxlint-disable effecttsgo/node-builtin-import -- This monitor runs in Windows bootstrap processes before packages are ready.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const reserve = { physical: 3072, commit: 4096 };
type Peak = { privateMiB: number; commitMiB: number };
type Reading = { physical: number; commit: number; elapsed: number };
type Work = "vitest" | "node" | "check" | "build" | "large" | "setup";
type Profile = {
  machine: string;
  hold: boolean;
  pressure: boolean;
  samples: Record<string, Peak[]>;
};

export function requireHeadroom(reading: Reading) {
  if (
    !Number.isFinite(reading.physical) ||
    !Number.isFinite(reading.commit) ||
    !(reading.elapsed >= 0 && reading.elapsed < 1000) ||
    reading.physical <= reserve.physical ||
    reading.commit <= reserve.commit
  )
    throw new Error(
      "JeonGu stopped. Physical RAM or Windows commit headroom is low or unavailable.",
    );
}

function margin(peak: number) {
  if (!Number.isFinite(peak) || peak <= 0) throw new Error("Invalid Windows memory measurement.");
  return Math.max(1024, Math.ceil((peak * 1.25) / 256) * 256);
}
const unmeasuredMargin = 1024;
export function chooseWorkers(
  reading: Reading,
  one: Peak[] | undefined,
  two: Peak[] | undefined,
  parallel: boolean,
) {
  requireHeadroom(reading);
  const fits = (samples: Peak[]) =>
    samples.every(
      (sample) =>
        reading.physical >= reserve.physical + margin(sample.privateMiB) &&
        reading.commit >= reserve.commit + margin(sample.commitMiB),
    );
  if (parallel && Array.isArray(two) && two.length > 0 && fits(two)) return 2;
  if (Array.isArray(one) && one.length > 0) {
    if (!fits(one))
      throw new Error("JeonGu deferred this job. Its measured memory budget does not fit.");
    return 1;
  }
  if (
    reading.physical < reserve.physical + unmeasuredMargin ||
    reading.commit < reserve.commit + unmeasuredMargin
  )
    throw new Error("JeonGu deferred this job. Unmeasured work needs extra headroom.");
  return 1;
}
export function workloadKey(work: Work, args: readonly string[], root: string) {
  if (work === "check") {
    const packages = new Set<string>();
    let large = args.length === 0;
    for (const arg of args) {
      const path = NodePath.relative(root, NodePath.resolve(root, arg)).replaceAll("\\", "/");
      packages.add(/^(?:apps|packages)\/[^/]+/.exec(path)?.[0] ?? ".");
      if (arg.startsWith("-") || path.startsWith("..") || NodePath.isAbsolute(path)) {
        large = true;
        continue;
      }
      const stat = NodeFS.lstatSync(NodePath.join(root, path), { throwIfNoEntry: false });
      if (!stat?.isFile() || (/\.[jt]sx$/i.test(path) && stat.size > 200_000)) large = true;
    }
    if (large || packages.size > 1) work = "large";
  }
  const h = NodeCrypto.createHash("sha256").update(JSON.stringify([work, args]));
  for (const file of ["package.json", "pnpm-lock.yaml", "vite.config.ts", ...args]) {
    if (file.startsWith("-") || file.includes("\0")) continue;
    const full = NodePath.resolve(root, file);
    const relative = NodePath.relative(root, full);
    if (relative.startsWith("..") || NodePath.isAbsolute(relative)) continue;
    const stat = NodeFS.lstatSync(full, { throwIfNoEntry: false });
    if (stat?.isFile()) {
      h.update(JSON.stringify([relative, stat.size]));
      if (stat.size <= 4 * 1024 ** 2) h.update(NodeFS.readFileSync(full));
      else h.update(String(stat.mtimeMs));
    }
  }
  return work + "-" + h.digest("hex");
}
export function configureMemory(root: string, read: () => Reading) {
  const file = NodePath.join(root, ".t3", "workload-budgets.json");
  function current() {
    const stat = NodeFS.lstatSync(file, { throwIfNoEntry: false });
    let profile: Profile;
    if (!stat) {
      profile = { machine: NodeOS.hostname(), hold: false, pressure: false, samples: {} };
    } else {
      if (!stat.isFile() || stat.size > 1024 * 1024)
        throw new Error("JeonGu deferred this job. Invalid local Windows workload measurements.");
      profile = JSON.parse(NodeFS.readFileSync(file, "utf8")) as Profile;
      if (profile.machine !== NodeOS.hostname() || profile.hold !== false)
        throw new Error("JeonGu stopped. A local workload hold is active or the machine changed.");
    }
    const reading = read();
    requireHeadroom(reading);
    return { profile, reading };
  }
  function begin(work: Work, args: readonly string[], parallel = false) {
    const key = workloadKey(work, args, root);
    const { profile, reading } = current();
    try {
      return chooseWorkers(
        reading,
        profile.samples[key + "/1"],
        profile.samples[key + "/2"],
        parallel && NodeOS.availableParallelism() >= 4 && profile.pressure === false,
      );
    } catch (cause) {
      throw new Error((cause instanceof Error ? cause.message : "Unknown workload.") + " " + key, {
        cause,
      });
    }
  }
  function measuredTest(file: string) {
    const key = workloadKey("vitest", [file, "--maxWorkers=1"], root);
    const { profile, reading } = current();
    if (profile.pressure !== false) throw new Error("No pressure-free Windows test profile.");
    const workers = chooseWorkers(reading, profile.samples[key + "/1"], undefined, false);
    return { checkout: root, file, workers };
  }
  function stage(args: readonly string[]) {
    if (args[0] === "install")
      throw new Error("Installation is on hold. The patch check needs separate setup approval.");
    if (args[0] === "exec" && args[1] === "node" && args[2] === "--test") {
      const count = begin("node", args.slice(3), true);
      return [...args.slice(0, 3), "--test-concurrency=" + count, ...args.slice(3)];
    }
    if (args[0] === "test" && args[1] === "run") current();
    else begin("large", args);
    return args;
  }
  return { begin, current, measuredTest, stage };
}
