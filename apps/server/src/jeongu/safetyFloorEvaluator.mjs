import {
  ABSOLUTE_RE,
  GLOB_RE,
  MAX_VALUES,
  NONE,
  SECRET_STORE_RE,
  URL_RE,
  WORK_FOLDER,
  base,
  expandBraces,
  isDocumentsPlacementViolation,
  isExistingDirectory,
  isSecretGlob,
  isSecretPath,
  parentDir,
  pathExists,
  resolvePath,
  samePath,
  slash,
  winLike,
} from "./safetyFloorPaths.mjs";
import { PARSERS } from "./safetyFloorSyntax.mjs";

// Evaluation. Nothing runs: each command is matched to what it would do to files. Values are lists
// because a variable may hold any value assigned to it, and every one has to be acceptable.

export const SECRET_REASON = "Safety floor blocked secret or credential access.";
export const DOCS_REASON =
  "Safety floor blocked creating a new entry directly in Documents root; place new folders under Documents/UNIFIED AI DOCUMENTS.";
export const DELETE_REASON =
  "Safety floor blocked destructive deletion; archive files or target only a temp folder.";
export const UNREADABLE_REASON =
  "Safety floor could not read this command; split it into simpler commands.";

export class Violation extends Error {}
export const refuse = (reason) => {
  throw new Violation(reason);
};

const MAX_TEXT = 4_000_000;
export const UNKNOWN = ["$(unknown)"];
export const asArg = (vals) => ({ vals, text: vals[0] ?? "" });
export const tempRoot = (st) =>
  /^[a-zA-Z]:/.test(st.home) ? `${st.home}/AppData/Local/Temp` : "/tmp";

const TEMP_NAME_RE = /^(?:temp|tmp|tmpdir|runner_temp)$/;
export function builtinValue(name, st) {
  if (TEMP_NAME_RE.test(name)) return tempRoot(st);
  if (name === "pwd") return st.cwd;
  if (name === "ifs") return " ";
  if (name === "comspec") return "cmd.exe";
  if (!st.home) return undefined;
  switch (name) {
    case "home":
    case "userprofile":
      return st.home;
    case "localappdata":
      return `${st.home}/AppData/Local`;
    case "appdata":
      return `${st.home}/AppData/Roaming`;
    case "homedrive":
      return st.home.slice(0, 2);
    case "homepath":
      return st.home.slice(2);
    case "user":
    case "username":
      return base(st.home);
    default:
      return undefined;
  }
}

function lookup(name, st) {
  const key = name.toLowerCase();
  const builtin = builtinValue(key, st);
  return st.vars.get(key) ?? (builtin === undefined ? undefined : [builtin]);
}

export function bind(st, name, vals) {
  const key = name.toLowerCase();
  // An assignment may not run, so the variable may keep what it held.
  const held = st.vars.get(key) ?? (TEMP_NAME_RE.test(key) ? undefined : lookup(key, st)) ?? [];
  st.vars.set(key, [...new Set([...held, ...vals])].slice(-MAX_VALUES));
}

export function combine(heads, tails) {
  const joined = heads.flatMap((h) => tails.map((t) => h + t)).slice(0, MAX_VALUES);
  if (joined.some((v) => v.length > MAX_TEXT)) throw new RangeError("Expanded text is too long");
  return joined;
}

export const joinPaths = (heads, tails) =>
  combine(
    heads.map((h) => `${h.replace(/[\\/]+$/, "")}/`),
    tails.map((t) => t.replace(/^[\\/]+/, "")),
  );

function partValues(part, st) {
  switch (part.k) {
    case "lit":
      return [part.v];
    case "var": {
      const known = lookup(part.name, st);
      if (known) return known;
      return part.def ? [part.raw, ...expand(part.def, st)] : [part.raw];
    }
    case "sub":
      return runScript(part.cmds, { ...st }) ?? [part.raw];
    case "block":
      runScript(part.cmds, st);
      return ["{}"];
    case "word":
      return expand(part.parts, st);
    case "member": {
      if (part.index) runScript(part.index, st);
      const vals = partValues(part.of, st);
      const isItem = part.index || /^(?:fullname|path|pspath|name|value)$/i.test(part.name);
      return isItem ? vals : [part.raw];
    }
    case "call":
      return runMethod(part, st) ?? [part.raw];
    default:
      return [part.raw];
  }
}

function expand(parts, st) {
  let out = [""];
  let braces = false;
  for (const part of parts) {
    out = combine(out, partValues(part, st));
    braces ||= part.k === "lit" && !part.q && part.v.includes("{");
  }
  out = out.map((v) => v.replace(/%(\w+)%/g, (all, name) => lookup(name, st)?.[0] ?? all));
  return braces ? out.flatMap(expandBraces).slice(0, MAX_VALUES) : out;
}

// Returns what the script prints when that is known, as for `mktemp -d` or `echo x`.
function runScript(cmds, st, input) {
  let out = input;
  cmds.forEach((cmd, i) => {
    const isPiped = cmd.link === "|" || (i === 0 && input !== undefined);
    // Past anything but `&&`, an earlier `cd` may have failed.
    if (i > 0 && cmd.link !== "&&" && cmd.link !== "|") st.moved = false;
    // Each stage of a pipeline changes folder only for itself.
    const scope = cmd.link === "|" || cmds[i + 1]?.link === "|" ? { ...st } : st;
    out = runCommand(cmd, scope, isPiped ? (out ?? UNKNOWN) : undefined);
    if (cmd.link === "||") st.moved = false;
  });
  return cmds.slice(1).every((cmd) => cmd.link === "|") ? out : undefined;
}

function runCommand(cmd, st, piped) {
  const input = cmd.stdin ? expand(cmd.stdin, st) : piped;
  const outerItem = st.vars.get("_");
  if (piped) st.vars.set("_", piped === UNKNOWN ? ["$_"] : piped);
  for (const { name, words: list, from } of cmd.assigns) {
    const vals = from ? (runScript(from, st) ?? UNKNOWN) : list.flatMap((w) => expand(w.parts, st));
    if (cmd.words.length) checkFiles([asArg(vals)], st);
    bind(st, name, vals);
  }
  let out;
  if (cmd.group) out = runScript(cmd.group, { ...st }, input);
  else if (cmd.expr) out = runExpression(cmd.expr, st);
  else if (cmd.words.length) {
    const args = cmd.words.flatMap((w) => toArgs(w, st));
    out = runArgv(args, st, input);
  }
  for (const { write, parts } of cmd.redirs) {
    const files = expand(parts, st).filter((v) => !/^(?:\/dev\/.*|nul:?|\$null)$/i.test(v));
    checkFiles([asArg(files)], st);
    if (write) checkPlacement(files, st);
  }
  if (piped) st.vars.set("_", outerItem ?? ["$_"]);
  return out;
}

function toArgs({ parts, joined }, st) {
  const vals = expand(parts, st);
  const isSplit = (p) => p.k === "var" && !p.q && lookup(p.name, st)?.some((v) => /\s/.test(v));
  if (!st.ps && vals.length === 1 && parts.some(isSplit)) {
    return vals[0]
      .trim()
      .split(/\s+/)
      .map((v) => asArg([v]));
  }
  // `$_.Key` reads a property; it never names a file called `Key`.
  const property =
    st.ps && parts.some((p) => p.k === "member") && vals.every((v) => v.includes("$"));
  return [{ ...asArg(vals), joined, property }];
}

function runExpression(expr, st) {
  const vals = expr.map((t) => (typeof t === "string" ? t : expand(t.parts, st)));
  const operands = vals.filter((v) => typeof v !== "string");
  const operators = vals.filter((v) => typeof v === "string");
  if (operands.length !== operators.length + 1) return undefined;
  if (operators.every((o) => o === ",")) return operands.flat();
  if (operators.every((o) => o === "+")) return operands.reduce((a, b) => combine(a, b));
  return undefined;
}

// Each method argument is its own list of possible values.
function methodArgs(cmds, st) {
  const [{ expr } = {}] = cmds;
  if (cmds.length !== 1 || !expr) return cmds.length ? [runScript(cmds, st) ?? UNKNOWN] : [];
  const args = [[]];
  for (const token of expr) {
    if (token === ",") args.push([]);
    else args.at(-1).push(token);
  }
  return args.map((tokens) => runExpression(tokens, st) ?? UNKNOWN);
}

function runMethod({ of, name, args: argCmds }, st) {
  const receiver = of.k === "type" ? undefined : partValues(of, st);
  const args = methodArgs(argCmds, st);
  const [first = []] = args;
  if (receiver) {
    if (name === "delete") requireRemovable(receiver, st);
    else if (/^delete(?:file|folder)$/.test(name)) requireRemovable(first, st);
    return undefined;
  }
  const type = of.name.toLowerCase().split(".").at(-1);
  if (/^(?:file|directory|filesystem)$/.test(type)) {
    if (name.startsWith("delete")) requireRemovable(first, st);
    const files = args.slice(0, /^(?:copy|move|replace)/.test(name) ? 2 : 1);
    if (name !== "exists") checkFiles(files.map(asArg), st);
    if (/^(?:write|append|create|copy|move|open)/.test(name)) {
      checkPlacement(files.at(-1) ?? [], st);
    }
    return undefined;
  }
  switch (`${type}::${name}`) {
    case "path::combine":
      return args.length ? args.reduce((a, b) => joinPaths(a, b)) : undefined;
    case "path::gettemppath":
      return [tempRoot(st)];
    case "path::gettempfilename":
      return [`${tempRoot(st)}/x`];
    case "path::getrandomfilename":
    case "guid::newguid":
      return ["x"];
    case "environment::getenvironmentvariable":
      return lookup(first[0] ?? "", st);
    case "environment::getfolderpath":
      if (/documents|personal/i.test(first[0])) return [`${st.home}/Documents`];
      return /userprofile/i.test(first[0]) ? [st.home] : undefined;
    default:
      return name === "new" ? first : undefined;
  }
}

function isRemovable(value, st) {
  if (/^\$|\$\(|`/.test(value)) return false;
  if (st.ps && /^(?:env|variable|function|alias):/i.test(value)) return true;
  // Only a folder this command surely entered can make a relative path a temp path.
  const path = resolvePath(value, st.home, st.moved ? st.cwd : undefined);
  const inTemp = /^(?:\/tmp|\/private\/tmp|.*\/appdata\/local\/temp)\/(.+)$/is.exec(path)?.[1];
  // Emptying the whole temp folder would remove other sessions' files too.
  return inTemp !== undefined && !/^[*.?/]+$/.test(inTemp) && !path.split("/").includes("..");
}

export function requireRemovable(values, st) {
  if (!values.length || !values.every((v) => isRemovable(v, st))) refuse(DELETE_REASON);
}

// `into` means the command fills the folder it names. `mention` means an unrecognized program was
// given the path, which matters only when it is absolute and does not exist yet.
export function checkPlacement(values, st, mode = "entry") {
  if (!st.home) return;
  const docs = `${st.home}/Documents`;
  for (const value of values) {
    if (!value || /^[$-]/.test(value) || URL_RE.test(value)) continue;
    if (!ABSOLUTE_RE.test(value) && (mode === "mention" || !st.cwd)) continue;
    const path = resolvePath(value, st.home, st.cwd);
    if (samePath(path, `${docs}/${WORK_FOLDER}`, st.ci)) continue;
    if (samePath(path, docs, st.ci)) {
      if (mode === "into") refuse(DOCS_REASON);
    } else if (samePath(parentDir(path), docs, st.ci)) {
      const isKept =
        mode === "mention" ? GLOB_RE.test(path) || pathExists(path) : isExistingDirectory(path);
      if (!isKept) refuse(DOCS_REASON);
    } else if (isDocumentsPlacementViolation(path, st.home, undefined, st.ci)) refuse(DOCS_REASON);
  }
}

export const isSecretFile = (value, st) =>
  isSecretPath(value, st.home, st.cwd, st.ci || winLike(value)) ||
  (GLOB_RE.test(value) && isSecretGlob(base(slash(value))));

// The file names an argument may carry: `.env`, `--env-file=.env`, `@.env`, `HEAD:.env`, `-f.env`.
function fileCandidates(value) {
  if (/^(?:!|:[!^]|:\(exclude)/.test(value) || URL_RE.test(value)) return [];
  if (/\s/.test(value)) return [value];
  const pieces = value.split(/[=,;|&<>()]|(?<!(?:^|[=,;@])[a-zA-Z]):/);
  const attached = /^-[a-zA-Z](?=[.~/@])(.+)$/.exec(value)?.[1];
  return [value, ...pieces, ...(attached ? [attached] : [])]
    .map((piece) => piece.replace(/^@/, ""))
    .filter((piece) => piece && !piece.includes("[]"));
}

// Options whose value is prose, or names files to leave out.
const PROSE_OPTION_RE =
  /^--?(?:exclude(?:-\w+)*|ignore(?:-(?:file|path|pattern))?|message|title|body|description|subject|notes?|grep|author|test-?name-?pattern|jq|template)(?:=|$)/i;

export function checkFiles(args, st) {
  for (let i = 0; i < args.length; i += 1) {
    const { text, vals, property } = args[i];
    if (PROSE_OPTION_RE.test(text)) {
      if (!text.includes("=")) i += 1;
    } else if (!property && vals.some((v) => fileCandidates(v).some((f) => isSecretFile(f, st)))) {
      refuse(SECRET_REASON);
    }
  }
}

export function checkSecretStore(values, st) {
  if (values.some((v) => SECRET_STORE_RE.test(resolvePath(v, st.home, st.cwd)))) {
    refuse(SECRET_REASON);
  }
}

const PS_VALUED =
  "path literalpath destination destinationpath filter filepath outfile include exclude name newname value itemtype type target encoding stream pattern delimiter argumentlist workingdirectory childpath additionalchildpath uri inputobject property first last skip depth credential erroraction errorvariable warningaction warningvariable informationaction outvariable outbuffer pipelinevariable ea ev wa ov".split(
    " ",
  );

function psParameter(flag) {
  const name = flag.slice(1).toLowerCase();
  if (PS_VALUED.includes(name)) return name;
  return name.length > 2 && name !== "file" ? PS_VALUED.find((p) => p.startsWith(name)) : undefined;
}

// Splits arguments into options and positionals. `valued` names the options that take a value.
export function parseArgs(args, valued = NONE, ps = false) {
  const opts = [];
  const pos = [];
  let list;
  for (let i = 0, raw = false; i < args.length; i += 1) {
    const arg = args[i];
    if (arg.joined && list) {
      list.vals.push(...arg.vals);
      continue;
    }
    list = undefined;
    if (raw || !/^-./.test(arg.text)) pos.push(arg);
    else if (arg.text === "--") raw = true;
    else {
      const inline = /^(--?[a-zA-Z][\w-]*)[=:]/.exec(arg.text);
      const flag = inline ? inline[1] : arg.text;
      const parameter = ps ? psParameter(flag) : undefined;
      const opt = { name: parameter ?? flag, vals: undefined };
      // In `-xvC dir` and `-xvCdir`, the first letter that takes a value ends the cluster.
      const letters = inline || parameter || valued.has(flag) ? "" : /^-(\w*)/.exec(flag)[1];
      const at = [...letters].findIndex((letter) => valued.has(`-${letter}`)) + 1;
      if (at > 0) opt.name = `-${flag[at]}`;
      if (at > 1) opts.push({ name: flag.slice(0, at), vals: undefined });
      if (inline) opt.vals = without(arg.vals, inline[0]);
      else if (at > 0 && flag.length > at + 1) opt.vals = without(arg.vals, flag.slice(0, at + 1));
      else if (at > 0 || parameter || valued.has(flag)) {
        opt.vals = i + 1 < args.length ? [...args[++i].vals] : [];
        list = opt;
      }
      opts.push(opt);
    }
  }
  return { opts, pos };
}

export const valuesOf = (args) => args.flatMap((a) => a.vals);
export const textOf = (args) => args.map((a) => a.text).join(" ");
export const without = (vals, prefix) => vals.map((v) => v.slice(prefix.length));
export const optionValues = (opts, ...names) =>
  opts.flatMap((o) => (o.vals && names.includes(o.name) ? o.vals : []));
export const optionArgs = (opts, prose) =>
  opts.flatMap((o) => (o.vals && !prose.has(o.name) ? [asArg([o.name]), asArg(o.vals)] : []));
// Whether a command that would otherwise delete only prints its help. What is a help flag in one
// shell is a file name in another, and some tools delete all the same, so no target may be named.
export function asksForHelp(args, st) {
  const isCmd = st.dialect === "cmd";
  const isHelp = isCmd ? /^\/{1,2}\?$/ : /^(?:--help|--version|-h|-\?)$/;
  const isTarget = (text) => text === "--" || !text.startsWith(isCmd ? "/" : "-");
  return args.some((a) => isHelp.test(a.text)) && !args.some((a) => isTarget(a.text));
}

export const commandName = (text) =>
  base(slash(text))
    .toLowerCase()
    .replace(/(?<=.)@[\w.^~-]+$/, "")
    .replace(/^@(?=\w)/, "")
    .replace(/\.(?:exe|cmd|bat|com)$/, "");

export const COMMANDS = new Map();
export const on = (names, run) => {
  for (const name of names.split(" ")) COMMANDS.set(name, run);
};

export function runOther({ args, st, input }) {
  checkFiles(args, st);
  if (st.ps && input) checkFiles([asArg(input)], st);
  checkPlacement(valuesOf(args), st, "mention");
  return undefined;
}

export function runArgv(args, st, input) {
  if (!args[0]?.text) return undefined;
  const name = commandName(args[0].text);
  // `python3.12` is `python`.
  const run = COMMANDS.get(name) ?? COMMANDS.get(name.replace(/[\d.]+$/, "")) ?? runOther;
  return run({ name, args: args.slice(1), st, input });
}

export function runText(dialect, texts, st) {
  let out;
  for (const text of texts) {
    out = runScript(PARSERS[dialect](text), { ...st, dialect, ps: dialect === "ps" });
  }
  return out;
}
