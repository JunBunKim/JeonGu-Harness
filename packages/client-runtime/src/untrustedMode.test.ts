import { expect, it } from "vite-plus/test";

import { untrustedModeRepositoryName, untrustedModeSections } from "./untrustedMode.ts";

it.each([
  ["/home/me/acme-site", "acme-site"],
  ["C:\\Users\\me\\acme-site", "acme-site"],
  ["C:\\Users\\me/acme-site\\", "acme-site"],
  ["/", "/"],
  ["C:\\", "C:\\"],
])("names the repository at %s", (repositoryPath, name) => {
  expect(untrustedModeRepositoryName({ repositoryPath })).toBe(name);
});

it("lists only connected untrusted environments and names them when the scope is ambiguous", () => {
  const untrustedMode = { repositoryPath: "/repo", worktreeSubmodulesLocked: "none" } as const;
  const environment = (environmentId: string, label: string, phase = "connected") => ({
    environmentId,
    label,
    displayUrl: `https://${environmentId}.example`,
    connection: { phase },
    serverConfig: { untrustedMode },
  });
  const desk = environment("desk", "Desk");
  const offline = environment("offline", "Offline", "offline");
  const normal = { ...environment("normal", "Normal"), serverConfig: {} };
  const connecting = { ...environment("connecting", "Connecting"), serverConfig: null };

  expect(untrustedModeSections([normal, connecting, offline])).toEqual([]);
  expect(untrustedModeSections([desk])).toEqual([
    { environmentId: "desk", headingLabel: null, state: untrustedMode },
  ]);
  expect(untrustedModeSections([desk, normal, offline])).toEqual([
    { environmentId: "desk", headingLabel: "Desk", state: untrustedMode },
  ]);
  expect(untrustedModeSections([desk], [desk, environment("other", "Desk")])).toEqual([
    { environmentId: "desk", headingLabel: "Desk · desk.example", state: untrustedMode },
  ]);
});
