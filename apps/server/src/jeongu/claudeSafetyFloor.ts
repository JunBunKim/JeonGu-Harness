type Violation = { readonly reason: string };

const words = (s: string) => new Set(s.split(" "));
const FILE_TOOLS = words("Read Write Edit MultiEdit NotebookEdit Glob Grep");
const WRITE_TOOLS = words("Write Edit MultiEdit NotebookEdit");
const ALLOWED_ENV = words(".env.example .env.sample .env.template");
const DELETE_CMDS = words("rm rmdir remove-item del erase unlink");
const SHELL_PREFIX = words("do then else elif ! time command builtin exec nohup sudo env xargs");
const PS_VALUE_FLAGS = words("-erroraction -ea -include -exclude -filter");
const SUBSHELL_RE = /^(?:ba|z)?sh$|^cmd(?:\.exe)?$|^(?:powershell|pwsh)(?:\.exe)?$/;
const SECRET_NAME_RE = /^(?:\.env(?:\..+)?|id_(?:rsa|ed25519)|\.dpapi|[^/]+\.(?:dpapi|pem|key))$/;
const HOME_RE =
  /^(?:~|%userprofile%|\$(?:env:userprofile|\{env:userprofile\}|home|\{home\}))(?=\/|$)/i;
const INLINE_DEL_RE =
  /\b(?:shutil\s*\.\s*rmtree|(?:fs|fspromises)\s*\.\s*(?:rm|rmdir|unlink)(?:Sync)?|os\s*\.\s*(?:remove|unlink|rmdir))\s*\(\s*(?:[rR]?(["'])([^"']*)\1\s*(?:,|\)))?/gi;
const STMT_RE = /(?:[^"';|\r\n&]|"(?:\\"|[^"])*"|'[^']*'|(?<=[<>])&)+/g;
const TOKEN_RE = /(?:"(?:\\"|[^"])*"|'[^']*'|[^\s"'])+/g;
const TEMP_CI_RE =
  /^(?:%temp%|\$(?:env:temp|\{env:temp\}|temp|\{temp\}|tmp|\{tmp\}|tmpdir|\{tmpdir\})|(?:.*\/)?appdata\/local\/temp)\/.+$/i;

const SECRET_DENY = { reason: "Safety floor blocked secret or credential access." } as const;
const DOCS_DENY = {
  reason: "Safety floor blocked writing directly in Documents root; use a subfolder.",
} as const;
const DELETE_DENY = {
  reason: "Safety floor blocked destructive deletion; archive files or target only a temp folder.",
} as const;

const stripQ = (s: string) => s.trim().replace(/^(['"])(.*)\1$/, "$2");
const slash = (s: string) => s.replaceAll("\\", "/");
const winLike = (s: string) => /^[a-zA-Z]:/.test(s) || s.includes("\\");
const str = (r: Record<string, unknown>, k: string) =>
  typeof r[k] === "string" && r[k].trim().length > 0 ? r[k] : undefined;
const base = (p: string) => {
  const t = p.replace(/\/+$/, "");
  return t.slice(t.lastIndexOf("/") + 1);
};
const unquote = (tok: string) =>
  tok.replace(/"((?:\\"|[^"])*)"|'([^']*)'/g, (_, d?: string, s?: string) =>
    d !== undefined ? d.replaceAll('\\"', '"') : (s ?? ""),
  );

function resolvePath(raw: string, normHome: string, cwd?: string): string {
  const exp = normHome ? slash(stripQ(raw)).replace(HOME_RE, normHome) : slash(stripQ(raw));
  const abs = /^[a-zA-Z]:(?:\/|$)/.test(exp) || exp.startsWith("/");
  const s = !abs && cwd ? `${slash(cwd).replace(HOME_RE, normHome)}/${exp}` : exp;
  const m = /^([a-zA-Z]:|\/\/[^/]+\/[^/]+)?(?:\/(.*))?$/.exec(s);
  const prefix = m?.[1] ? `${m[1]}/` : s.startsWith("/") ? "/" : "";
  const rest = m?.[1] ? (m[2] ?? "") : s.startsWith("/") ? s.slice(1) : s;
  const parts: Array<string> = [];
  for (const seg of rest.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (parts.length > 0 && parts.at(-1) !== "..") parts.pop();
      else if (!prefix) parts.push("..");
    } else parts.push(seg);
  }
  return prefix ? `${prefix}${parts.join("/")}` : parts.join("/");
}

function parentDir(p: string): string {
  const t = p.replace(/\/+$/, "");
  const i = t.lastIndexOf("/");
  if (i <= 0) return i === 0 ? "/" : "";
  const d = t.slice(0, i);
  return /^[a-zA-Z]:$/.test(d) ? `${d}/` : d;
}

const isSecretName = (name: string) => {
  const l = name.toLowerCase();
  return !!l && !ALLOWED_ENV.has(l) && SECRET_NAME_RE.test(l);
};

function isSecretPath(raw: string, normHome: string, cwd: string | undefined, ci: boolean) {
  if (!stripQ(raw)) return false;
  const res = resolvePath(raw, normHome, cwd);
  if (isSecretName(base(res)) || /(?:^|\/)\.(?:t3|jeongu)\/userdata\/secrets(?:\/|$)/i.test(res)) {
    return true;
  }
  if (!normHome) return false;
  const cmp = ci ? res.toLowerCase() : res;
  return [".t3/userdata/secrets", ".jeongu/userdata/secrets"].some((sub) => {
    const dir = ci ? `${normHome}/${sub}`.toLowerCase() : `${normHome}/${sub}`;
    return cmp === dir || cmp.startsWith(`${dir}/`);
  });
}

const isSecretGlob = (pattern: string) =>
  slash(pattern)
    .split("/")
    .some((seg) => {
      const m = /^([^{]*)\{([^}]+)\}(.*)$/.exec(seg);
      return m
        ? (m[2] ?? "").split(",").some((a) => isSecretName(`${m[1] ?? ""}${a}${m[3] ?? ""}`))
        : isSecretName(seg);
    });

function isSafeTemp(raw: string): boolean {
  const t = stripQ(raw);
  if (!t || t.includes("$(") || t.includes("`")) return false;
  const n = slash(t).replace(/\/+/g, "/").replace(/\/+$/, "");
  return !/(?:^|\/)\.\.(?:\/|$)/.test(n) && (/^\/tmp\/.+$/.test(n) || TEMP_CI_RE.test(n));
}

function deleteTargets(cmd: string, args: ReadonlyArray<string>): Array<string> {
  const out: Array<string> = [];
  for (let i = 0, raw = false; i < args.length; i += 1) {
    const a = args[i]!;
    if (!raw && a === "--") {
      raw = true;
      continue;
    }
    if (!raw) {
      const l = a.toLowerCase();
      if (cmd === "remove-item" && (l === "-path" || l === "-literalpath")) {
        if (i + 1 < args.length) out.push(args[++i]!);
        continue;
      }
      if (cmd === "remove-item" && PS_VALUE_FLAGS.has(l)) {
        i += 1;
        continue;
      }
      if (
        a.startsWith("-") ||
        (/^(?:del|erase|rmdir)$/.test(cmd) && /^\/[a-zA-Z](?::.*)?$/.test(a))
      ) {
        continue;
      }
    }
    out.push(a);
  }
  return out;
}

function checkBashDelete(command: string): Violation | null {
  for (const stmt of command.match(STMT_RE) ?? []) {
    INLINE_DEL_RE.lastIndex = 0;
    for (let m = INLINE_DEL_RE.exec(stmt); m !== null; m = INLINE_DEL_RE.exec(stmt)) {
      if (m[2] === undefined || !isSafeTemp(m[2])) return DELETE_DENY;
    }
    const toks = (stmt.match(TOKEN_RE) ?? []).map(unquote);
    let i = 0;
    while (
      i < toks.length &&
      (SHELL_PREFIX.has(toks[i]!.toLowerCase()) || /^\w+=/.test(toks[i]!))
    ) {
      i += 1;
    }
    if (i >= toks.length) continue;
    const cmd = base(slash(toks[i]!)).toLowerCase();
    const args = toks.slice(i + 1);
    if (SUBSHELL_RE.test(cmd)) {
      const fi = args.findIndex((a) => /^[-/](?:c|command)$/i.test(a));
      const inner =
        fi !== -1 && fi + 1 < args.length ? checkBashDelete(args.slice(fi + 1).join(" ")) : null;
      if (inner !== null) return inner;
      continue;
    }
    if (!DELETE_CMDS.has(cmd) || (cmd === "rm" && args.length === 0)) continue;
    const targets = deleteTargets(cmd, args);
    if (targets.length === 0 || !targets.every(isSafeTemp)) return DELETE_DENY;
  }
  return null;
}

export function evaluateClaudeSafetyFloor(input: {
  readonly toolName: string;
  readonly toolInput: Record<string, unknown>;
  readonly userHome: string;
  readonly cwd?: string;
}): Violation | null {
  const normHome = input.userHome ? resolvePath(input.userHome, "").replace(/\/+$/, "") : "";
  const ci = winLike(input.userHome);

  if (FILE_TOOLS.has(input.toolName)) {
    const paths = ["file_path", "notebook_path", "path"]
      .map((k) => str(input.toolInput, k))
      .filter((v): v is string => v !== undefined);
    if (paths.some((p) => isSecretPath(p, normHome, input.cwd, ci || winLike(p)))) {
      return SECRET_DENY;
    }
    const globKey = input.toolName === "Glob" ? "pattern" : input.toolName === "Grep" ? "glob" : "";
    const glob = globKey ? str(input.toolInput, globKey) : undefined;
    if (glob !== undefined && isSecretGlob(glob)) return SECRET_DENY;
    if (WRITE_TOOLS.has(input.toolName) && normHome) {
      const docs = `${normHome}/Documents`;
      const hit = paths.some((p) => {
        const parent = parentDir(resolvePath(p, normHome, input.cwd));
        return ci || winLike(p) ? parent.toLowerCase() === docs.toLowerCase() : parent === docs;
      });
      if (hit) return DOCS_DENY;
    }
    return null;
  }

  if (input.toolName === "Bash") {
    const command = str(input.toolInput, "command");
    if (command === undefined) return null;
    if (input.cwd && isSecretPath(input.cwd, normHome, undefined, ci || winLike(input.cwd))) {
      return SECRET_DENY;
    }
    for (const stmt of command.match(STMT_RE) ?? []) {
      const toks = (stmt.match(TOKEN_RE) ?? []).map(unquote);
      const isGit = base(slash(toks[0] ?? "")).toLowerCase() === "git";
      for (let i = 0; i < toks.length; i += 1) {
        const rawTok = toks[i]!;
        if (isGit && (rawTok === "-m" || rawTok === "--message")) {
          i += 1;
          continue;
        }
        if (isGit && rawTok.startsWith("--message=")) continue;
        for (const piece of rawTok.split(/[;|&<>(),]+/)) {
          const tok = piece.replace(/^\w+=/, "").replace(/[:;]+$/, "");
          const withCwd = tok.includes("/") || tok.includes("\\") ? input.cwd : undefined;
          if (tok && isSecretPath(tok, normHome, withCwd, ci || winLike(tok))) return SECRET_DENY;
        }
      }
    }
    return checkBashDelete(command);
  }
  return null;
}
