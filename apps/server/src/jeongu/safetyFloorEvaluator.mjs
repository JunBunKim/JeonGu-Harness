import {
  ABSOLUTE_RE,
  GLOB_RE,
  MAX_VALUES,
  NONE,
  SECRET_STORE_RE,
  URL_RE,
  base,
  expandBraces,
  isDocumentsPlacementViolation,
  isExistingDirectory,
  isSecretGlob,
  isSecretPath,
  isWorkFolder,
  parentDir,
  pathExists,
  resolvePath,
  samePath,
  slash,
  winLike,
} from "./safetyFloorPaths.mjs";
import { PARSERS } from "./safetyFloorSyntax.mjs";

// Evaluation. Nothing runs: each command is matched to what it would do to files. A variable may
// hold any value assigned to it, so a command is read once for each combination of the values it
// uses, and every reading has to be acceptable.

export const SECRET_REASON = "Safety floor blocked secret or credential access.";
export const docsReason = (documentsWorkFolder) =>
  `Safety floor blocked creating a new entry directly in Documents root; ${
    documentsWorkFolder === null
      ? "the Documents work folder setting could not be confirmed."
      : `place new folders under Documents/${documentsWorkFolder}.`
  }`;
export const DELETE_REASON =
  "Safety floor blocked destructive deletion; archive files or target only a temp folder.";
export const REMOTE_EXEC_REASON =
  "Safety floor blocked executing uninspected remote content; download to a file and inspect it first.";
export const UNREADABLE_REASON =
  "Safety floor could not read this command; split it into simpler commands.";

export class Violation extends Error {}
export const refuse = (reason) => {
  throw new Violation(reason);
};

const MAX_TEXT = 4_000_000;
const READING_COST = 30;
export const newBudget = () => ({ left: 3_000_000 });
export const UNKNOWN = ["$(unknown)"];
export const REMOTE_TAG = "$(\u0003remote)";
export const REMOTE = [REMOTE_TAG];
export const hasRemote = (value) => typeof value === "string" && value.includes(REMOTE_TAG);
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

function spend(st, amount) {
  st.budget.left -= amount;
  if (st.budget.left < 0) throw new RangeError("The command has too many readings");
}

// Calls `read` once for each combination of values that `choose` meets on the way.
function eachReading(st, read) {
  const picks = new Map();
  const results = [];
  for (let more = true; more;) {
    spend(st, READING_COST);
    results.push(read({ ...st, picks }));
    more = false;
    for (const [key, pick] of [...picks].reverse()) {
      pick.at += 1;
      more = pick.at < pick.vals.length;
      if (more) break;
      picks.delete(key);
    }
  }
  return results;
}

// Within a reading, narrows the values behind `key` to the one this reading is about.
function choose(key, vals, st) {
  if (!st.picks || vals.length < 2) return vals;
  if (!st.picks.has(key)) st.picks.set(key, { vals, at: 0 });
  const { vals: all, at } = st.picks.get(key);
  return [all[at]];
}

// Past the limit the values count as unknown too, instead of being dropped unnoticed.
const limit = (vals, unknown = UNKNOWN[0]) =>
  vals.length > MAX_VALUES ? [...vals.slice(-MAX_VALUES), unknown] : vals;

function lookup(name, st) {
  const key = name.toLowerCase();
  const builtin = builtinValue(key, st);
  const vals = st.vars.get(key) ?? (builtin === undefined ? undefined : [builtin]);
  return vals && choose(key, vals, st);
}

export function bind(st, name, vals) {
  const key = name.toLowerCase();
  // An assignment may not run, so the variable may keep what it held.
  const held = st.vars.get(key) ?? (TEMP_NAME_RE.test(key) ? undefined : lookup(key, st)) ?? [];
  st.vars.set(key, limit([...new Set([...held, ...vals])]));
}

// Whole lists, for `"${name[@]}"` and `"$@"`.
export function bindList(st, name, lists) {
  const key = name.toLowerCase();
  st.lists.set(key, limit([...(st.lists.get(key) ?? []), ...lists], UNKNOWN));
}

export function combine(heads, tails) {
  const joined = limit(heads.flatMap((h) => tails.map((t) => h + t)));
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
      const inner = part.inner ? expand(part.inner, { ...st, picks: undefined }) : [];
      if (part.op === "+") return choose(part, ["", ...inner], st);
      const known = lookup(part.name, st);
      if (known || !/[-=]/.test(part.op ?? "")) return known ?? [part.raw];
      return choose(part, [part.raw, ...inner], st);
    }
    case "math":
      expand(part.parts, { ...st, picks: undefined });
      return [part.unused ? "" : "0"];
    case "sub":
      return choose(part, runScript(part.cmds, { ...st, picks: undefined }) ?? [part.raw], st);
    case "block":
      runScript(part.cmds, st);
      return ["{}"];
    case "word":
      return expand(part.parts, st);
    case "member": {
      if (part.index) runScript(part.index, { ...st, picks: undefined });
      const assigned = lookup(part.raw.slice(1), st);
      if (assigned) return assigned;
      const vals = partValues(part.of, st);
      if (vals.some(hasRemote)) return vals;
      if (/^name$/i.test(part.name)) return vals.map((v) => base(slash(v)));
      return part.index || /^(?:fullname|path|pspath|value)$/i.test(part.name) ? vals : [part.raw];
    }
    case "call":
      return choose(part, runMethod(part, st) ?? [part.raw], st);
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
  out = out.map((v) => fillPercent(v, st));
  return braces ? limit(out.flatMap(expandBraces)) : out;
}

const fillPercent = (text, st) =>
  text.replace(/%(\w+)%/g, (all, name) => lookup(name, st)?.[0] ?? all);

// Returns what the script prints when that is known, as for `mktemp -d` or `echo x`.
function runScript(cmds, st, input) {
  let out = input;
  cmds.forEach((cmd, i) => {
    const isPiped = cmd.link === "|" || (i === 0 && input !== undefined);
    // Past anything but `&&`, an earlier `cd` may have failed.
    if (cmd.afterBlock || (i > 0 && cmd.link !== "&&" && cmd.link !== "|")) st.moved = false;
    // Each stage of a pipeline changes folder only for itself.
    const scope = cmd.link === "|" || cmds[i + 1]?.link === "|" ? { ...st } : st;
    out = runCommand(cmd, scope, isPiped ? (out ?? UNKNOWN) : undefined);
    if (cmd.link === "||" || cmd.negated) st.moved = false;
  });
  return cmds.slice(1).every((cmd) => cmd.link === "|") ? out : undefined;
}

function runCommand(cmd, st, piped) {
  const input = cmd.stdin ? expand(cmd.stdin, st) : piped;
  const outerItem = st.vars.get("_");
  if (piped) st.vars.set("_", piped === UNKNOWN ? ["$_"] : piped);
  for (const { name, words: list, from, isArray, appends } of cmd.assigns) {
    if (isArray) {
      const held = (appends && st.lists.get(name.toLowerCase())) || [[]];
      const added = eachReading(st, (reading) => valuesOf(list.flatMap((w) => toArgs(w, reading))));
      bindList(
        st,
        name,
        held.flatMap((items) => added.map((more) => [...items, ...more])),
      );
    }
    const vals = from ? (runScript(from, st) ?? UNKNOWN) : list.flatMap((w) => expand(w.parts, st));
    if (cmd.words.length) checkFiles([asArg(vals)], st);
    if (name) bind(st, name, vals);
  }
  let out;
  if (cmd.group) out = runScript(cmd.group, { ...st }, input);
  else if (cmd.expr) out = runExpression(cmd.expr, st);
  else if (cmd.words.length) out = runWords(cmd.words, st, input);
  for (const { write, parts } of cmd.redirs) {
    const files = expand(parts, st).filter((v) => !/^(?:\/dev\/.*|nul:?|\$null)$/i.test(v));
    checkFiles([asArg(files)], st);
    if (write) checkPlacement(files, st);
  }
  if (piped) st.vars.set("_", outerItem ?? ["$_"]);
  return out;
}

function runWords(list, st, input) {
  const ends = [];
  const outs = eachReading(st, (reading) => {
    const args = list.flatMap((w) => toArgs(w, reading));
    const end = { ...reading, picks: undefined };
    ends.push(end);
    return runArgv(args, end, input);
  });
  // Readings may leave the shell in different folders. The most restricted one stands for all.
  st.cwd = ends.toSorted((a, b) => freedomIn(a) - freedomIn(b))[0].cwd;
  st.moved = ends.every((end) => end.moved);
  if (outs.length === 1 || outs.every((out) => out === undefined)) return outs[0];
  return limit([...new Set(outs.flatMap((out) => out ?? UNKNOWN))]);
}

function freedomIn(st) {
  if (st.cwd === undefined) return 1;
  if (isRemovable("x", { ...st, moved: true })) return 2;
  const isGuarded = /^(?:documents|\.codex|\.gemini|\.claude[^/]*)$/i.test(base(slash(st.cwd)));
  return isGuarded ? 0 : 1;
}

// The arguments one word becomes in a reading: a list gives one for each item, unquoted text is
// split at spaces, and braces multiply what they touch.
function toArgs({ parts, joined }, st) {
  if (parts[0]?.k === "block") {
    const made = runScript(parts[0].cmds, { ...st, picks: undefined });
    return [{ ...asArg(["{}"]), joined, made }];
  }
  let fields = [""];
  let splits = false;
  for (const part of parts) {
    const lists = part.all && st.lists.get(part.name.toLowerCase().replace("*", "@"));
    const [value = ""] = lists ? [] : partValues(part, st);
    const isSplit = !st.ps && !part.q && value !== part.raw && /^(?:var|sub)$/.test(part.k);
    const pieces = lists ? choose(part, lists, st)[0] : isSplit ? value.split(/\s+/) : [value];
    splits ||= pieces.length !== 1;
    fields[fields.length - 1] += pieces[0] ?? "";
    for (const piece of pieces.slice(1)) fields.push(piece);
  }
  const isBare = !st.ps && parts.every((p) => !p.q && /^(?:var|sub)$/.test(p.k));
  if (splits || isBare) fields = fields.filter(Boolean);
  if (parts.some((p) => p.k === "lit" && !p.q && p.v.includes("{"))) {
    fields = limit(fields.flatMap(expandBraces));
  }
  // `$_.Key` reads a property; it never names a file called `Key`.
  const property = st.ps && parts.some((p) => p.k === "member") && fields[0].includes("$");
  return fields.map((field) => ({ ...asArg([fillPercent(field, st)]), joined, property }));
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
    else if (/^download(?:string|data)(?:taskasync)?$/.test(name)) return REMOTE;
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
    case "scriptblock::create":
      return runText("ps", first, st);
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
  const { documentsWorkFolder } = st;
  if (!st.home || documentsWorkFolder === "") return;
  const docs = `${st.home}/Documents`;
  const reason = docsReason(documentsWorkFolder);
  for (const value of values) {
    if (!value || /^[$-]/.test(value) || URL_RE.test(value)) continue;
    if (!ABSOLUTE_RE.test(value) && (mode === "mention" || !st.cwd)) continue;
    const path = resolvePath(value, st.home, st.cwd);
    if (samePath(path, docs, st.ci)) {
      if (mode === "into") refuse(reason);
    } else if (samePath(parentDir(path), docs, st.ci)) {
      if (isWorkFolder(base(path), documentsWorkFolder, st.ci)) continue;
      const isKept =
        mode === "mention" ? GLOB_RE.test(path) || pathExists(path) : isExistingDirectory(path);
      if (!isKept) refuse(reason);
    } else if (
      isDocumentsPlacementViolation(path, st.home, undefined, st.ci, documentsWorkFolder)
    ) {
      refuse(reason);
    }
  }
}

export const isSecretFile = (value, st) =>
  isSecretPath(value, st.home, st.cwd, st.ci || winLike(value), st.dialect === "sh") ||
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
  "path literalpath source destination destinationpath filter filepath outfile include exclude name newname value itemtype type target encoding stream pattern delimiter argumentlist workingdirectory childpath additionalchildpath uri inputobject property first last skip depth credential erroraction errorvariable warningaction warningvariable informationaction outvariable outbuffer pipelinevariable ea ev wa ov".split(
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
    if (raw || !/^-./.test(arg.text)) {
      list = { ...arg, vals: [...arg.vals] };
      pos.push(list);
    } else if (arg.text === "--") raw = true;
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

// A PowerShell cmdlet opens the files piped to it, while a program only gets their names as text.
export function checkPiped({ name, st, input }) {
  const isCmdlet = /^(?:[a-z]+-[a-z]+|cat|type|gc|sls|cp|copy|cpi|mv|move|mi)$/.test(name);
  if (st.ps && input && isCmdlet) checkFiles([asArg(input)], st);
}

export function runOther({ name, args, st, input }) {
  checkFiles(args, st);
  checkPiped({ name, st, input });
  checkPlacement(valuesOf(args), st, "mention");
  return undefined;
}

// Names that mean something else in PowerShell than in sh.
const PS_ALIASES = new Map([
  ["group", "group-object"],
  ["measure", "measure-object"],
  ["select", "select-object"],
  ["sort", "sort-object"],
  ["where", "where-object"],
]);

export function runArgv(args, st, input) {
  if (!args[0]?.text) return undefined;
  const called = commandName(args[0].text);
  // A variable set nowhere is most likely empty in sh, which leaves the next word to run.
  if (st.dialect === "sh" && /^\$\{?\w+\}?$/.test(called)) runArgv(args.slice(1), st, input);
  const name = (st.ps && PS_ALIASES.get(called)) || called;
  // `python3.12` is `python`.
  const run = COMMANDS.get(name) ?? COMMANDS.get(name.replace(/[\d.]+$/, "")) ?? runOther;
  return run({ name, args: args.slice(1), st, input });
}

export function runText(dialect, texts, st) {
  if (texts.some(hasRemote)) refuse(REMOTE_EXEC_REASON);
  let out;
  for (const text of texts) {
    spend(st, text.length);
    out = runScript(PARSERS[dialect](text), { ...st, dialect, ps: dialect === "ps" });
  }
  return out;
}
