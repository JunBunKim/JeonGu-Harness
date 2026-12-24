// oxlint-disable effecttsgo/node-builtin-import -- tests the Windows bootstrap memory policy against temp directories
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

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
