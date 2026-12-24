import {
  base,
  isDocumentsPlacementViolation,
  isPathWithinRoot,
  isSecretGlob,
  isSecretPath,
  resolvePath,
  slash,
  stripQ,
  winLike,
  words,
} from "./safetyFloorPaths.mjs";

export { isPathWithinRoot, resolvePath } from "./safetyFloorPaths.mjs";

const FILE_TOOLS = words("Read Write Edit MultiEdit NotebookEdit Glob Grep");
const WRITE_TOOLS = words("Write Edit MultiEdit NotebookEdit");
const SHELL_TOOLS = words("Bash PowerShell");
const DELETE_CMDS = words("rm rmdir rd remove-item ri del erase unlink");
const SHELL_PREFIX = words("do then else elif ! time command builtin exec nohup sudo env xargs");
const PS_VALUE_FLAGS = words("-erroraction -ea -include -exclude -filter");
const GIT_VALUE_FLAGS = words("-c --git-dir --work-tree --namespace --config-env");
const NODE_EVAL_CMDS = words("node bun deno");
const PY_EVAL_CMDS = words("python python3 py");
const ECHO_CMDS = words("echo printf");
const JQ_ONE_ARG_FLAGS = new Set(["-f", "--from-file", "-L", "--indent"]);
const JQ_TWO_ARG_FLAGS = new Set(["--arg", "--argjson", "--slurpfile", "--rawfile", "--argfile"]);
const SUBSHELL_RE = /^(?:ba|z)?sh$|^cmd(?:\.exe)?$|^(?:powershell|pwsh)(?:\.exe)?$/;
const KEY_PEM_EXT_RE = /\.(?:key|pem)$/i;
const PROP_IDENT_RE =
  /^(?:\.?[a-zA-Z_$][\w$]*(?:\[[^\]]*\])?)(?:\??\.[a-zA-Z_$][\w$]*(?:\[[^\]]*\])?)*\??\.(?:key|pem)$/i;
const CODE_PIECE_RE = /'(?:\\'|[^'])*'|"(?:\\"|[^"])*"|[^\s;|&<>(),]+/g;
const INLINE_DEL_RE =
  /\b(?:shutil\s*\.\s*rmtree|(?:fs|fspromises)\s*\.\s*(?:rm|rmdir|unlink)(?:Sync)?|os\s*\.\s*(?:remove|unlink|rmdir))\s*\(\s*(?:[rR]?(["'])([^"']*)\1\s*(?:,|\)))?/gi;
const STMT_RE = /(?:[^"';|\r\n&]|"(?:\\"|[^"])*"|'[^']*'|(?<=[<>])&)+/g;
const TOKEN_RE = /(?:"(?:\\"|[^"])*"|'[^']*'|[^\s"'])+/g;
const TEMP_CI_RE =
  /^(?:%temp%|\$(?:env:temp|\{env:temp\}|temp|\{temp\}|tmp|\{tmp\}|tmpdir|\{tmpdir\})|(?:.*\/)?appdata\/local\/temp)\/.+$/i;

const SECRET_DENY = { reason: "Safety floor blocked secret or credential access." };
const DOCS_DENY = {
  reason:
    "Safety floor blocked creating a new entry directly in Documents root; place new folders under Documents/UNIFIED AI DOCUMENTS.",
};
const DELETE_DENY = {
  reason: "Safety floor blocked destructive deletion; archive files or target only a temp folder.",
};

const str = (r, k) => (typeof r[k] === "string" && r[k].trim().length > 0 ? r[k] : undefined);
const unquote = (tok) =>
  tok.replace(/"((?:\\"|[^"])*)"|'([^']*)'/g, (_, d, s) =>
    d !== undefined ? d.replaceAll('\\"', '"') : (s ?? ""),
  );

function isSafeTemp(raw) {
  const t = stripQ(raw);
  if (!t || t.includes("$(") || t.includes("`")) return false;
  const n = slash(t).replace(/\/+/g, "/").replace(/\/+$/, "");
  return !/(?:^|\/)\.\.(?:\/|$)/.test(n) && (/^\/tmp\/.+$/.test(n) || TEMP_CI_RE.test(n));
}

function deleteTargets(cmd, args) {
  const out = [];
  for (let i = 0, raw = false; i < args.length; i += 1) {
    const a = args[i];
    if (!raw && a === "--") {
      raw = true;
      continue;
    }
    if (!raw) {
      const l = a.toLowerCase();
      const isPsRemove = cmd === "remove-item" || cmd === "ri";
      if (isPsRemove && (l === "-path" || l === "-literalpath")) {
        if (i + 1 < args.length) out.push(args[++i]);
        continue;
      }
      if (isPsRemove && PS_VALUE_FLAGS.has(l)) {
        i += 1;
        continue;
      }
      if (
        a.startsWith("-") ||
        (/^(?:del|erase|rmdir|rd)$/.test(cmd) && /^\/[a-zA-Z](?::.*)?$/.test(a))
      ) {
        continue;
      }
    }
    out.push(a);
  }
  return out;
}

function commandHeadIndex(toks) {
  let i = 0;
  while (i < toks.length && (SHELL_PREFIX.has(toks[i].toLowerCase()) || /^\w+=/.test(toks[i]))) {
    i += 1;
  }
  return i;
}

const commandName = (tok) =>
  base(slash(tok))
    .toLowerCase()
    .replace(/\.exe$/, "");

function jqFilterIndex(toks, cmdIdx) {
  let hasFileFilter = false;
  for (let i = cmdIdx + 1; i < toks.length; i += 1) {
    const a = toks[i];
    if (a === "--") return !hasFileFilter && i + 1 < toks.length ? i + 1 : -1;
    if (JQ_TWO_ARG_FLAGS.has(a)) i += 2;
    else if (a === "--from-file" || /^-[a-zA-Z]*f[a-zA-Z]*$/.test(a)) {
      hasFileFilter = true;
      i += 1;
    } else if (JQ_ONE_ARG_FLAGS.has(a)) {
      i += 1;
    } else if (!a.startsWith("-")) return hasFileFilter ? -1 : i;
  }
  return -1;
}

function isEchoToGitignore(stmt, rawToks, cmdIdx, normHome, cwd, ci) {
  if (stmt.includes("$(") || stmt.includes("`") || stmt.includes("<(") || stmt.includes(">(")) {
    return false;
  }
  let sawGitignore = false;
  for (let i = cmdIdx + 1; i < rawToks.length; i += 1) {
    const raw = rawToks[i];
    if (/^['"]/.test(raw)) continue;
    if (raw.includes("<")) return false;
    let target;
    if (/^\d*>>?$/.test(raw)) {
      const next = rawToks[++i];
      if (!next) return false;
      target = unquote(next);
    } else {
      const m = /^(.*?)(\d*>>?)(.+)$/.exec(raw);
      if (m) target = unquote(m[3]);
      else if (raw.includes(">")) return false;
    }
    if (target !== undefined) {
      if (
        base(slash(target)).toLowerCase() !== ".gitignore" ||
        isSecretPath(target, normHome, cwd, ci || winLike(target))
      ) {
        return false;
      }
      sawGitignore = true;
    }
  }
  return sawGitignore;
}

function isGitCleanForce(args) {
  let i = 0;
  while (i < args.length && args[i] !== "--" && args[i].startsWith("-")) {
    i += GIT_VALUE_FLAGS.has(args[i].toLowerCase()) ? 2 : 1;
  }
  if (args[i]?.toLowerCase() !== "clean") return false;
  let hasForce = false;
  let hasDryRun = false;
  for (let j = i + 1; j < args.length && args[j] !== "--"; j += 1) {
    const a = args[j];
    if (a === "--force" || (/^-[a-zA-Z]+$/.test(a) && a.includes("f"))) hasForce = true;
    if (a === "--dry-run" || (/^-[a-zA-Z]+$/.test(a) && a.includes("n"))) hasDryRun = true;
  }
  return hasForce && !hasDryRun;
}

function checkBashDelete(command) {
  for (const stmt of command.match(STMT_RE) ?? []) {
    INLINE_DEL_RE.lastIndex = 0;
    for (let m = INLINE_DEL_RE.exec(stmt); m !== null; m = INLINE_DEL_RE.exec(stmt)) {
      if (m[2] === undefined || !isSafeTemp(m[2])) return DELETE_DENY;
    }
    const toks = (stmt.match(TOKEN_RE) ?? []).map(unquote);
    const i = commandHeadIndex(toks);
    if (i >= toks.length) continue;
    const cmd = commandName(toks[i]);
    const args = toks.slice(i + 1);
    if (SUBSHELL_RE.test(cmd)) {
      const fi = args.findIndex((a) => /^[-/](?:c|command)$/i.test(a));
      const inner =
        fi !== -1 && fi + 1 < args.length ? checkBashDelete(args.slice(fi + 1).join(" ")) : null;
      if (inner !== null) return inner;
      continue;
    }
    if (cmd === "find" && args.includes("-delete")) {
      const roots = [];
      for (let j = 0; j < args.length; j += 1) {
        const a = args[j];
        if (a === "-D") {
          j += 1;
          continue;
        }
        if (/^-(?:[HLP]|O\d?)$/.test(a)) continue;
        if (a.startsWith("-") || a === "!" || a === "(" || a === ")") break;
        roots.push(a);
      }
      if (roots.length === 0 || !roots.every(isSafeTemp)) return DELETE_DENY;
      continue;
    }
    if (cmd === "git") {
      if (isGitCleanForce(args)) return DELETE_DENY;
      continue;
    }
    if (!DELETE_CMDS.has(cmd) || (cmd === "rm" && args.length === 0)) continue;
    const targets = deleteTargets(cmd, args);
    if (targets.length === 0 || !targets.every(isSafeTemp)) return DELETE_DENY;
  }
  return null;
}

export function evaluateClaudeSafetyFloor(input) {
  const rp = input.rolePolicy;
  if (rp?.disallowedTools?.includes(input.toolName))
    return { reason: `Role policy blocked "${input.toolName}".` };
  if (rp?.readOnly && (WRITE_TOOLS.has(input.toolName) || SHELL_TOOLS.has(input.toolName)))
    return { reason: `Role policy readOnly blocked "${input.toolName}".` };

  const normHome = input.userHome ? resolvePath(input.userHome, "").replace(/\/+$/, "") : "";
  const ci = winLike(input.userHome);

  if (FILE_TOOLS.has(input.toolName)) {
    const paths = ["file_path", "notebook_path", "path"]
      .map((k) => str(input.toolInput, k))
      .filter((v) => v !== undefined);
    if (paths.some((p) => isSecretPath(p, normHome, input.cwd, ci || winLike(p)))) {
      return SECRET_DENY;
    }
    const globKey = input.toolName === "Glob" ? "pattern" : input.toolName === "Grep" ? "glob" : "";
    const glob = globKey ? str(input.toolInput, globKey) : undefined;
    if (
      glob !== undefined &&
      (isSecretGlob(glob) ||
        isSecretPath(glob, normHome, paths[0] ?? input.cwd, ci || winLike(glob)))
    ) {
      return SECRET_DENY;
    }
    if (WRITE_TOOLS.has(input.toolName) && normHome) {
      if (
        paths.some((p) => isDocumentsPlacementViolation(p, normHome, input.cwd, ci || winLike(p)))
      ) {
        return DOCS_DENY;
      }
    }
    const roots = rp?.writeRoots;
    const inRoot = (p) => roots.some((r) => isPathWithinRoot(p, r, normHome, input.cwd, ci));
    if (WRITE_TOOLS.has(input.toolName) && roots && (!paths.length || !paths.every(inRoot)))
      return { reason: "Role policy blocked write outside allowed writeRoots." };
    return null;
  }

  if (SHELL_TOOLS.has(input.toolName)) {
    const command = str(input.toolInput, "command");
    if (command === undefined) return null;
    if (input.cwd && isSecretPath(input.cwd, normHome, undefined, ci || winLike(input.cwd))) {
      return SECRET_DENY;
    }
    for (const stmt of command.match(STMT_RE) ?? []) {
      const rawToks = stmt.match(TOKEN_RE) ?? [];
      const toks = rawToks.map(unquote);
      const cmdIdx = commandHeadIndex(toks);
      const cmd = cmdIdx < toks.length ? commandName(toks[cmdIdx]) : "";
      if (ECHO_CMDS.has(cmd) && isEchoToGitignore(stmt, rawToks, cmdIdx, normHome, input.cwd, ci)) {
        continue;
      }
      const isGit = cmd === "git";
      const jqIdx = cmd === "jq" ? jqFilterIndex(toks, cmdIdx) : -1;
      let nextIsCodeExpr = false;
      let sawEvalPositional = false;
      for (let i = 0; i < toks.length; i += 1) {
        const rawTok = toks[i];
        if (isGit && (rawTok === "-m" || rawTok === "--message")) {
          i += 1;
          continue;
        }
        if (isGit && rawTok.startsWith("--message=")) continue;
        let codeKind = i === jqIdx ? "jq" : nextIsCodeExpr ? "eval" : undefined;
        nextIsCodeExpr = false;
        let exprTok = rawTok;
        if (codeKind === undefined && i > cmdIdx && !sawEvalPositional) {
          if (NODE_EVAL_CMDS.has(cmd)) {
            if (rawTok === "-e" || rawTok === "--eval" || rawTok === "-p" || rawTok === "--print") {
              nextIsCodeExpr = true;
              continue;
            }
            if (/^--(?:eval|print)=/.test(rawTok)) {
              codeKind = "eval";
              exprTok = rawTok.replace(/^--(?:eval|print)=/, "");
            } else if (!rawTok.startsWith("-")) {
              sawEvalPositional = true;
            }
          } else if (PY_EVAL_CMDS.has(cmd)) {
            if (rawTok === "-c") {
              nextIsCodeExpr = true;
              continue;
            }
            if (!rawTok.startsWith("-")) {
              sawEvalPositional = true;
            }
          }
        }
        const pieces =
          codeKind !== undefined
            ? (exprTok.match(CODE_PIECE_RE) ?? [])
            : rawTok.split(/[;|&<>(),]+/);
        for (const piece of pieces) {
          const tok = piece.replace(/^\w+=/, "").replace(/[:;]+$/, "");
          if (!tok) continue;
          const quoted = /^['"].*['"]$/.test(tok);
          const hasSep = tok.includes("/") || tok.includes("\\");
          if (!quoted && !hasSep && KEY_PEM_EXT_RE.test(tok)) {
            if (codeKind === "jq") continue;
            if (codeKind === "eval" && PROP_IDENT_RE.test(tok)) continue;
          }
          if (isSecretPath(tok, normHome, input.cwd, ci || winLike(tok))) return SECRET_DENY;
        }
      }
    }
    return checkBashDelete(command);
  }
  return null;
}
