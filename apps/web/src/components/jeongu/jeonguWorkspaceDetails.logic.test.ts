import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderUsageLimits } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { describe, expect, it } from "vite-plus/test";

import {
  resolveQuotaAccount,
  workspaceLocks,
  type QuotaPreference,
  type WorkspaceAccess,
} from "./jeonguWorkspaceDetails.logic";

const checkedAt = "2026-12-26T12:00:00.000Z";
const readable: ServerProviderUsageLimits = {
  checkedAt,
  windows: [{ id: "five_hour", kind: "session", label: "Session", usedPercent: 40 }],
};
const unsupported: ServerProviderUsageLimits = {
  checkedAt,
  windows: [],
  unavailable: { reason: "unsupported" },
};
const provider = (
  id: string,
  usageLimits: ServerProviderUsageLimits | undefined,
  overrides: Partial<ServerProvider> = {},
): ServerProvider => ({
  instanceId: ProviderInstanceId.make(id),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt,
  models: [],
  slashCommands: [],
  skills: [],
  ...(usageLimits ? { usageLimits } : {}),
  ...overrides,
});

describe("workspaceLocks", () => {
  const open: WorkspaceAccess = {
    status: "resolved",
    connected: true,
    historical: false,
    canWriteSourceControl: true,
    canWriteSettings: true,
  };

  it("locks every checkout change unless one connected, current, authorized checkout is in use", () => {
    const cases: ReadonlyArray<readonly [Partial<WorkspaceAccess>, RegExp | null, RegExp | null]> =
      [
        [{}, null, null],
        [{ status: "choose" }, /choose a computer/i, /choose a computer/i],
        [{ status: "disconnected" }, /offline/i, /offline/i],
        [{ connected: false }, /offline/i, /offline/i],
        [{ historical: true }, /earlier thread/i, /earlier thread/i],
        [{ canWriteSourceControl: false }, /source control/i, null],
        [{ canWriteSettings: false }, null, /project scripts/i],
      ];
    for (const [access, sourceControl, scripts] of cases) {
      const locks = workspaceLocks({ ...open, ...access });
      for (const [reason, expected] of [
        [locks.sourceControl, sourceControl],
        [locks.scripts, scripts],
      ] as const)
        if (expected === null) expect(reason, JSON.stringify(access)).toBeNull();
        else expect(reason, JSON.stringify(access)).toMatch(expected);
    }
  });
});

describe("resolveQuotaAccount", () => {
  it("shows the asked-for account, then the first connected one with limits, then none", () => {
    const signedOut = provider("signed-out", readable, { auth: { status: "unauthenticated" } });
    const off = provider("off", readable, { enabled: false });
    const metered = [provider("first", readable), provider("second", readable)];
    const all = [signedOut, off, provider("no-limits", unsupported), ...metered];
    const thread = { instanceId: "second", model: "gpt-thread" };
    const bot = { instanceId: "first", model: "gpt-bot" };
    const cases: ReadonlyArray<
      readonly [
        string,
        readonly ServerProvider[],
        readonly QuotaPreference[],
        string | null,
        readonly [string, string | null] | null,
      ]
    > = [
      ["specialist: inspected thread", all, [thread, bot], null, ["second", "gpt-thread"]],
      ["specialist: no thread yet", all, [null, bot], null, ["first", "gpt-bot"]],
      [
        "team room: lead bot's account is signed out",
        all,
        [{ instanceId: "signed-out", model: "x" }],
        null,
        ["first", null],
      ],
      [
        "team room: lead bot has no limits",
        all,
        [{ instanceId: "no-limits", model: "x" }],
        null,
        ["first", null],
      ],
      ["/bots", all, [], null, ["first", null]],
      ["picked in the switcher", all, [bot], "second", ["second", null]],
      ["picked account went away", all, [bot], "off", ["first", "gpt-bot"]],
      ["none qualifies", all.slice(0, 3), [bot], null, null],
    ];
    for (const [name, providers, preferred, picked, expected] of cases) {
      const { accounts, selected } = resolveQuotaAccount({
        providers,
        sources: [],
        now: Date.parse(checkedAt),
        preferred,
        picked,
      });
      expect(selected && [selected.provider.instanceId, selected.model], name).toEqual(expected);
      expect(
        accounts.map((account) => account.instanceId),
        name,
      ).toEqual(expected ? ["first", "second"] : []);
    }
  });
});
