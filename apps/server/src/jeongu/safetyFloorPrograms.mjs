import { MAX_VALUES } from "./safetyFloorPaths.mjs";
import {
  REMOTE_EXEC_REASON,
  SECRET_REASON,
  asArg,
  builtinValue,
  checkPlacement,
  combine,
  hasRemote,
  isSecretFile,
  joinPaths,
  refuse,
  requireRemovable,
  runArgv,
  runText,
  tempRoot,
} from "./safetyFloorEvaluator.mjs";

const JS_TOKEN_RE =
  /\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\[\s\S]|[^"\\\n])*"|'(?:\\[\s\S]|[^'\\\n])*'|`(?:\\[\s\S]|[^`\\])*`/g;
const PY_TOKEN_RE =
  /#[^\n]*|[rbfu]{0,2}(?:"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\[\s\S]|[^"\\\n])*"|'(?:\\[\s\S]|[^'\\\n])*')/gi;
// A string literal becomes `\u0001<index>\u0002`, so code patterns never match inside one.
const L = "\\u0001(\\d+)\\u0002";
const OWNER = `(?:\\w+\\s*\\.\\s*)*`;
const START = "(?<![\\w$.\\u0002)])";
const codeRe = (source) => new RegExp(source, "g");
const LITERAL_RE = codeRe(L);
const MODULE_RE = codeRe(
  `(?<![\\w$])(?:require|__import__|(?:importlib\\.)?import_module)\\s*\\(\\s*${L}\\s*\\)`,
);
const ENV_RE = codeRe(
  `\\bprocess\\.env\\.(\\w+)|\\b(?:process\\.env|os\\.environ|ENV)\\s*\\[\\s*${L}\\s*\\]|\\bos\\.(?:environ\\.get|getenv)\\s*\\(\\s*${L}\\s*\\)`,
);
const TEMP_CALL_RE = codeRe(`${START}${OWNER}(?:tmpdir|gettempdir)\\s*\\(\\s*\\)`);
const HOME_CALL_RE = codeRe(`${START}(?:Path\\s*\\.\\s*home|${OWNER}homedir)\\s*\\(\\s*\\)`);
const MAKE_TEMP_RE = codeRe(
  `${START}${OWNER}(?:mkdtemp(?:Sync)?|mktmpdir)\\s*\\(\\s*(?:${L})?[^()]*\\)`,
);
const SAME_PATH_RE = codeRe(
  `${START}${OWNER}(?:Path|PurePath|Pathname|Pathname\\.new|expanduser|expandvars|abspath|realpath|normalize)\\s*\\(\\s*${L}\\s*\\)`,
);
const PARENS_RE = codeRe(`(?<![\\w$.\\u0002)]\\s?)\\(\\s*${L}\\s*\\)`);
const JOIN_RE = codeRe(
  `${START}${OWNER}(?:join|resolve)\\s*\\(\\s*(${L}(?:\\s*,\\s*${L})*)\\s*,?\\s*\\)`,
);
const CONCAT_RE = codeRe(`${L}\\s*([+/])\\s*${L}`);
const ASSIGN_RE = codeRe(`(?<![\\w.])(\\w+)\\s*=\\s*(\\u0001\\d+\\u0002)\\s*(?=[;\\n]|$)`);

const DELETE_CALLS = {
  js: /(?:\b(?:rmSync|rmdirSync|unlinkSync|rimraf(?:Sync|\s*\.\s*\w+)?|removeSync|emptyDirSync|unlink|rmdir)|(?<![\w$])rm|\b(?:fs\w*|Deno)\s*\.\s*remove|\bfile\s*\([^()]*\)\s*\.\s*delete)\s*\(/g,
  py: /(?:\b(?:rmtree|unlink|rmdir|removedirs)|\bos\s*\.\s*remove|(?<![\w.]|\.\s|def\s)remove)\s*\(/g,
  rb: /\b(?:FileUtils\s*\.\s*(?:rm\w*|remove\w*)|(?:File|Dir)\s*\.\s*(?:delete|unlink|rmdir)|rmtree)\b\s*\(?/g,
  pl: /(?<![\w$@%>-])(?:unlink|rmtree|remove_tree|rmdir)\b\s*\(?/g,
  php: /\b(?:unlink|rmdir)\s*\(/g,
};
const RUN_CALL_RE =
  /(?<![\w$])(?:system|popen|run|call|check_call|check_output|getoutput|exec|execSync|execFile|execFileSync|spawn|spawnSync|execa(?:Sync|Command)?)\s*\(/gi;
const FILE_CALL_RE =
  /(?:^|\.)(?:open\w*|read\w*|write\w*|append\w*|load\w*|copy\w*|cp\w*|create\w*|rename\w*|move\w*|touch|mkdir\w*|makedirs|ensure\w*|output\w*|save\w*|file|config|parse|slurp|include|require|glob\w*)$/i;
const TEXT_CALL_RE =
  /(?:^|\.)(?:replace\w*|re\.sub|split|includes|startsWith|endsWith|startswith|endswith|match\w*|search|test|indexOf|index|find\w*|count|strip)$|^\.join$/;

// Replaces strings with markers and drops comments, then folds path arithmetic such as
// `path.join(os.tmpdir(), "x")` into a single marker.
function foldCode(code, lang, st) {
  const literals = [];
  const put = (value) => `\u0001${literals.push(value) - 1}\u0002`;
  const valuesIn = (part) => [...part.matchAll(LITERAL_RE)].map((m) => literals[Number(m[1])]);
  const isJs = lang === "js" || lang === "php";
  let text = code
    .replaceAll(/[\u0001\u0002]/g, "")
    .replace(isJs ? JS_TOKEN_RE : PY_TOKEN_RE, (token) => {
      const m = /^([a-z]*)("""|'''|["'`])([\s\S]*)\2$/i.exec(token);
      if (!m) return " ";
      const [, prefix, , body] = m;
      const value = /r/i.test(prefix) ? body : body.replace(/\\(?:([\\"'`])|\r?\n)/g, "$1");
      return put(/f/i.test(prefix) ? value.replace(/(?<!\{)\{(?!\{)/g, "${") : value);
    })
    .replace(/\s+/g, (space) => (space.includes("\n") ? "\n" : " "))
    .replace(MODULE_RE, (all) => {
      const name = valuesIn(all)[0].replace(/^node:/, "");
      return /^[\w/-]+$/.test(name) ? name.replace(/\W/g, "_") : all;
    });
  for (let pass = 0, before; pass < 8 && before !== text; pass += 1) {
    before = text;
    text = text
      .replace(ENV_RE, (all, name) => {
        const value = builtinValue((name ?? valuesIn(all)[0]).toLowerCase(), st);
        return value === undefined ? all : put(value);
      })
      .replace(TEMP_CALL_RE, () => put(tempRoot(st)))
      .replace(HOME_CALL_RE, (all) => (st.home ? put(st.home) : all))
      .replace(MAKE_TEMP_RE, (all) =>
        put(isJs ? `${valuesIn(all).at(-1) ?? "$"}x` : `${tempRoot(st)}/x`),
      )
      .replace(SAME_PATH_RE, (all) => put(valuesIn(all)[0]))
      .replace(PARENS_RE, (all) => put(valuesIn(all)[0]))
      .replace(JOIN_RE, (_, list) => {
        const [head, ...tails] = valuesIn(list);
        return put(tails.reduce((paths, next) => joinPaths(paths, [next]), [head])[0]);
      })
      .replace(CONCAT_RE, (all, a, op, b) => {
        const [left, right] = [[literals[Number(a)]], [literals[Number(b)]]];
        if (op === "+") return put(combine(left, right)[0]);
        return lang === "py" ? put(joinPaths(left, right)[0]) : all;
      });
    // A name assigned exactly once is replaced by its value, assignment included.
    for (const [, name, value] of [...text.matchAll(ASSIGN_RE)].slice(0, MAX_VALUES)) {
      const assigned = codeRe(
        `(?<![\\w.])${name}\\s*[-+]?=(?!=)|\\b(?:for|as)\\s+${name}\\b|\\b${name}\\s+in\\b`,
      );
      if ((text.match(assigned) ?? []).length !== 1) continue;
      text = text
        .replace(codeRe(`(?<![\\w.])${name}\\s*=\\s*${value}`), "")
        .replace(codeRe(`(?<![\\w.])${name}(?!\\w|\\s*=(?!=)|\\s*:)`), value);
    }
  }
  return { text, literals };
}

export function runCode(code, lang, st) {
  if (hasRemote(code)) refuse(REMOTE_EXEC_REASON);
  const { text, literals } = foldCode(code, lang, st);
  const literal = (index) => literals[Number(index)];

  for (const m of text.matchAll(DELETE_CALLS[lang] ?? /$^/g)) {
    const end = m.index + m[0].length;
    const receiver = /\u0001(\d+)\u0002\s*\.\s*$/.exec(
      text.slice(Math.max(0, m.index - 40), m.index),
    );
    const argument = /^\s*\u0001(\d+)\u0002\s*(?:[,)\];\n]|$|or\b|if\b)/.exec(
      text.slice(end, end + 80),
    );
    const target = receiver ?? argument;
    requireRemovable(target ? [literal(target[1])] : [], st);
  }

  for (const m of text.matchAll(RUN_CALL_RE)) {
    const start = m.index + m[0].length;
    let end = start;
    for (let depth = 1; end < Math.min(text.length, start + 4000); end += 1) {
      if (text[end] === "(") depth += 1;
      else if (text[end] === ")") depth -= 1;
      if (depth === 0) break;
    }
    const items = text
      .slice(start, end)
      .replace(/[[\]]/g, "")
      .split(",")
      .map((item) => item.trim())
      .filter((item) => item && !/^(?:\{|\w+\s*[=:])/.test(item))
      .map((item) => {
        const known = /^\u0001(\d+)\u0002(\s*\S)?/.exec(item);
        return known ? `${literal(known[1])}${known[2] ? " $x" : ""}` : "$x";
      });
    if (!items.length || items[0].startsWith("$x")) continue;
    if (items.length === 1 || /\s/.test(items[0])) runText("sh", [items[0]], st);
    else {
      runArgv(
        items.map((v) => asArg([v])),
        { ...st, ps: false },
      );
    }
  }
  for (const m of text.matchAll(/(?<![\w$])\$\s*\u0001(\d+)\u0002/g)) {
    runText("sh", [literal(m[1])], st);
  }

  const usesFiles = [...text.matchAll(/([\w$.]+)\s*\(/g)].some((m) => FILE_CALL_RE.test(m[1]));
  const calls = [];
  for (const m of text.matchAll(/([\w$.]*)\s*\(|\)|\u0001(\d+)\u0002/g)) {
    if (m[0] === ")") calls.pop();
    else if (m[2] === undefined) calls.push(m[1]);
    else {
      const value = literal(m[2]);
      const named = calls.filter(
        (name) => name && !/^(?:in|of|if|for|while|and|or|not|return)$/.test(name),
      );
      if (!opensLiteral(text, m, named, usesFiles, value)) continue;
      if (isSecretFile(value, st)) refuse(SECRET_REASON);
      checkPlacement([value], st, "mention");
    }
  }
}

// Whether a string is used as a file name, rather than compared, printed or replaced.
function opensLiteral(text, { index, 0: marker }, named, usesFiles, value) {
  const after = text.slice(index + marker.length, index + marker.length + 40);
  if (/^\s*\.\s*(?:open|read|write|touch|mkdir|rename|replace)\w*\s*\(/.test(after)) return true;
  if (named.length) {
    return !TEXT_CALL_RE.test(named.at(-1)) && named.some((name) => FILE_CALL_RE.test(name));
  }
  // Outside any call, only a value some file call may pick up counts.
  if (!usesFiles || /^[\w$]+(?:\.[\w$]+)*\.(?:key|pem)$/i.test(value)) return false;
  if (/^\s*(?:[=!]=|:|in\b|not\s+in\b)/.test(after)) return false;
  const before = text
    .slice(Math.max(0, index - 200), index)
    .replace(/(?:\u0001\d+\u0002\s*,\s*)+$/, "");
  const list = /(?<![\w.])(\w+)\s*=\s*[[({]\s*$/.exec(before)?.[1];
  if (list) {
    return new RegExp(
      `\\bfor\\b[^\\n]*\\b(?:in|of)\\s+${list}\\b|\\b${list}\\s*(?:\\[|\\.\\s*(?:forEach|map)\\b)`,
    ).test(text);
  }
  const isLooped = /\bfor\s+[\w, ]+\s+in\s*[[({]*\s*$/.test(before);
  return isLooped || !/(?:[=!]==?|\bin|[\w)\]\u0002]\[)\s*[[({]*\s*$/.test(before);
}
