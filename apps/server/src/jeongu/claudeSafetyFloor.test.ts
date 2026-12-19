import { describe, expect, it } from "@effect/vitest";

import { evaluateClaudeSafetyFloor } from "./claudeSafetyFloor.ts";

const HOME = "C:\\Users\\junny";
const CWD = `${HOME}\\repo`;
const DOCS = `${HOME}\\Documents`;
const TMP_WIN = "C:/Users/junny/AppData/Local/Temp/s";
const run = (toolName: string, toolInput: Record<string, unknown>, cwd = CWD) =>
  evaluateClaudeSafetyFloor({ toolName, toolInput, userHome: HOME, cwd });

describe("evaluateClaudeSafetyFloor", () => {
  it.each([
    ["Read", { file_path: ".env" }],
    ["Read", { file_path: "apps/server/.env.local" }],
    ["Edit", { file_path: `${HOME}\\app\\token.dpapi` }],
    ["Write", { file_path: "certs/server.pem" }],
    ["MultiEdit", { file_path: "tls/private.key" }],
    ["NotebookEdit", { notebook_path: "~/.ssh/id_rsa" }],
    ["Read", { file_path: "C:/Users/junny/.ssh/id_ed25519" }],
    ["Read", { file_path: "c:/users/junny/.t3/userdata/secrets/auth.json" }],
    ["Grep", { path: `${HOME}\\.jeongu\\userdata\\secrets`, pattern: "token" }],
    ["Glob", { path: CWD, pattern: "**/.env.*" }],
    ["Grep", { path: CWD, glob: "*.dpapi", pattern: "foo" }],
    ["Bash", { command: "cat .env.production" }],
    ["Bash", { command: 'Get-Content "$env:USERPROFILE\\.jeongu\\userdata\\secrets\\a.dpapi"' }],
  ] as const)("denies secret access: %s %j", (toolName, toolInput) => {
    expect(run(toolName, toolInput)?.reason).toMatch(/secret|credential/i);
  });

  it.each([
    ["Write", { file_path: `${DOCS}\\notes.md` }, CWD],
    ["Edit", { file_path: "c:/users/junny/documents/draft.txt" }, CWD],
    ["MultiEdit", { file_path: "loose.md" }, DOCS],
    ["NotebookEdit", { notebook_path: "../loose.ipynb" }, `${DOCS}\\UNIFIED AI DOCUMENTS`],
    ["Write", { file_path: "~/Documents/root-file.txt" }, CWD],
  ] as const)("denies Documents root write: %s %j", (toolName, toolInput, cwd) => {
    expect(run(toolName, toolInput, cwd)?.reason).toMatch(/Documents root/i);
  });

  it.each([
    "rm -rf build",
    "rm file.txt",
    "rmdir /s /q dist",
    "Remove-Item -Recurse -Force ./out",
    "del /q old.log",
    "erase foo.txt",
    "unlink stale.sock",
    "python -c \"import shutil; shutil.rmtree('build')\"",
    "node -e \"fs.rmSync('dist', { recursive: true })\"",
    "node -e \"fs.unlinkSync('a.txt')\"",
    "python -c \"import os; os.remove('a.txt')\"",
    "python -c \"import os; os.unlink('a.txt')\"",
    "rm -rf /tmp/ok && rm -rf src",
    "rm -rf /tmp/../etc/passwd",
    "cmd /c del important.txt",
  ])("denies destructive deletion: %s", (command) => {
    expect(run("Bash", { command })?.reason).toMatch(/deletion/i);
  });

  it.each([
    ["Read", { file_path: ".env.example" }],
    ["Read", { file_path: ".env.sample" }],
    ["Write", { file_path: ".env.template" }],
    ["Read", { file_path: "apps/server/src/index.ts" }],
    ["Read", { file_path: `${DOCS}\\existing.md` }],
    ["Write", { file_path: `${DOCS}\\UNIFIED AI DOCUMENTS\\plan.md` }],
    ["Edit", { file_path: `${DOCS}\\MyProject\\notes.md` }],
    ["Bash", { command: "git status" }],
    ["Bash", { command: "vp test run apps/server/src/jeongu/claudeSafetyFloor.test.ts" }],
    ["Bash", { command: "cat .env.example" }],
    ["Bash", { command: "rm -rf /tmp/jeongu-scratch" }],
    ["Bash", { command: 'Remove-Item -Recurse -Force "$env:TEMP\\jeongu-scratch"' }],
    ["Bash", { command: "rmdir /s /q %TEMP%\\scratch-dir" }],
    ["Bash", { command: "rm -rf $TMPDIR/build-cache" }],
    ["Bash", { command: 'rm -rf "$TEMP/jeongu-scratch"' }],
    ["Bash", { command: 'git commit -m "stop loading .env in tests"' }],
    ["Bash", { command: `python -c "import shutil; shutil.rmtree('${TMP_WIN}')"` }],
  ] as const)("allows safe call: %s %j", (toolName, toolInput) => {
    expect(run(toolName, toolInput)).toBeNull();
  });
});
