import * as NodeFS from "node:fs";

export const words = (s) => new Set(s.split(" "));
export const NONE = new Set();
const ALLOWED_ENV = words(".env.example .env.sample .env.template");
const SECRET_NAME_RE = /^(?:\.env(?:\..+)?|id_(?:rsa|ed25519)|\.dpapi|[^/]+\.(?:dpapi|pem|key))$/;
export const SECRET_STORE_RE = /(?:^|\/)\.(?:t3|jeongu)\/userdata\/secrets(?:\/|$)/i;
const PROVIDER_CRED_RE =
  /^(?:\.claude[^/]*\/\.credentials\.json|\.codex\/auth\.json|\.gemini\/oauth_creds\.json)$/;
// What a glob or a folder listing under the home folder may turn up.
const HOME_SECRETS = [
  ".claude/.credentials.json",
  ".codex/auth.json",
  ".gemini/oauth_creds.json",
  ".jeongu/userdata/secrets/x",
  ".t3/userdata/secrets/x",
];
// A glob asks for secrets when it matches one of the first names and none of the second.
const SECRET_NAMES = ".env .env.local .env.production id_rsa id_ed25519 x.pem x.key x.dpapi".split(
  " ",
);
const ORDINARY_NAMES =
  "index.ts env.ts x.py x.png x.kt package.json readme.md .gitignore .eslintrc.json x".split(" ");
const HOME_RE =
  /^(?:~|%userprofile%|%home%|%homedrive%%homepath%|\$(?:env:userprofile|\{env:userprofile\}|env:home|userprofile|\{userprofile\}|home|\{home\}))(?=\/|$)/i;
export const GLOB_RE = /[*?[]/;
export const URL_RE = /^(?!file:)[a-z][\w+.-]+:\/\//i;
export const ABSOLUTE_RE = /^(?:[a-zA-Z]:|[/\\~])/;
export const MAX_VALUES = 100;

const stripQ = (s) => s.trim().replace(/^(['"])(.*)\1$/, "$2");
export const slash = (s) => s.replaceAll("\\", "/");
export const winLike = (s) => /^[a-zA-Z]:/.test(s) || s.includes("\\");
export const base = (p) => {
  const t = p.replace(/\/+$/, "");
  return t.slice(t.lastIndexOf("/") + 1);
};

// Git Bash, Cygwin, WSL, file URL, device and admin-share spellings of a drive path.
const nativeDrive = (p) =>
  p
    .replace(/^file:\/\/(?:localhost)?(?=\/)/i, "")
    .replace(/^\/\/[?.]\/(?=[a-zA-Z]:)/, "")
    .replace(/^\/\/(?:localhost|127\.0\.0\.1)\/([a-zA-Z])\$(?=\/|$)/i, "$1:")
    .replace(/^\/(?:cygdrive\/|mnt\/)?([a-zA-Z]):?(?=\/|$)/, (_, drive) => `${drive}:`);

export function resolvePath(raw, normHome, cwd) {
  const native = (p) => {
    const expanded = normHome ? slash(p).replace(HOME_RE, () => normHome) : slash(p);
    return /^[a-zA-Z]:/.test(normHome) ? nativeDrive(expanded) : expanded;
  };
  const exp = native(stripQ(raw));
  const abs = /^[a-zA-Z]:(?:\/|$)/.test(exp) || exp.startsWith("/");
  const s = !abs && cwd ? `${native(cwd)}/${exp}` : exp;
  const m = /^([a-zA-Z]:|\/\/[^/]+\/[^/]+)?(?:\/(.*))?$/s.exec(s);
  const prefix = m?.[1] ? `${m[1]}/` : s.startsWith("/") ? "/" : "";
  const rest = m?.[1] ? (m[2] ?? "") : s.startsWith("/") ? s.slice(1) : s;
  const parts = [];
  for (const seg of rest.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (parts.length > 0 && parts.at(-1) !== "..") parts.pop();
      else if (!prefix) parts.push("..");
    } else parts.push(seg);
  }
  return prefix ? `${prefix}${parts.join("/")}` : parts.join("/");
}

export function parentDir(p) {
  const t = p.replace(/\/+$/, "");
  const i = t.lastIndexOf("/");
  if (i <= 0) return i === 0 ? "/" : "";
  const d = t.slice(0, i);
  return /^[a-zA-Z]:$/.test(d) ? `${d}/` : d;
}

export const isSecretName = (name) => {
  const l = name.toLowerCase();
  return !!l && !ALLOWED_ENV.has(l) && SECRET_NAME_RE.test(l);
};

export function expandBraces(text) {
  let out = [text];
  for (let again = true; again;) {
    again = false;
    out = out
      .flatMap((v) => {
        const m = /\{([^{}]*,[^{}]*)\}/.exec(v);
        if (!m) return [v];
        again = true;
        const tail = v.slice(m.index + m[0].length);
        return m[1].split(",").map((alt) => `${v.slice(0, m.index)}${alt}${tail}`);
      })
      .slice(0, MAX_VALUES);
  }
  return out;
}

function globToRegExp(glob, star = "[^/]*") {
  const body = glob.replace(/\*\*+\/|\*+|\?|\[[^\]]+\]|[^*?[]+|\[/g, (t) => {
    if (t.endsWith("*/")) return "(?:.*/)?";
    if (t[0] === "*") return t.length > 1 ? ".*" : star;
    if (t === "?" || (t[0] === "[" && t.length > 1)) return "[^/]";
    return t.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");
  });
  return new RegExp(`^${body}$`, "s");
}

export const isSecretGlob = (pattern) =>
  !pattern.startsWith("!") &&
  expandBraces(slash(pattern).toLowerCase())
    .flatMap((p) => p.split("/"))
    .some((seg) => {
      if (!GLOB_RE.test(seg)) return isSecretName(seg);
      const re = globToRegExp(seg);
      return SECRET_NAMES.some((n) => re.test(n)) && !ORDINARY_NAMES.some((n) => re.test(n));
    });

// `skipsDotfiles` is for shells whose `*` leaves out names that start with a dot.
export function isSecretPath(raw, normHome, cwd, ci, skipsDotfiles = false) {
  if (!stripQ(raw)) return false;
  // Windows opens `.env.`, `.env ` and `.env::$DATA` as `.env`.
  const res = resolvePath(raw, normHome, cwd)
    .replace(/::\$data$/i, "")
    .replace(/(?<=[^./])[. ]+(?=\/|$)/g, "");
  if (isSecretName(base(res)) || SECRET_STORE_RE.test(res)) return true;
  if (!normHome) return false;
  const [path, home] = ci ? [res.toLowerCase(), normHome.toLowerCase()] : [res, normHome];
  if (!path.startsWith(`${home}/`)) return false;
  const rel = path.slice(home.length + 1);
  if (!GLOB_RE.test(rel)) return PROVIDER_CRED_RE.test(rel);
  const re = globToRegExp(
    rel.replace(/^\.claude[^/*?[]*(?=\/)/, ".claude"),
    skipsDotfiles ? "(?!(?<=/)\\.)[^/]*" : undefined,
  );
  return HOME_SECRETS.some((name) => re.test(name));
}

export function isPathWithinRoot(a, b, home = "", cwd, ci = false) {
  const n = (s) => resolvePath(s, home, cwd) || (stripQ(s) ? "." : "");
  const fold = ci || winLike(a) || winLike(b);
  const [t, r] = fold ? [n(a).toLowerCase(), n(b).toLowerCase()] : [n(a), n(b)];
  if (!t || !r) return false;
  if (r === ".") return t === "." || !/^(?:\/|[a-zA-Z]:|\.\.(?:\/|$))/.test(t);
  return r === "/" || /^[a-zA-Z]:\/$/.test(r) ? t.startsWith(r) : t === r || t.startsWith(`${r}/`);
}

// Same rule as DocumentsWorkFolder in @t3tools/contracts/managedPolicy, which hooks cannot import.
export function normalizeDocumentsWorkFolder(raw) {
  if (typeof raw !== "string" || /[\p{Cc}\p{Cs}]/u.test(raw)) return null;
  const folder = raw.trim();
  return /[\\/:]|\.$/.test(folder) ? null : folder;
}

/** The folder in the mirror SafetyFloorSettingsService writes, or null unless it is exactly that. */
export function readSafetyFloorMirror(mirrorPath) {
  try {
    const bytes = NodeFS.readFileSync(mirrorPath);
    const mirror = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (Object.keys(mirror).sort().join() !== "documentsWorkFolder,status") return null;
    const folder = mirror.documentsWorkFolder;
    return mirror.status === "ok" && normalizeDocumentsWorkFolder(folder) === folder
      ? folder
      : null;
  } catch {
    return null;
  }
}

export const pathExists = (path) => NodeFS.existsSync(path);
export const samePath = (a, b, ci) => (ci ? a.toLowerCase() === b.toLowerCase() : a === b);

// Only the work folder may be created in Documents. A folder of null was not confirmed, so nothing
// is exempt, while "" turns the rule off.
export const isWorkFolder = (name, folder, ci) => folder !== null && samePath(name, folder, ci);

export function isDocumentsPlacementViolation(raw, normHome, cwd, ci, documentsWorkFolder) {
  if (documentsWorkFolder === "" || !stripQ(raw)) return false;
  const resolved = resolvePath(raw, normHome, cwd);
  // A device or network path is never in Documents, and probing one can block for seconds.
  if (resolved.startsWith("//")) return false;
  const docs = `${normHome}/Documents`;
  if (samePath(parentDir(resolved), docs, ci)) return true;
  const [top] = resolved.slice(docs.length + 1).split("/");
  const isInDocs = samePath(resolved.slice(0, docs.length + 1), `${docs}/`, ci);
  const isExempt = isWorkFolder(top, documentsWorkFolder, ci);
  if (isInDocs && !isExempt && !pathExists(`${docs}/${top}`)) return true;
  // Otherwise the path may still reach Documents through a link.
  const realNorm = (p) => {
    try {
      return slash(NodeFS.realpathSync(p)).replace(/\/+$/, "");
    } catch {
      return p;
    }
  };
  let probe = resolved.replace(/\/+$/, "");
  let missing = null;
  while (probe) {
    try {
      NodeFS.lstatSync(probe);
      break;
    } catch (err) {
      if (err?.code !== "ENOENT") return false;
    }
    const parent = parentDir(probe);
    if (!parent || parent === probe) return false;
    missing = base(probe);
    probe = parent;
  }
  return (
    missing !== null &&
    samePath(realNorm(probe), realNorm(docs), ci) &&
    !isWorkFolder(missing, documentsWorkFolder, ci)
  );
}

export function isExistingDirectory(path) {
  try {
    return NodeFS.statSync(path).isDirectory();
  } catch {
    return false;
  }
}
