import { describe, expect, it } from "vite-plus/test";

import { redactSecrets, scrubSecrets, withoutTeamSettingsSecrets } from "./sensitiveContent.ts";

const hasSecrets = (value: unknown) =>
  JSON.stringify(scrubSecrets(value)) !== JSON.stringify(value);

const token = `ghp_${"a1B2".repeat(9)}`;

describe("sensitiveContent", () => {
  it.each([
    `push with ${token} please`,
    "OPENAI_API_KEY=correcthorsebattery",
    '{"password": "correct horse battery"}',
    "db password: hunter2hunter2",
    "curl -H 'Authorization: Bearer abcdefghijklmnop'",
    "postgres://app:s3cr3tpass@db.internal/app",
    "deploy --access-token abcdefghijkl",
    "-----BEGIN RSA PRIVATE KEY-----\nMIIEow\n-----END RSA PRIVATE KEY-----",
  ])("redacts %s", (text) => {
    expect(redactSecrets(text)).toContain("[redacted]");
    expect(redactSecrets(text)).not.toMatch(
      /a1B2a1B2|correct|hunter2|abcdefghij|s3cr3tpass|MIIEow/u,
    );
  });

  it.each([
    "--password=a7~ z9",
    "--password=z9~",
    "PASSWORD=a7~ z9",
    `run --password="a7~ it's z9" --fast`,
    `run --password 'a7~ z9' --fast`,
    "run --password=z9~ --fast",
    `{"args":["--password=a7~ z9","--fast"]}`,
    `{\\"args\\":[\\"--password=a7~ z9\\",\\"--fast\\"]}`,
    `{"password":"z9~"}`,
  ])("redacts a short or spaced value whole in %s", (text) => {
    const clean = JSON.stringify(scrubSecrets({ args: [text] }));
    expect(clean).toContain("[redacted]");
    expect(clean).not.toMatch(/~|z9/u);
    expect(clean.includes("--fast")).toBe(text.includes("--fast"));
    expect(hasSecrets(scrubSecrets(text))).toBe(false);
  });

  it("reads argument lists and named fields, and leaves ordinary team settings alone", () => {
    expect(hasSecrets({ args: ["run", "--api-key", "plainword"] })).toBe(true);
    expect(hasSecrets({ env: { NPM_TOKEN: "x" } })).toBe(true);
    const job = "Drafts posts about tokens. The secret: be brief, and check passwords.";
    const args = ["checks/run.mjs", "--token-limit", "200000", "sha256=" + "ab".repeat(32)];
    expect(hasSecrets({ job, args, effort: "high" })).toBe(false);
  });

  it("scrubs a team settings call however it is made, and no other tool's call", () => {
    const tool = "t3_propose_team_settings";
    const call = { type: "dynamic_tool", title: null };
    for (const item of [
      { ...call, toolName: `mcp__t3-code__${tool}`, input: { summary: token }, output: token },
      { ...call, toolName: "t3-code.tool_call", input: { name: tool, arguments: { a: [token] } } },
      { ...call, type: "command_execution", input: `acp-mcp-call ${tool} '{"a":"${token}"}'` },
      { ...call, type: "approval_request", prompt: `${tool}: ${token}` },
    ])
      expect(JSON.stringify(withoutTeamSettingsSecrets(item))).not.toContain(token);
    const other = { ...call, toolName: "mcp__t3-code__t3_propose", input: { title: token } };
    expect(withoutTeamSettingsSecrets(other)).toBe(other);
  });
});
