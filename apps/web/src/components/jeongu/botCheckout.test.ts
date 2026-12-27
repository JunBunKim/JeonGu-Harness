import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Atom from "effect/reactivity/Atom";
import { describe, expect, it, vi } from "vite-plus/test";

import * as settings from "../../hooks/useSettings";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import * as entities from "../../state/entities";
import { environmentSummaries } from "../../state/presentation";
import { environmentProjects } from "../../state/projects";
import type { Project } from "../../types";
import {
  captureBotCheckout,
  captureCandidateBotCheckout,
  isCapturedBotCheckoutSame,
  isCapturedBotCheckoutUsable,
} from "./botCheckout";

const STUDIO = EnvironmentId.make("studio");
const LAPTOP = EnvironmentId.make("laptop");
const A = "github.com/acme/a";
const B = "github.com/acme/b";

const checkoutOf = (canonicalKey: string, environmentId: EnvironmentId): Project => ({
  id: ProjectId.make(canonicalKey),
  environmentId,
  title: canonicalKey,
  workspaceRoot: `/${environmentId}/site`,
  repositoryIdentity: {
    canonicalKey,
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: `https://${canonicalKey}.git`,
    },
  },
  defaultModelSelection: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  scripts: [],
});
const refOf = (project: Project) => scopeProjectRef(project.environmentId, project.id);
const aOnStudio = checkoutOf(A, STUDIO);
const aOnLaptop = checkoutOf(A, LAPTOP);
const bOnLaptop = { ...checkoutOf(B, LAPTOP), workspaceRoot: "/laptop/b" };

const opened = {
  projects: [aOnStudio, aOnLaptop, bOnLaptop] as ReadonlyArray<Project>,
  connected: [STUDIO, LAPTOP] as ReadonlyArray<EnvironmentId>,
  overrides: {} as Record<string, "separate">,
};

/** Both computers connected with every project loaded. `change` is what happens while a menu is open. */
function openComputers() {
  const stack = new DisposableStack();
  let now = opened;
  const atoms: ReadonlyArray<readonly [Atom.Atom<unknown>, () => unknown]> = [
    [environmentProjects.projectsAtom, () => now.projects],
    [environmentSummaries.connectedEnvironmentIdsAtom, () => now.connected],
  ];
  for (const [atom, value] of atoms) {
    const read = vi.spyOn(atom, "read").mockImplementation(value);
    appAtomRegistry.refresh(atom);
    stack.defer(() => {
      read.mockRestore();
      appAtomRegistry.refresh(atom);
    });
  }
  stack.use(
    vi
      .spyOn(entities, "readProject")
      .mockImplementation(
        (ref) =>
          now.projects.find(
            (p) => p.environmentId === ref.environmentId && p.id === ref.projectId,
          ) ?? null,
      ),
  );
  stack.use(
    vi.spyOn(settings, "getClientSettings").mockImplementation(() => ({
      ...DEFAULT_CLIENT_SETTINGS,
      sidebarProjectGroupingOverrides: now.overrides,
    })),
  );
  const change = (next: Partial<typeof opened>) => {
    now = { ...now, ...next };
    for (const [atom] of atoms) appAtomRegistry.refresh(atom);
  };
  return Object.assign(stack, { change });
}

const withStudio = (change: Partial<Project>) => ({
  projects: [{ ...aOnStudio, ...change }, aOnLaptop, bOnLaptop],
});

describe("a Bot checkout captured before a menu, dialog or command", () => {
  it.each([
    {
      after: "its folder is respelled",
      change: withStudio({ workspaceRoot: "/studio/site/" }),
      usable: true,
      same: true,
    },
    {
      after: "its folder moves",
      change: withStudio({ workspaceRoot: "/studio/new" }),
      usable: false,
      same: false,
    },
    {
      after: "its project is archived",
      change: withStudio({ archivedAt: "x" }),
      usable: false,
      same: false,
    },
    {
      after: "its computer disconnects",
      change: { connected: [LAPTOP] },
      usable: false,
      same: true,
    },
    {
      after: "its folder is ungrouped from the project",
      change: { overrides: { "studio:/studio/site": "separate" as const } },
      usable: false,
      same: false,
    },
  ])("is usable: $usable, the same: $same once $after", ({ change, usable, same }) => {
    using computers = openComputers();
    const captured = captureBotCheckout(A, refOf(aOnStudio));
    expect(isCapturedBotCheckoutUsable(captured)).toBe(true);
    computers.change(change);
    expect(isCapturedBotCheckoutUsable(captured)).toBe(usable);
    expect(isCapturedBotCheckoutSame(captured)).toBe(same);
  });

  it("is never usable for another project's checkout", () => {
    using _computers = openComputers();
    const captured = captureBotCheckout(A, refOf(bOnLaptop));
    expect(captured.inScopeAtCapture).toBe(false);
    expect(isCapturedBotCheckoutUsable(captured)).toBe(false);
    expect(captured.page.params).toEqual({ projectKey: A });
  });

  it("moves on only to checkouts of its project that are still where they were", () => {
    using computers = openComputers();
    const captured = captureBotCheckout(A, refOf(aOnStudio));
    const canMoveOnTo = (project: Project) =>
      isCapturedBotCheckoutUsable(captureCandidateBotCheckout(captured, refOf(project)));
    expect([aOnLaptop, bOnLaptop].map(canMoveOnTo)).toEqual([true, false]);
    computers.change({
      projects: [aOnStudio, { ...aOnLaptop, workspaceRoot: "/laptop/new" }, bOnLaptop],
    });
    expect([aOnStudio, aOnLaptop].map(canMoveOnTo)).toEqual([true, false]);
  });
});
