// oxlint-disable effecttsgo/node-builtin-import -- Drives scripts/jeongu-update.ps1 against disposable temp fixtures.
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterAll, describe, expect, it } from "vite-plus/test";

const SCRIPT = NodePath.resolve(import.meta.dirname, "jeongu-update.ps1");
const CMD_WRAPPER = NodePath.resolve(import.meta.dirname, "update-jeongu.cmd");
const sha256 = (data: Buffer | string) =>
  NodeCrypto.createHash("sha256").update(data).digest("hex");
const backupDirs = (dir: string) =>
  NodeFS.readdirSync(dir)
    .filter((name) => name.startsWith("jeongu-backup-"))
    .sort();

function writeFile(filePath: string, content: string) {
  NodeFS.mkdirSync(NodePath.dirname(filePath), { recursive: true });
  NodeFS.writeFileSync(filePath, content, "utf8");
  return sha256(content);
}

function invoke(opts: Record<string, string | boolean | undefined>) {
  const args = ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", SCRIPT];
  for (const [k, v] of Object.entries(opts)) {
    if (v === undefined || v === false) continue;
    args.push(`-${k}`);
    if (typeof v === "string") args.push(v);
  }
  const res = NodeChildProcess.spawnSync("powershell.exe", args, { encoding: "utf8" });
  return { code: res.status, output: `${res.stdout}${res.stderr}` };
}

const OLD = "0.1.17-nightly.20261217.6386";
const NEW = "0.1.17-nightly.20261218.6400";
const installerName = (version: string) => `JeonGu-${version}-x64.exe`;
const installedVersion = (exe: string) =>
  NodeChildProcess.spawnSync(
    "powershell.exe",
    ["-NoProfile", "-Command", `(Get-Item -LiteralPath '${exe}').VersionInfo.FileVersion`],
    { encoding: "utf8" },
  ).stdout.trim();

let appStubs: string | undefined;
/** Folder of small programs, each reporting one version the way an installed JeonGu.exe does. */
function appStubDir() {
  if (appStubs !== undefined) return appStubs;
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "jeongu-app-"));
  const build = [OLD, NEW]
    .map(
      (version, index) =>
        `Add-Type -TypeDefinition '[assembly: System.Reflection.AssemblyFileVersion("${version}")] public static class P${index} { public static void Main() {} }' -OutputAssembly '${NodePath.join(dir, installerName(version))}' -OutputType ConsoleApplication -IgnoreWarnings 3>$null`,
    )
    .join("; ");
  const res = NodeChildProcess.spawnSync("powershell.exe", ["-NoProfile", "-Command", build], {
    encoding: "utf8",
  });
  expect(res.status, `${res.stdout}${res.stderr}`).toBe(0);
  appStubs = dir;
  return dir;
}
afterAll(() => {
  if (appStubs !== undefined) NodeFS.rmSync(appStubs, { recursive: true, force: true });
});

function makeFixture() {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "jeongu-upd-"));
  const p = (rel: string) => NodePath.join(root, rel);
  for (const d of ["profile", "backups", "install", "release", "archive"]) {
    NodeFS.mkdirSync(p(d), { recursive: true });
  }
  const dbHash = writeFile(p("profile/userdata/statev2.sqlite"), "sqlite-v1");
  const cfgHash = writeFile(p("profile/userdata/settings.json"), '{"v":1}');
  writeFile(p("profile/userdata/secrets/token.txt"), "do-not-copy");
  // A running server leaves its own side files, which must not trip the backup's WAL check.
  writeFile(p("profile/userdata/caches/run-diagnostics.sqlite"), "trace-details");
  writeFile(p("profile/userdata/caches/run-diagnostics.sqlite-wal"), "trace-details-wal");
  const runnerLog = p("runner.log");
  const runner = p("fake-installer.cmd");
  const stubs = appStubDir();
  // Installs the program that reports the version in the installer's name.
  writeFile(
    runner,
    `@echo off\r\necho %~1^|%~2>>"${runnerLog}"\r\ncopy /y "${stubs}\\%~nx1" "%~2\\JeonGu.exe" >nul\r\nexit /b %errorlevel%\r\n`,
  );
  const putApp = (version: string) =>
    NodeFS.copyFileSync(NodePath.join(stubs, installerName(version)), p("install/JeonGu.exe"));
  putApp(OLD);
  const exe = p(`release/${installerName(NEW)}`);
  const exeHash = writeFile(exe, "jeongu-installer-6400");
  const receipt = p("wsb-receipt.txt");
  writeFile(
    receipt,
    `JEONGU_INSTALLER_SHA256=${exeHash}\r\nOVERALL_PASS=True\r\nWSB_CLEAN_EXIT=True\r\n`,
  );
  const dirs = {
    ProfileDir: p("profile"),
    BackupRoot: p("backups"),
    InstallDir: p("install"),
    ReleaseDir: p("release"),
    ArchiveRoot: p("archive"),
  };
  const update = (extra: Record<string, string | boolean | undefined> = {}) =>
    invoke({
      ...dirs,
      InstallerPath: exe,
      ReceiptPath: receipt,
      InstallerRunner: runner,
      ...extra,
    });
  const archive = (stamp: string, extra: Record<string, string | boolean | undefined> = {}) =>
    invoke({ ...dirs, ArchiveOnly: true, RunStamp: stamp, ...extra });
  const rollback = (dir: string, stamp: string, extra: Record<string, string | boolean> = {}) =>
    invoke({
      Rollback: dir,
      ProfileDir: p("profile"),
      BackupRoot: p("backups"),
      InstallDir: p("install"),
      ArchiveRoot: p("archive"),
      InstallerRunner: runner,
      RunStamp: stamp,
      ...extra,
    });
  const seedBkp = (
    name: string,
    createdUtc: string,
    body: string,
    relativePaths = ["userdata/settings.json"],
  ) => {
    const dir = p(`backups/${name}`);
    const hash = writeFile(NodePath.join(dir, "userdata/settings.json"), body);
    const mf = {
      schema: "jeongu-update/backup-manifest@1",
      createdUtc,
      previousVersion: OLD,
      files: relativePaths.map((relativePath) => ({
        relativePath,
        bytes: Buffer.byteLength(body),
        sha256: hash,
      })),
    };
    writeFile(NodePath.join(dir, "MANIFEST.json"), JSON.stringify(mf));
    return dir;
  };
  const exists = (rel: string) => NodeFS.existsSync(p(rel));
  const fileSha = (rel: string) => sha256(NodeFS.readFileSync(p(rel)));
  return {
    root,
    p,
    exists,
    fileSha,
    runnerLog,
    exe,
    exeHash,
    dbHash,
    cfgHash,
    update,
    archive,
    rollback,
    seedBkp,
    putApp,
    appVersion: () => installedVersion(p("install/JeonGu.exe")),
    installs: () =>
      NodeFS.existsSync(runnerLog)
        ? NodeFS.readFileSync(runnerLog, "utf8").trim().split(/\r?\n/).length
        : 0,
  };
}

describe.skipIf(HostProcess.Platform.defaultValue() !== "win32")(
  "scripts/jeongu-update.ps1",
  () => {
    it("fails closed on missing exe, bad receipt, hash mismatch, or live .t3 target", () => {
      const fx = makeFixture();
      try {
        const missing = fx.update({ InstallerPath: fx.p("release/missing.exe") });
        expect(missing.code).not.toBe(0);
        expect(missing.output).toMatch(/installer not found/i);

        const badRec = fx.p("bad-receipt.txt");
        writeFile(
          badRec,
          `JEONGU_INSTALLER_SHA256=${fx.exeHash}\r\nOVERALL_PASS=False\r\nWSB_CLEAN_EXIT=True\r\n`,
        );
        const badRes = fx.update({ ReceiptPath: badRec });
        expect(badRes.code).not.toBe(0);
        expect(badRes.output).toMatch(/OVERALL_PASS=True/i);

        const mismatch = fx.p("mismatch.txt");
        writeFile(
          mismatch,
          `JEONGU_INSTALLER_SHA256=${"0".repeat(64)}\r\nOVERALL_PASS=True\r\nWSB_CLEAN_EXIT=True\r\n`,
        );
        const misRes = fx.update({ ReceiptPath: mismatch });
        expect(misRes.code).not.toBe(0);
        expect(misRes.output).toMatch(/sha-?256 mismatch/i);

        const liveT3 = fx.update({
          ProfileDir: NodePath.join(NodeOS.homedir(), ".t3"),
          WhatIf: true,
        });
        expect(liveT3.code).not.toBe(0);
        expect(liveT3.output).toMatch(/refus.*live T3/i);
        expect(backupDirs(fx.p("backups"))).toEqual([]);
        expect(NodeFS.existsSync(fx.runnerLog)).toBe(false);
        expect(NodeFS.readFileSync(fx.p("backups/last-update.log"), "utf8")).toMatch(
          /ERROR:.*sha-?256 mismatch/i,
        );
      } finally {
        NodeFS.rmSync(fx.root, { recursive: true, force: true });
      }
    });

    it("supports -WhatIf dry-run with zero filesystem mutations", () => {
      const fx = makeFixture();
      try {
        fx.seedBkp("jeongu-backup-20261215T010000Z", "2026-12-15T01:00:00Z", '{"v":0}');
        fx.seedBkp("jeongu-backup-20261216T010000Z", "2026-12-16T01:00:00Z", '{"v":1}');
        writeFile(fx.p("release/JeonGu-0.1.17-nightly.20261214.6195-x64.exe"), "old-1");
        writeFile(fx.p("release/JeonGu-0.1.17-nightly.20261217.6386-x64.exe"), "old-2");
        const res = fx.update({ WhatIf: true });
        expect(res.code, res.output).toBe(0);
        expect(res.output).toContain("DRY_RUN=True");
        expect(NodeFS.readdirSync(fx.p("backups"))).toHaveLength(2);
        expect(NodeFS.readdirSync(fx.p("release"))).toHaveLength(3);
        expect(NodeFS.readdirSync(fx.p("archive"))).toEqual([]);
        expect(NodeFS.existsSync(fx.runnerLog)).toBe(false);
      } finally {
        NodeFS.rmSync(fx.root, { recursive: true, force: true });
      }
    });

    it("backs up profile with MANIFEST.json, installs, archives keep-last-2, and rolls back cleanly", () => {
      const fx = makeFixture();
      try {
        fx.seedBkp("jeongu-backup-20261215T010000Z", "2026-12-15T01:00:00Z", '{"v":0}');
        fx.seedBkp("jeongu-backup-20261216T010000Z", "2026-12-16T01:00:00Z", '{"v":1}');
        writeFile(fx.p("release/JeonGu-0.1.17-nightly.20261214.6195-x64.exe"), "old-6195");
        writeFile(fx.p("release/JeonGu-0.1.17-nightly.20261214.6195-x64.exe.blockmap"), "map-6195");
        writeFile(fx.p("release/JeonGu-0.1.17-nightly.20261217.6386-x64.exe"), "old-6386");

        const upd = fx.update({ RunStamp: "20261218T120000Z" });
        expect(upd.code, upd.output).toBe(0);
        expect(NodeFS.readFileSync(fx.runnerLog, "utf8")).toContain(`${fx.exe}|${fx.p("install")}`);

        const bkp = fx.p("backups/jeongu-backup-20261218T120000Z");
        const mf = JSON.parse(NodeFS.readFileSync(NodePath.join(bkp, "MANIFEST.json"), "utf8"));
        expect(mf.files.map((f: { relativePath: string }) => f.relativePath)).toEqual([
          "userdata/settings.json",
          "userdata/statev2.sqlite",
        ]);
        expect(mf.files[1].sha256).toBe(fx.dbHash);
        expect(NodeFS.existsSync(NodePath.join(bkp, "userdata/secrets/token.txt"))).toBe(false);

        expect(backupDirs(fx.p("backups"))).toEqual([
          "jeongu-backup-20261216T010000Z",
          "jeongu-backup-20261218T120000Z",
        ]);
        expect(NodeFS.readFileSync(fx.p("backups/last-update.log"), "utf8")).toContain(
          "UPDATE_OK=True",
        );
        expect(NodeFS.readdirSync(fx.p("release")).sort()).toEqual([
          "JeonGu-0.1.17-nightly.20261217.6386-x64.exe",
          "JeonGu-0.1.17-nightly.20261218.6400-x64.exe",
        ]);
        const batch = "archive/2026-12-18-jeongu-retention-20261218T120000Z";
        expect(fx.exists(`${batch}/MANIFEST.json`)).toBe(true);
        expect(
          fx.exists(`${batch}/profile-backups/jeongu-backup-20261215T010000Z/MANIFEST.json`),
        ).toBe(true);
        expect(fx.exists(`${batch}/releases/JeonGu-0.1.17-nightly.20261214.6195-x64.exe`)).toBe(
          true,
        );
        expect(
          fx.exists(`${batch}/releases/JeonGu-0.1.17-nightly.20261214.6195-x64.exe.blockmap`),
        ).toBe(true);

        const idem = fx.archive("20261218T120100Z");
        expect(idem.code, idem.output).toBe(0);
        expect(idem.output).toContain("ARCHIVE_MOVED=0");

        writeFile(fx.p("profile/userdata/statev2.sqlite"), "sqlite-v2-broken");
        writeFile(fx.p("profile/userdata/statev2.sqlite-wal"), "stale-wal");
        writeFile(fx.p("profile/userdata/statev2.sqlite-shm"), "stale-shm");
        writeFile(fx.p("profile/userdata/settings.json"), '{"v":2}');

        const rb = fx.rollback(bkp, "20261218T120500Z");
        expect(rb.code, rb.output).toBe(0);
        expect(fx.fileSha("profile/userdata/statev2.sqlite")).toBe(fx.dbHash);
        expect(fx.fileSha("profile/userdata/settings.json")).toBe(fx.cfgHash);
        expect(fx.exists("profile/userdata/statev2.sqlite-wal")).toBe(false);
        expect(fx.exists("profile/userdata/caches/run-diagnostics.sqlite")).toBe(true);
        const preRb = "archive/2026-12-18-jeongu-pre-rollback-20261218T120500Z";
        expect(fx.exists(`${preRb}/userdata/statev2.sqlite-wal`)).toBe(true);
        expect(fx.exists(`${preRb}/MANIFEST.json`)).toBe(true);
      } finally {
        NodeFS.rmSync(fx.root, { recursive: true, force: true });
      }
    });

    it("refuses unavailable/colliding archive, installer failure, and corrupt rollback without deletions", () => {
      const fx = makeFixture();
      try {
        const b1 = fx.seedBkp("jeongu-backup-20261215T010000Z", "2026-12-15T01:00:00Z", '{"v":0}');
        fx.seedBkp("jeongu-backup-20261216T010000Z", "2026-12-16T01:00:00Z", '{"v":1}');
        fx.seedBkp("jeongu-backup-20261217T010000Z", "2026-12-17T01:00:00Z", '{"v":2}');

        const noArch = fx.archive("20261218T121000Z", { ArchiveRoot: fx.p("no-archive") });
        expect(noArch.code).not.toBe(0);
        expect(noArch.output).toMatch(/archive root unavailable/i);
        expect(backupDirs(fx.p("backups"))).toHaveLength(3);

        NodeFS.mkdirSync(fx.p("archive/2026-12-18-jeongu-retention-20261218T121000Z"), {
          recursive: true,
        });
        const collide = fx.archive("20261218T121000Z");
        expect(collide.code).not.toBe(0);
        expect(collide.output).toMatch(/already exists/i);
        expect(backupDirs(fx.p("backups"))).toHaveLength(3);

        const failRunner = fx.p("fail-installer.cmd");
        writeFile(failRunner, "@echo off\r\nexit /b 17\r\n");
        const failed = fx.update({ InstallerRunner: failRunner, RunStamp: "20261218T121200Z" });
        expect(failed.code).not.toBe(0);
        expect(failed.output).toMatch(/exited with code 17[\s\S]*-Rollback/i);
        expect(fx.exists("backups/jeongu-backup-20261218T121200Z/MANIFEST.json")).toBe(true);

        writeFile(NodePath.join(b1, "userdata/settings.json"), '{"tampered":true}');
        const corrupt = fx.rollback(b1, "20261218T121100Z");
        expect(corrupt.code).not.toBe(0);
        expect(corrupt.output).toMatch(/sha-?256 mismatch/i);
        expect(fx.fileSha("profile/userdata/settings.json")).toBe(fx.cfgHash);
        expect(NodeFS.readFileSync(SCRIPT, "utf8")).not.toMatch(/\b(Remove-Item|::Delete\s*\()/i);
      } finally {
        NodeFS.rmSync(fx.root, { recursive: true, force: true });
      }
    });

    it("auto-discovers matching WSB receipt via update-jeongu.cmd and fails closed when none matches", () => {
      const fx = makeFixture();
      try {
        const recDir = fx.p("receipts");
        writeFile(
          NodePath.join(recDir, "WSB-SMOKE-RECEIPT-FAILED.txt"),
          `JEONGU_INSTALLER_SHA256=${fx.exeHash}\r\nOVERALL_PASS=False\r\nWSB_CLEAN_EXIT=True\r\n`,
        );
        writeFile(
          NodePath.join(recDir, "WSB-SMOKE-RECEIPT-OTHER.txt"),
          `JEONGU_INSTALLER_SHA256=${"a".repeat(64)}\r\nOVERALL_PASS=True\r\nWSB_CLEAN_EXIT=True\r\n`,
        );

        const noMatch = NodeChildProcess.spawnSync(
          "cmd.exe",
          [
            "/c",
            CMD_WRAPPER,
            "-ProfileDir",
            fx.p("profile"),
            "-BackupRoot",
            fx.p("backups"),
            "-InstallDir",
            fx.p("install"),
            "-ReleaseDir",
            fx.p("release"),
            "-ArchiveRoot",
            fx.p("archive"),
            "-ReceiptDir",
            recDir,
            "-InstallerRunner",
            fx.p("fake-installer.cmd"),
            "-RunStamp",
            "20261219T010000Z",
          ],
          { encoding: "utf8", env: { ...process.env, JEONGU_UPDATE_NO_PAUSE: "1" } },
        );
        expect(noMatch.status).not.toBe(0);
        expect(`${noMatch.stdout}${noMatch.stderr}`).toMatch(
          /No passing WSB verification receipt/i,
        );
        expect(NodeFS.readFileSync(fx.p("backups/last-update.log"), "utf8")).toMatch(
          /No passing WSB verification receipt/i,
        );

        const goodReceipt = NodePath.join(recDir, "WSB-SMOKE-RECEIPT-CUT6.txt");
        writeFile(
          goodReceipt,
          `JEONGU_INSTALLER_SHA256=${fx.exeHash}\r\nOVERALL_PASS=True\r\nWSB_CLEAN_EXIT=True\r\n`,
        );
        const ok = NodeChildProcess.spawnSync(
          "cmd.exe",
          [
            "/c",
            CMD_WRAPPER,
            "-ProfileDir",
            fx.p("profile"),
            "-BackupRoot",
            fx.p("backups"),
            "-InstallDir",
            fx.p("install"),
            "-ReleaseDir",
            fx.p("release"),
            "-ArchiveRoot",
            fx.p("archive"),
            "-ReceiptDir",
            recDir,
            "-InstallerRunner",
            fx.p("fake-installer.cmd"),
            "-RunStamp",
            "20261219T010500Z",
          ],
          { encoding: "utf8", env: { ...process.env, JEONGU_UPDATE_NO_PAUSE: "1" } },
        );
        const okOut = `${ok.stdout}${ok.stderr}`;
        expect(ok.status, okOut).toBe(0);
        expect(okOut).toContain(`RECEIPT_PATH=${goodReceipt}`);
        expect(okOut).toContain("UPDATE_OK=True");
        expect(NodeFS.readFileSync(fx.p("backups/last-update.log"), "utf8")).toContain(
          "UPDATE_OK=True",
        );
      } finally {
        NodeFS.rmSync(fx.root, { recursive: true, force: true });
      }
    });

    it("backs up projects/ but rollback restores only the rest of the profile", () => {
      const fx = makeFixture();
      const setHidden = (filePath: string, flag: "+h" | "-h") => {
        const res = NodeChildProcess.spawnSync("attrib.exe", [flag, filePath], {
          encoding: "utf8",
        });
        expect(res.status, `${res.stdout}${res.stderr}`).toBe(0);
      };
      const editHidden = (filePath: string, content: string) => {
        setHidden(filePath, "-h");
        writeFile(filePath, content);
        setHidden(filePath, "+h");
      };
      try {
        const gitPath = fx.p("profile/projects/demo/.git");
        const markerPath = fx.p("profile/userdata/.marker");
        const hashes: Record<string, string> = {
          "projects/demo/.git": writeFile(gitPath, "gitdir: ../real.git\n"),
          "projects/demo/notes.md": writeFile(fx.p("profile/projects/demo/notes.md"), "old notes"),
          "projects/demo/removed.md": writeFile(fx.p("profile/projects/demo/removed.md"), "old"),
          "userdata/.marker": writeFile(markerPath, "marker-v1"),
          "userdata/settings.json": fx.cfgHash,
          "userdata/statev2.sqlite": fx.dbHash,
        };
        setHidden(gitPath, "+h");
        setHidden(markerPath, "+h");
        writeFile(fx.p(`release/${installerName(OLD)}`), "jeongu-installer-6386");

        const upd = fx.update({ RunStamp: "20261230T052000Z" });
        expect(upd.code, upd.output).toBe(0);
        const bkpRel = "backups/jeongu-backup-20261230T052000Z";
        const mf = JSON.parse(NodeFS.readFileSync(fx.p(`${bkpRel}/MANIFEST.json`), "utf8"));
        expect(
          Object.fromEntries(
            mf.files.map((f: { relativePath: string; sha256: string }) => [
              f.relativePath,
              f.sha256,
            ]),
          ),
        ).toEqual(hashes);
        for (const [rel, hash] of Object.entries(hashes)) {
          expect(fx.fileSha(`${bkpRel}/${rel}`)).toBe(hash);
        }

        editHidden(gitPath, "gitdir: ../changed.git\n");
        editHidden(markerPath, "marker-v2");
        writeFile(fx.p("profile/projects/demo/notes.md"), "new notes");
        writeFile(fx.p("profile/projects/demo/added.md"), "added");
        NodeFS.rmSync(fx.p("profile/projects/demo/removed.md"));
        writeFile(fx.p("outside/keep.md"), "outside");
        NodeFS.symlinkSync(fx.p("outside"), fx.p("profile/projects/linked"), "junction");
        const expectProjectsUntouched = () => {
          const read = (rel: string) =>
            NodeFS.readFileSync(fx.p(`profile/projects/${rel}`), "utf8");
          expect(read("demo/.git")).toBe("gitdir: ../changed.git\n");
          expect(read("demo/notes.md")).toBe("new notes");
          expect(read("linked/keep.md")).toBe("outside");
          expect(NodeFS.readdirSync(fx.p("profile/projects")).sort()).toEqual(["demo", "linked"]);
          expect(NodeFS.readdirSync(fx.p("profile/projects/demo")).sort()).toEqual([
            ".git",
            "added.md",
            "notes.md",
          ]);
        };

        const rb = fx.rollback(fx.p(bkpRel), "20261230T052500Z");
        expect(rb.code, rb.output).toBe(0);
        expectProjectsUntouched();
        expect(rb.output).toContain("ROLLBACK_FILES=3");
        expect(rb.output).toContain("ROLLBACK_SKIPPED_PROJECTS=3");
        expect(fx.fileSha("profile/userdata/.marker")).toBe(hashes["userdata/.marker"]);
        const preRb = "archive/2026-12-30-jeongu-pre-rollback-20261230T052500Z";
        expect(fx.exists(`${preRb}/userdata/.marker`)).toBe(true);
        expect(fx.exists(`${preRb}/projects`)).toBe(false);

        // None of these project entries exist in the backup folder, so checking one would fail.
        const seeded = fx.seedBkp("jeongu-backup-seeded", "2026-12-29T01:00:00Z", '{"v":0}', [
          "projects/linked",
          "PROJECTS\\demo\\notes.md",
          "./projects/demo/notes.md",
          "projects./demo/notes.md",
          "userdata/settings.json",
        ]);
        const dry = fx.rollback(seeded, "20261230T052600Z", { WhatIf: true });
        expect(dry.code, dry.output).toBe(0);
        expect(dry.output).toContain("DRY_RUN_RESTORE_FILES=1");
        expect(dry.output).toContain("DRY_RUN_SKIPPED_PROJECTS=4");
        expect(fx.fileSha("profile/userdata/settings.json")).toBe(fx.cfgHash);
        expect(NodeFS.readdirSync(fx.p("archive"))).toHaveLength(1);
        expectProjectsUntouched();

        const seededRb = fx.rollback(seeded, "20261230T052600Z");
        expect(seededRb.code, seededRb.output).toBe(0);
        expect(seededRb.output).toContain("ROLLBACK_FILES=1");
        expect(seededRb.output).toContain("ROLLBACK_SKIPPED_PROJECTS=4");
        expect(NodeFS.readFileSync(fx.p("profile/userdata/settings.json"), "utf8")).toBe('{"v":0}');
        expectProjectsUntouched();
      } finally {
        NodeFS.rmSync(fx.root, { recursive: true, force: true });
      }
    });

    it("rolls the app back before its data, from the installer the update recorded", () => {
      const fx = makeFixture();
      try {
        // Release cuts keep their installer one folder down.
        const old = fx.p(`release/6386/${installerName(OLD)}`);
        const oldHash = writeFile(old, "jeongu-installer-6386");
        const upd = fx.update({ RunStamp: "20261231T010000Z" });
        expect(upd.code, upd.output).toBe(0);
        expect(upd.output).not.toMatch(/WARNING/);
        const bkp = fx.p("backups/jeongu-backup-20261231T010000Z");
        const mf = JSON.parse(NodeFS.readFileSync(NodePath.join(bkp, "MANIFEST.json"), "utf8"));
        expect([mf.previousVersion, mf.previousInstaller]).toEqual([
          OLD,
          { path: old, sha256: oldHash },
        ]);
        expect(fx.appVersion()).toBe(NEW);
        const migrated = writeFile(fx.p("profile/userdata/statev2.sqlite"), "sqlite-migrated");

        const dry = fx.rollback(bkp, "20261231T010100Z", { WhatIf: true });
        expect(dry.code, dry.output).toBe(0);
        expect(dry.output).toContain(`DRY_RUN_ROLLBACK_INSTALLER=${old}`);
        expect([fx.appVersion(), fx.fileSha("profile/userdata/statev2.sqlite")]).toEqual([
          NEW,
          migrated,
        ]);

        // An installer that fails, or leaves another version, must not reach the profile.
        writeFile(fx.p("fail.cmd"), "@echo off\r\nexit /b 17\r\n");
        writeFile(fx.p("noop.cmd"), "@echo off\r\nexit /b 0\r\n");
        for (const [runner, reason] of [
          ["fail.cmd", /exited with code 17[\s\S]*not\s+changed/i],
          ["noop.cmd", /still reports[\s\S]*not\s+changed/i],
        ] as const) {
          const res = fx.rollback(bkp, "20261231T010200Z", { InstallerRunner: fx.p(runner) });
          expect(res.code).not.toBe(0);
          expect(res.output).toMatch(reason);
          expect(fx.fileSha("profile/userdata/statev2.sqlite")).toBe(migrated);
          expect(NodeFS.readdirSync(fx.p("archive"))).toEqual([]);
        }

        const rb = fx.rollback(bkp, "20261231T010300Z");
        expect(rb.code, rb.output).toBe(0);
        expect(rb.output).toContain(`ROLLBACK_APP_VERSION=${OLD}`);
        expect(rb.output).toContain("ROLLBACK_FILES=2");
        expect([fx.appVersion(), fx.fileSha("profile/userdata/statev2.sqlite")]).toEqual([
          OLD,
          fx.dbHash,
        ]);

        // A restore cut off partway: the app is back, one file is half written and one is gone.
        writeFile(fx.p("profile/userdata/statev2.sqlite"), "sqli");
        NodeFS.rmSync(fx.p("profile/userdata/settings.json"));
        const installs = fx.installs();
        const again = fx.rollback(bkp, "20261231T010400Z");
        expect(again.code, again.output).toBe(0);
        expect(fx.installs()).toBe(installs);
        expect([
          fx.fileSha("profile/userdata/statev2.sqlite"),
          fx.fileSha("profile/userdata/settings.json"),
        ]).toEqual([fx.dbHash, fx.cfgHash]);
      } finally {
        NodeFS.rmSync(fx.root, { recursive: true, force: true });
      }
    });

    it("refuses a rollback whose earlier app cannot be proved, before changing anything", () => {
      const fx = makeFixture();
      try {
        const old = fx.p(`release/${installerName(OLD)}`);
        writeFile(old, "jeongu-installer-6386");
        const upd = fx.update({ RunStamp: "20261231T020000Z" });
        expect(upd.code, upd.output).toBe(0);
        const bkp = fx.p("backups/jeongu-backup-20261231T020000Z");
        const mfPath = NodePath.join(bkp, "MANIFEST.json");
        const mf = JSON.parse(NodeFS.readFileSync(mfPath, "utf8"));
        const before = fx.installs();
        const refuses = (reason: RegExp, extra: Record<string, string> = {}) => {
          const res = fx.rollback(bkp, "20261231T020100Z", extra);
          expect(res.code).not.toBe(0);
          expect(res.output).toMatch(reason);
          expect([fx.appVersion(), fx.installs()]).toEqual([NEW, before]);
          expect(fx.fileSha("profile/userdata/settings.json")).toBe(fx.cfgHash);
          expect(NodeFS.readdirSync(fx.p("archive"))).toEqual([]);
        };

        writeFile(old, "changed since the update");
        refuses(/SHA-256 mismatch/i);
        refuses(/expected JeonGu-.*6386-x64\.exe/i, { RollbackInstallerPath: fx.exe });
        NodeFS.renameSync(old, fx.p("moved.exe"));
        refuses(/installer not found/i);
        writeFile(mfPath, JSON.stringify({ ...mf, previousVersion: null }));
        refuses(/does not say which JeonGu version/i);

        // Backups from before installers were recorded need one named, with its own receipt.
        writeFile(mfPath, JSON.stringify({ ...mf, previousInstaller: undefined }));
        refuses(/-RollbackInstallerPath/);
        const legacyHash = writeFile(old, "jeongu-installer-6386");
        const receipts = fx.p("receipts");
        NodeFS.mkdirSync(receipts);
        const named = { RollbackInstallerPath: old, ReceiptDir: receipts };
        refuses(/No passing WSB verification receipt/i, named);
        refuses(/SHA-256 mismatch against WSB receipt/i, {
          ...named,
          ReceiptPath: fx.p("wsb-receipt.txt"),
        });
        // Receipts can live outside the folder that is searched.
        const receipt = fx.p("old-cut/receipt.txt");
        writeFile(
          receipt,
          `JEONGU_INSTALLER_SHA256=${legacyHash}\r\nOVERALL_PASS=True\r\nWSB_CLEAN_EXIT=True\r\n`,
        );
        const byPath = fx.rollback(bkp, "20261231T020150Z", {
          ...named,
          ReceiptPath: receipt,
          WhatIf: true,
        });
        expect(byPath.code, byPath.output).toBe(0);
        NodeFS.renameSync(receipt, NodePath.join(receipts, "WSB-SMOKE-RECEIPT-OLD.txt"));
        const ok = fx.rollback(bkp, "20261231T020200Z", named);
        expect(ok.code, ok.output).toBe(0);
        expect(fx.appVersion()).toBe(OLD);
      } finally {
        NodeFS.rmSync(fx.root, { recursive: true, force: true });
      }
    });

    it("keeps installers that kept backups name, and says when it finds none", () => {
      const fx = makeFixture();
      try {
        const old = fx.p(`release/${installerName(OLD)}`);
        const first = fx.update({ RunStamp: "20261231T030000Z" });
        expect(first.code, first.output).toBe(0);
        expect(first.output).toMatch(new RegExp(`WARNING=.*${OLD}.*-RollbackInstallerPath`));

        fx.putApp(OLD);
        const elsewhere = fx.p(`elsewhere/${installerName(OLD)}`);
        const hash = writeFile(elsewhere, "jeongu-installer-6386");
        const named = fx.update({
          RunStamp: "20261231T030100Z",
          PreviousInstallerPath: elsewhere,
        });
        expect(named.code, named.output).toBe(0);
        const bkp = fx.p("backups/jeongu-backup-20261231T030100Z/MANIFEST.json");
        expect(JSON.parse(NodeFS.readFileSync(bkp, "utf8")).previousInstaller).toEqual({
          path: elsewhere,
          sha256: hash,
        });

        fx.putApp(OLD);
        writeFile(old, "jeongu-installer-6386");
        const recorded = fx.update({ RunStamp: "20261231T030200Z" });
        expect(recorded.code, recorded.output).toBe(0);
        // Two newer cuts would push the recorded installer out of the two that are kept.
        writeFile(fx.p(`release/${installerName("0.1.17-nightly.20261219.6500")}`), "6500");
        writeFile(fx.p(`release/${installerName("0.1.17-nightly.20261220.6600")}`), "6600");
        const kept = fx.archive("20261231T030300Z");
        expect(kept.code, kept.output).toBe(0);
        expect(NodeFS.existsSync(old)).toBe(true);
      } finally {
        NodeFS.rmSync(fx.root, { recursive: true, force: true });
      }
    });

    it("refuses rollback manifests that escape through projects/ or hold only projects/", () => {
      const fx = makeFixture();
      try {
        const escaping = fx.seedBkp("jeongu-backup-escape", "2026-12-29T01:00:00Z", '{"v":0}', [
          "userdata/settings.json",
          "projects/../userdata/settings.json",
        ]);
        const escaped = fx.rollback(escaping, "20261230T053000Z");
        expect(escaped.code).not.toBe(0);
        expect(escaped.output).toMatch(/unsafe relativePath/i);

        const only = fx.seedBkp("jeongu-backup-only", "2026-12-29T02:00:00Z", '{"v":0}', [
          "projects/demo/notes.md",
        ]);
        for (const extra of [{}, { WhatIf: true }]) {
          const res = fx.rollback(only, "20261230T053100Z", extra);
          expect(res.code).not.toBe(0);
          expect(res.output).toMatch(/no restorable files outside projects/i);
          expect(res.output).not.toContain("ROLLBACK_OK=True");
        }
        expect(fx.fileSha("profile/userdata/settings.json")).toBe(fx.cfgHash);
        expect(NodeFS.readdirSync(fx.p("archive"))).toEqual([]);
      } finally {
        NodeFS.rmSync(fx.root, { recursive: true, force: true });
      }
    });

    it.each([
      {
        name: "live parent folder",
        link: "profile/userdata/sub",
        target: "profile/projects/demo",
      },
      {
        name: "backup parent folder",
        link: "backups/jeongu-backup-20261230T054000Z/userdata/sub",
        target: "moved",
      },
      {
        name: "live SQLite side file",
        link: "profile/userdata/statev2.sqlite-wal",
        target: "profile/projects/demo",
      },
    ])("refuses rollback through a junction at the $name", ({ link, target }) => {
      const fx = makeFixture();
      const linkPath = fx.p(link);
      let linked = false;
      try {
        writeFile(fx.p("profile/userdata/sub/item.json"), "item-v1");
        const upd = fx.update({ RunStamp: "20261230T054000Z" });
        expect(upd.code, upd.output).toBe(0);

        writeFile(fx.p("profile/projects/demo/item.json"), "project work");
        writeFile(fx.p("profile/userdata/settings.json"), '{"v":2}');
        if (NodeFS.existsSync(linkPath)) NodeFS.renameSync(linkPath, fx.p("moved"));
        NodeFS.symlinkSync(fx.p(target), linkPath, "junction");
        linked = true;

        const rb = fx.rollback(fx.p("backups/jeongu-backup-20261230T054000Z"), "20261230T054500Z");
        expect(NodeFS.readFileSync(fx.p("profile/projects/demo/item.json"), "utf8")).toBe(
          "project work",
        );
        expect(NodeFS.readFileSync(fx.p("profile/userdata/settings.json"), "utf8")).toBe('{"v":2}');
        expect(NodeFS.readdirSync(fx.p("archive"))).toEqual([]);
        expect(rb.code).not.toBe(0);
        expect(rb.output).toMatch(/refusing reparse point in rollback path/i);
      } finally {
        if (linked) NodeFS.unlinkSync(linkPath);
        NodeFS.rmSync(fx.root, { recursive: true, force: true });
      }
    });
  },
);
