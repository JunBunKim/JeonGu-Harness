// oxlint-disable effecttsgo/node-builtin-import -- tests the Windows bootstrap memory policy against temp directories
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it, vi } from "vite-plus/test";

import { shouldCheckMarketing } from "../run-workload.ts";
import { admit, waitForAdmission } from "./windows-workload.ts";
import {
  chooseWorkers,
  configureMemory,
  startHeadroomMiB,
  workloadKey,
} from "./workload-memory.ts";

const okStart = {
  physical: startHeadroomMiB.physical,
  commit: startHeadroomMiB.commit,
  elapsed: 1,
};
const lowStart = {
  physical: startHeadroomMiB.physical - 1,
  commit: startHeadroomMiB.commit,
  elapsed: 1,
};
const lowCommitStart = {
  physical: startHeadroomMiB.physical,
  commit: startHeadroomMiB.commit - 1,
  elapsed: 1,
};
const atReserve = { physical: 3072, commit: 5120, elapsed: 1 };

function tempCheckout() {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-workload-memory-"));
  NodeFS.writeFileSync(NodePath.join(root, "package.json"), "{}");
  NodeFS.writeFileSync(NodePath.join(root, "sample.test.ts"), "export const v = 1;\n");
  return {
    root,
    writeProfile(raw: string) {
      const dir = NodePath.join(root, ".t3");
      NodeFS.mkdirSync(dir, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(dir, "workload-budgets.json"), raw);
    },
    [Symbol.dispose]() {
      NodeFS.rmSync(root, { recursive: true, force: true });
    },
  };
}

describe("workload-memory", () => {
  it("runs unmeasured and edited local commands at 1 worker when start headroom fits", () => {
    using checkout = tempCheckout();
    const policy = configureMemory(checkout.root, () => okStart);

    expect(policy.begin("vitest", ["sample.test.ts"], true)).toBe(1);
    expect(policy.begin("check", ["sample.test.ts"], true)).toBe(1);
    expect(policy.begin("build", [], true)).toBe(1);
    expect(policy.stage(["exec", "node", "--test", "sample.test.ts"])).toEqual([
      "exec",
      "node",
      "--test",
      "--test-concurrency=1",
      "sample.test.ts",
    ]);
    expect(policy.stage(["test", "run", "sample.test.ts"])).toEqual([
      "test",
      "run",
      "sample.test.ts",
    ]);

    const key = workloadKey("vitest", ["sample.test.ts", "--maxWorkers=1"], checkout.root);
    checkout.writeProfile(
      JSON.stringify({
        machine: NodeOS.hostname(),
        hold: false,
        pressure: false,
        samples: { [`${key}/1`]: [{ privateMiB: 200, commitMiB: 250 }] },
      }),
    );
    expect(policy.measuredTest("sample.test.ts").workers).toBe(1);

    // After an edit invalidates the measured key, direct local runs still fall back to 1 worker
    // while measuredTest stays strictly measured.
    NodeFS.writeFileSync(NodePath.join(checkout.root, "sample.test.ts"), "export const v = 2;\n");
    expect(policy.begin("vitest", ["sample.test.ts", "--maxWorkers=1"], true)).toBe(1);
    expect(() => policy.measuredTest("sample.test.ts")).toThrow(/No matching local measurement/);
  });

  it("enforces 4/5 GiB start headroom, 3/4 GiB runtime stops, and strict profile/setup holds", () => {
    using checkout = tempCheckout();

    for (const reading of [lowStart, lowCommitStart]) {
      const low = configureMemory(checkout.root, () => reading);
      // Between runtime reserve (3/4 GiB) and start floor (4/5 GiB): runtime monitor passes, starts defer.
      expect(low.current().reading).toEqual(reading);
      expect(() => low.current(true)).toThrow(/4 GiB RAM and 5 GiB commit/);
      expect(() => low.begin("vitest", ["sample.test.ts"])).toThrow(/4 GiB RAM and 5 GiB commit/);
      expect(() => low.stage(["test", "run", "sample.test.ts"])).toThrow(
        /4 GiB RAM and 5 GiB commit/,
      );
    }

    const exhausted = configureMemory(checkout.root, () => atReserve);
    expect(() => exhausted.current()).toThrow(/JeonGu stopped/);

    const ok = configureMemory(checkout.root, () => okStart);
    expect(() => ok.stage(["install", "--lockfile-only", "--ignore-scripts"])).toThrow(
      /Installation is on hold/,
    );
    expect(() => ok.begin("setup", [])).toThrow(/No matching local measurement/);
    expect(() => ok.measuredTest("sample.test.ts")).toThrow(/No local Windows workload/);

    for (const bad of [
      "{not json",
      "null",
      JSON.stringify({ machine: NodeOS.hostname(), hold: false }),
      JSON.stringify({ machine: NodeOS.hostname(), hold: true, pressure: false, samples: {} }),
      JSON.stringify({ machine: "other-pc", hold: false, pressure: false, samples: {} }),
    ]) {
      checkout.writeProfile(bad);
      expect(() => ok.begin("vitest", ["sample.test.ts"])).toThrow();
    }
  });

  it("keeps 2 workers and measuredTest strictly gated by matched samples and pressure", () => {
    using checkout = tempCheckout();
    const key = workloadKey("node", ["sample.test.ts"], checkout.root);
    const policy = configureMemory(checkout.root, () => ({
      physical: 8192,
      commit: 10240,
      elapsed: 1,
    }));

    expect(() => chooseWorkers(okStart, undefined, undefined, true, false)).toThrow(
      /No matching local measurement/,
    );
    expect(
      chooseWorkers(
        { physical: 8192, commit: 10240, elapsed: 1 },
        [{ privateMiB: 200, commitMiB: 250 }],
        [{ privateMiB: 300, commitMiB: 400 }],
        true,
        true,
      ),
    ).toBe(2);
    checkout.writeProfile(
      JSON.stringify({
        machine: NodeOS.hostname(),
        hold: false,
        pressure: true,
        samples: {
          [`${key}/1`]: [{ privateMiB: 200, commitMiB: 250 }],
          [`${key}/2`]: [{ privateMiB: 300, commitMiB: 400 }],
        },
      }),
    );
    expect(policy.begin("node", ["sample.test.ts"], true)).toBe(1);

    const testKey = workloadKey("vitest", ["sample.test.ts", "--maxWorkers=1"], checkout.root);
    checkout.writeProfile(
      JSON.stringify({
        machine: NodeOS.hostname(),
        hold: false,
        pressure: true,
        samples: { [`${testKey}/1`]: [{ privateMiB: 200, commitMiB: 250 }] },
      }),
    );
    expect(() => policy.measuredTest("sample.test.ts")).toThrow(/No pressure-free/);
  });
});

describe("workload admission", () => {
  const roomy = { physical: 12_288, commit: 16_384 };
  const none = { physical: 0, commit: 0 };

  it.each([
    ["starts the first job without the overlap reserve", "test", [], none, { join: "slot-0" }],
    ["overlaps another checkout", "check", ["slot-0", "wt-b"], roomy, { join: "slot-1" }],
    ["installs beside a test", "install", ["slot-0", "wt-b"], roomy, { join: "slot-1" }],
    ["reuses the first slot", "test", ["slot-1", "wt-b"], roomy, { join: "slot-0" }],
    [
      "waits below 12 GiB RAM",
      "test",
      ["slot-0"],
      { ...roomy, physical: 12_287 },
      { busy: "memory" },
    ],
    [
      "waits below 16 GiB commit",
      "test",
      ["slot-0"],
      { ...roomy, commit: 16_383 },
      { busy: "memory" },
    ],
    ["fills a fourth slot", "test", ["slot-0", "slot-1", "slot-2"], roomy, { join: "slot-3" }],
    [
      "caps concurrent jobs at four, counting older commits",
      "test",
      ["slot-0", "slot-1", "slot-2", "check"],
      roomy,
      { busy: "test/check" },
    ],
    [
      "spaces out overlapping starts",
      "test",
      ["slot-0", "ramp"],
      roomy,
      { busy: "another starting test/check" },
    ],
    ["starts a first job during a ramp", "test", ["ramp"], none, { join: "slot-0" }],
    [
      "lets a waiting build go before a new test",
      "test",
      ["slot-0", "turn"],
      roomy,
      { busy: "a waiting setup/build" },
    ],
    [
      "gives one exclusive job the next turn",
      "setup",
      ["turn"],
      roomy,
      { busy: "a waiting setup/build" },
    ],
    ["never shares a checkout", "check", ["slot-0", "wt-a"], roomy, { busy: "this checkout" }],
    ["waits for build", "check", ["build", "wt-b"], roomy, { busy: "build" }],
    ["builds alone", "build", [], none, { join: "build" }],
    ["holds a build for a slot", "build", ["slot-1", "wt-b"], roomy, { busy: "test/check" }],
    ["holds setup for an older test", "setup", ["test"], roomy, { busy: "test/check" }],
  ] as const)("%s", (_, kind, active, reading, expected) => {
    const jobs = new Set<string>(active);
    const claimRamp = () => !jobs.has("ramp");
    expect(admit(kind, "wt-a", jobs, () => reading, claimRamp)).toEqual(expected);
  });

  it("keeps waiting until 10 minutes have passed", async () => {
    let now = 0;
    using _now = vi.spyOn(performance, "now").mockImplementation(() => now);
    using _stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const attempts = [1, 599_999, 600_000];

    await expect(
      waitForAdmission(() => {
        now = attempts.shift() ?? Number.NaN;
        return "memory";
      }),
    ).rejects.toThrow("JeonGu workload still busy after 10 minutes (memory).");
    expect(attempts).toEqual([]);
  });
});

describe("shouldCheckMarketing", () => {
  const root = NodePath.resolve("checkout");

  it.each([
    [],
    ["--fix"],
    ["."],
    [""],
    ["packages/"],
    ["../other/file.ts"],
    ["package.json"],
    ["apps/marketing/src/pages/index.astro"],
    ["apps\\docs"],
    ["packages/shared/src/path.ts"],
    ["apps/server/src/bin.ts", "vite.config.ts"],
    ["--", "tsconfig.json"],
  ])("runs for %j", (...args) => {
    expect(shouldCheckMarketing(args, root)).toBe(true);
  });

  it.each([
    ["apps/server/src/bin.ts"],
    ["--fix", "apps/web/src", "scripts/lib/windows-workload.ts"],
    ["--", "packages/contracts/src/index.ts"],
    ["--no-lint", "--", "-odd/file.ts"],
    ["packages/shared-extra/src/index.ts"],
    [NodePath.join(root, "apps", "desktop", "src", "main.ts")],
  ])("skips for %j", (...args) => {
    expect(shouldCheckMarketing(args, root)).toBe(false);
  });

  it("resolves paths from the working directory", () => {
    const cwd = NodePath.join(root, "apps", "server");
    expect(shouldCheckMarketing(["src/bin.ts"], root, cwd)).toBe(false);
    expect(shouldCheckMarketing(["../marketing/src"], root, cwd)).toBe(true);
  });
});
