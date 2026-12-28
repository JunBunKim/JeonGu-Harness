import {
  URL_RE,
  isDocumentsPlacementViolation,
  isPathWithinRoot,
  isSecretGlob,
  isSecretPath,
  normalizeDocumentsWorkFolder,
  resolvePath,
  winLike,
  words,
} from "./safetyFloorPaths.mjs";
import {
  SECRET_REASON,
  UNREADABLE_REASON,
  Violation,
  asArg,
  checkPlacement,
  checkSecretStore,
  docsReason,
  isSecretFile,
  newBudget,
  refuse,
  requireRemovable,
  runArgv,
  runText,
} from "./safetyFloorEvaluator.mjs";
import "./safetyFloorCommands.mjs";

export { isPathWithinRoot, resolvePath } from "./safetyFloorPaths.mjs";
export { normalizeDocumentsWorkFolder, readSafetyFloorMirror } from "./safetyFloorPaths.mjs";

const FILE_TOOLS = words("Read Write Edit MultiEdit NotebookEdit Glob Grep");
const WRITE_TOOLS = words("Write Edit MultiEdit NotebookEdit");
// "Shell" is a command whose shell the caller does not know, as with Antigravity's run_command.
const SHELL_TOOLS = words("Bash PowerShell Monitor Shell");
const str = (r, k) => (typeof r[k] === "string" && r[k].trim().length > 0 ? r[k] : undefined);

const DIALECTS = { Bash: ["sh"], Monitor: ["sh"], PowerShell: ["ps"] };
const CMDLET_VERBS =
  "Get|Set|New|Remove|Add|Clear|Copy|Move|Rename|Test|Select|Where|ForEach|Sort|Write|Read|Out|Start|Stop|Invoke|Join|Split|Resolve|Import|Export|ConvertTo|ConvertFrom|Push|Pop|Measure|Format|Tee|Expand|Compress|Wait";
const POWERSHELL_RE = new RegExp(
  `\\$env:|\\$_\\b|\` |\\]::|<#|@[({]|\\b(?:if|foreach)\\s*\\(|\\$\\w+\\s+-(?:eq|ne|like|match|replace|split|in|notin|contains)\\b|(?:^|[\\n;|{(=])\\s*(?:\\$\\w+\\s*=|(?:${CMDLET_VERBS})-[a-z]+\\b)`,
  "i",
);
const HERE_STRING_RE = /@['"][ \t]*\r?\n/;
// Every backtick escapes a quote. In sh the first of a pair would open a command instead.
const ESCAPED_QUOTES_RE = /^[^`]*(?:`"[^`]*)+$/;
// Heredocs and compound keywords are errors in PowerShell. Assignments, `${x:-y}`, `{a,b}` and
// Unix filters mean nothing there either, but decide only when nothing says PowerShell.
const POSIX_SYNTAX_RE = /<<-?\s*['"]?\w|(?:^|[;\n])\s*(?:then|do(?!\s*\{)|done|fi|esac)\b/;
const POSIX_HINT_RE =
  /(?:^|[;&|\n(])\s*\w+(?:=|\(\)\s*\{)|\$\{\w+[:%#-]|[\w/]\{[^{}\s]*,[^{}\s]*\}|\\[ ;]|\/dev\/null|\|\s*(?:grep|head|tail|wc|xargs|sed|awk)\b/;

// A tool that does not name its shell runs PowerShell or cmd on Windows and sh elsewhere, so a
// command that could be either is read as both.
function shellDialects(command, st) {
  if (!/^[a-zA-Z]:/.test(st.home)) return ["sh"];
  if (HERE_STRING_RE.test(command)) return ["ps"];
  if (POSIX_SYNTAX_RE.test(command)) return ["sh"];
  if (POWERSHELL_RE.test(command) || ESCAPED_QUOTES_RE.test(command)) return ["ps"];
  return POSIX_HINT_RE.test(command) ? ["sh"] : ["sh", "ps"];
}

const newShell = (st) => ({ ...st, vars: new Map(), lists: new Map() });

function checkShell(command, dialects, st) {
  for (const dialect of dialects) runText(dialect, [command], newShell(st));
}

// The verb may come after any underscore in Antigravity's `mcp_server_tool`, because the server's
// name can hold them too. Everywhere else the tool's own name starts with it.
function toolActions(toolName) {
  const name = toolName.replaceAll(/([a-z])([A-Z])/g, "$1_$2").toLowerCase();
  if (name.startsWith("mcp__")) return [name.split("__").slice(2).join("_")];
  if (!name.startsWith("mcp_")) return [name];
  const parts = name.split("_").slice(2);
  return parts.map((_, i) => parts.slice(i).join("_"));
}

const PATH_KEY_RE =
  /(?:path|file|filename|dir|directory|folder|uri|source|destination|src|dest)s?$/;

// Other tools, MCP servers included, are judged by their name and their path arguments.
function checkOtherTool(toolName, toolInput, st) {
  const paths = [];
  const collect = (value, key, depth) => {
    if (typeof value === "string") {
      if (!value.trim() || URL_RE.test(value)) return;
      if (!PATH_KEY_RE.test(key.replace(/[-_]/g, "").toLowerCase())) return;
      paths.push({ value, isSource: /^(?:from|source|src|old)/i.test(key) });
    } else if (value !== null && typeof value === "object" && depth < 4) {
      for (const [name, inner] of Object.entries(value)) {
        collect(inner, Array.isArray(value) ? key : name, depth + 1);
      }
    }
  };
  collect(toolInput, "", 0);
  if (paths.some((p) => isSecretFile(p.value, st))) refuse(SECRET_REASON);
  const actions = toolActions(toolName);
  const does = (re) => actions.some((action) => re.test(action));
  const isRemote = str(toolInput, "repo") !== undefined || str(toolInput, "owner") !== undefined;
  if (paths.length && !isRemote) {
    if (does(/^(?:delete|remove|unlink|rm|rmdir)(?:[_-]|$)/)) {
      requireRemovable(
        paths.map((p) => p.value),
        st,
      );
    } else if (does(/^(?:write|create|edit|append|move|copy|rename|save|mkdir|make)(?:[_-]|$)/)) {
      checkPlacement(
        paths.filter((p) => !p.isSource).map((p) => p.value),
        st,
      );
    }
  }
  const program = toolInput.command ?? toolInput.cmd;
  if (!program || !toolName.startsWith("mcp_")) return;
  const argv = [program, toolInput.args].flat().filter((v) => typeof v === "string" && v.trim());
  if (argv.length > 1)
    runArgv(
      argv.map((v) => asArg([v])),
      newShell(st),
    );
  else for (const command of argv) checkShell(command, shellDialects(command, st), st);
}

export function evaluateClaudeSafetyFloor(input) {
  const rp = input.rolePolicy;
  const denied = rp?.disallowedTools ?? [];
  // Monitor runs Bash commands, so a role without Bash may not use it either.
  if (denied.includes(input.toolName) || (input.toolName === "Monitor" && denied.includes("Bash")))
    return { reason: `Role policy blocked "${input.toolName}".` };
  if (rp?.readOnly && (WRITE_TOOLS.has(input.toolName) || SHELL_TOOLS.has(input.toolName)))
    return { reason: `Role policy readOnly blocked "${input.toolName}".` };

  const normHome = input.userHome ? resolvePath(input.userHome, "").replace(/\/+$/, "") : "";
  const ci = winLike(input.userHome);
  // A caller that leaves the folder out must not turn the Documents rule off.
  const folder = normalizeDocumentsWorkFolder(input.documentsWorkFolder);

  if (FILE_TOOLS.has(input.toolName)) {
    const paths = ["file_path", "notebook_path", "path"]
      .map((k) => str(input.toolInput, k))
      .filter((v) => v !== undefined);
    if (paths.some((p) => isSecretPath(p, normHome, input.cwd, ci || winLike(p)))) {
      return { reason: SECRET_REASON };
    }
    const globKey = input.toolName === "Glob" ? "pattern" : input.toolName === "Grep" ? "glob" : "";
    const glob = globKey ? str(input.toolInput, globKey) : undefined;
    const listsNames = input.toolName === "Glob" && /(?:^|[\\/])\*+$/.test(glob ?? "");
    if (
      glob !== undefined &&
      !glob.startsWith("!") &&
      (isSecretGlob(glob) ||
        (!listsNames &&
          isSecretPath(
            glob,
            normHome,
            paths[0] ?? input.cwd,
            ci || winLike(glob),
            input.toolName === "Glob",
          )))
    ) {
      return { reason: SECRET_REASON };
    }
    if (WRITE_TOOLS.has(input.toolName) && normHome) {
      if (
        paths.some((p) =>
          isDocumentsPlacementViolation(p, normHome, input.cwd, ci || winLike(p), folder),
        )
      ) {
        return { reason: docsReason(folder) };
      }
    }
    const roots = rp?.writeRoots;
    const inRoot = (p) => roots.some((r) => isPathWithinRoot(p, r, normHome, input.cwd, ci));
    if (WRITE_TOOLS.has(input.toolName) && roots && (!paths.length || !paths.every(inRoot)))
      return { reason: "Role policy blocked write outside allowed writeRoots." };
    return null;
  }

  const st = {
    home: normHome,
    ci,
    cwd: input.cwd,
    moved: false,
    ps: false,
    budget: newBudget(),
    documentsWorkFolder: folder,
  };
  try {
    if (SHELL_TOOLS.has(input.toolName)) {
      const command = str(input.toolInput, "command");
      if (command === undefined) return null;
      if (input.cwd) checkSecretStore([input.cwd], st);
      checkShell(command, DIALECTS[input.toolName] ?? shellDialects(command, st), st);
    } else checkOtherTool(input.toolName, input.toolInput, st);
  } catch (err) {
    return { reason: err instanceof Violation ? err.message : UNREADABLE_REASON };
  }
  return null;
}
