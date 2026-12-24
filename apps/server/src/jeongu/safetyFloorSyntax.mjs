import { words } from "./safetyFloorPaths.mjs";

// Each parser returns { words, redirs, assigns, stdin?, group?, expr?, link } in running order.
// `link` is the operator before the command: "|", "&&", "||" or "" for any other separator.
// A word holds parts: literal text, a variable, arithmetic, nested commands (sub, block), or a
// PowerShell type, member or method call.

const lit = (v, q = true) => ({ k: "lit", v, q });
// sh commands also have `negated` after `!`, and `afterBlock` after a block that may not have run.
const newCommand = (link = "") => ({ words: [], redirs: [], assigns: [], link });

function cursor(src) {
  const c = {
    i: 0,
    at(re) {
      re.lastIndex = c.i;
      return re.exec(src);
    },
    take(re) {
      const m = c.at(re);
      if (m) c.i += m[0].length;
      return m;
    },
  };
  return c;
}

const SH_KEYWORDS = words("if then elif else fi while until do done { } ! coproc");
const SH_WINDOWS_WORD_RE = /(?:[a-zA-Z]:|%\w+%|\$\{?(?:env:)?\w+\}?|~|\.{1,2})\\[\w.%-]/iy;
const SH_BREAK_RE = /[\s;|&<>()]/;
const SH_PARAMETER_RE = /^\$\{(?:env:)?(\w+|[@*])(\[[^\]]*\])?(?:(:?[-=+?])|%%?\/)?([\s\S]*)\}$/i;

function lexShell(src) {
  const c = cursor(src);
  const pending = [];

  function skipBalanced(open, close) {
    let depth = 0;
    do {
      if (src[c.i] === open) depth += 1;
      else if (src[c.i] === close) depth -= 1;
      else if (src[c.i] === "\\") c.i += 1;
      c.i += 1;
    } while (c.i < src.length && depth > 0);
  }

  function dollar(parts, q) {
    const start = c.i;
    const next = src[c.i + 1];
    if (src.startsWith("$((", c.i)) {
      c.i += 1;
      const math = arithmetic(q);
      if (math) {
        parts.push(math);
        return;
      }
      c.i = start;
    }
    if (next === "(") {
      c.i += 2;
      const cmds = script(")");
      parts.push({ k: "sub", cmds, raw: src.slice(start, c.i), q });
    } else if (next === "'" && !q) {
      const [, body] = c.take(/\$'((?:\\[\s\S]|[^'\\])*)'?/y);
      const escapes = { n: "\n", t: "\t", r: "\r" };
      parts.push(lit(body.replace(/\\([\s\S])/g, (_, e) => escapes[e] ?? e)));
    } else if (next === "{") {
      c.i += 1;
      skipBalanced("{", "}");
      const raw = src.slice(start, c.i);
      const [, name, index = name, op, rest] = SH_PARAMETER_RE.exec(raw) ?? [];
      // `${x#a}`, `${x/a/b}` and the like change the value, so it is no longer known.
      const isKnown = name && (op || !rest);
      const inner = lexShell(rest ?? raw.slice(2, -1)).text();
      const all = /^\[?[@*]\]?$/.test(index ?? "");
      if (/[$`]/.test(index ?? ""))
        parts.push({ k: "math", parts: lexShell(index).text(), unused: true });
      parts.push({ k: "var", name: isKnown ? name : "", raw, op: op?.at(-1), inner, all, q });
    } else {
      const m = c.take(/\$(?:env:(\w+)|([a-z_]\w*|\d|[@*#?$!-]))/iy);
      const name = m?.[1] ?? m?.[2];
      if (m) parts.push({ k: "var", name, raw: m[0], all: /[@*]/.test(name), q });
      else {
        parts.push(lit("$", q));
        c.i += 1;
      }
    }
  }

  // Reads `((…))`, or nothing when it turns out to be a subshell inside another.
  function arithmetic(q) {
    const start = c.i;
    skipBalanced("(", ")");
    const body = src.slice(start + 1, c.i - 1);
    if (body.endsWith(")")) return { k: "math", parts: lexShell(body).text(), q };
    c.i = start;
    return null;
  }

  function backtick(parts, q) {
    let raw = "";
    for (c.i += 1; c.i < src.length && src[c.i] !== "`"; c.i += 1) {
      if (src[c.i] === "\\" && /[$`\\]/.test(src[c.i + 1] ?? "")) c.i += 1;
      raw += src[c.i];
    }
    c.i += 1;
    parts.push({ k: "sub", cmds: lexShell(raw).script(), raw: `$(${raw})`, q });
  }

  // Double-quoted text up to `close`, or an unquoted heredoc body when there is no `close`.
  function expandable(parts, close) {
    let buf = "";
    const flush = () => {
      if (buf) parts.push(lit(buf));
      buf = "";
    };
    while (c.i < src.length && src[c.i] !== close) {
      const ch = src[c.i];
      if (ch === "\\" && /[$`"\\\n]/.test(src[c.i + 1] ?? "")) {
        if (src[c.i + 1] !== "\n") buf += src[c.i + 1];
        c.i += 2;
      } else if (ch === "$" || ch === "`") {
        flush();
        if (ch === "$") dollar(parts, true);
        else backtick(parts, true);
      } else {
        buf += ch;
        c.i += 1;
      }
    }
    flush();
    c.i += 1;
  }

  function word() {
    const parts = [];
    let buf = "";
    const flush = () => {
      if (buf) parts.push(lit(buf, false));
      buf = "";
    };
    // Bash drops these backslashes, but the command means the Windows path it spells.
    const windows = c.at(SH_WINDOWS_WORD_RE) !== null;
    while (c.i < src.length) {
      const ch = src[c.i];
      if (/[<>]/.test(ch) && src[c.i + 1] === "(" && !parts.length && !buf) {
        c.i += 2;
        parts.push({ k: "sub", cmds: script(")"), raw: "/dev/fd/63" });
      } else if (SH_BREAK_RE.test(ch)) break;
      else if (ch === "\\") {
        if (c.take(/\\\r?\n/y)) continue;
        if (windows && /[^\s"'$;()*?&|<>]/.test(src[c.i + 1] ?? " ")) {
          buf += ch;
          c.i += 1;
          continue;
        }
        flush();
        parts.push(lit(src[c.i + 1] ?? ""));
        c.i += 2;
      } else if (ch === "'") {
        flush();
        const close = src.indexOf("'", c.i + 1);
        const end = close < 0 ? src.length : close;
        parts.push(lit(src.slice(c.i + 1, end)));
        c.i = end + 1;
      } else if (ch === '"' || (ch === "$" && src[c.i + 1] === '"')) {
        flush();
        parts.push(lit(""));
        c.i += ch === "$" ? 2 : 1;
        expandable(parts, '"');
      } else if (ch === "$" || ch === "`") {
        flush();
        if (ch === "$") dollar(parts, false);
        else backtick(parts, false);
      } else {
        buf += ch;
        c.i += 1;
      }
    }
    flush();
    return parts;
  }

  function readHeredocs() {
    for (const { cmd, strip, delimiter, quoted } of pending.splice(0)) {
      let body = "";
      while (c.i < src.length) {
        const newline = src.indexOf("\n", c.i);
        const end = newline < 0 ? src.length : newline;
        const raw = src.slice(c.i, end).replace(/\r$/, "");
        const line = strip ? raw.replace(/^\t+/, "") : raw;
        // `$(cat <<EOF … EOF)` may close the substitution on the delimiter line.
        if (line.startsWith(delimiter) && /^(?:\s*\)|$)/.test(line.slice(delimiter.length))) {
          c.i += raw.length - line.length + delimiter.length;
          break;
        }
        body += `${line}\n`;
        c.i = Math.min(end + 1, src.length);
      }
      cmd.stdin = quoted ? [lit(body)] : lexShell(body).text();
    }
  }

  function redirect(cmd) {
    const [op] = c.take(/&>>?|<<<|<<-?|<>|[<>]&|>\||>>|<|>/y);
    c.take(/[ \t]+/y);
    const start = c.i;
    const target = word();
    const raw = src.slice(start, c.i);
    if (op === "<<" || op === "<<-") {
      const delimiter = target.map((p) => p.v ?? p.raw).join("");
      pending.push({ cmd, strip: op === "<<-", delimiter, quoted: /['"\\]/.test(raw) });
    } else if (op === "<<<") cmd.stdin = target;
    else if (!(op.endsWith("&") && /^(?:\d+|-)$/.test(raw))) {
      cmd.redirs.push({ write: op.includes(">"), parts: target });
    }
  }

  function wordsUntil(end, skip) {
    const list = [];
    while (c.i < src.length) {
      c.take(skip);
      if (c.take(end)) break;
      const start = c.i;
      const parts = word();
      if (c.i === start) c.i += 1;
      else list.push({ parts });
    }
    return list;
  }

  function script(close) {
    const cmds = [];
    let cur = newCommand();
    let cases = 0;
    const end = (link = "") => {
      const { words: named, redirs, assigns, stdin, group } = cur;
      if (named.length || redirs.length || assigns.length || stdin || group) {
        cmds.push(cur);
        cur = newCommand(link);
      } else cur.link ||= link;
    };
    const casePattern = () => {
      c.take(/(?:\s|#[^\n]*)+/y);
      if (c.take(/esac(?!\w)/y)) {
        cases -= 1;
        cur.afterBlock = true;
      } else wordsUntil(/\)/y, /[\s(|]+/y);
    };
    // Consumes a leading word that only shapes the script: a keyword or an assignment.
    const structural = (raw, parts) => {
      const assign = /^([a-zA-Z_]\w*)(?:\[[^\]]*\])?(\+)?=/.exec(raw);
      if (assign) {
        const value = [lit(parts[0].v.slice(assign[0].length), false), ...parts.slice(1)];
        const isArray = raw.length === assign[0].length && c.take(/\(/y) !== null;
        const list = isArray ? wordsUntil(/\)/y, /(?:\s|#[^\n]*)+/y) : [{ parts: value }];
        cur.assigns.push({ name: assign[1], words: list, isArray, appends: !!assign[2] });
        return true;
      }
      if (cur.assigns.length) return false;
      if (/^(?:fi|done|esac|\})$/.test(raw)) cur.afterBlock = true;
      if (raw === "!") cur.negated = true;
      if (raw === "esac") cases -= 1;
      else if (raw === "function") c.take(/\s*[\w:.-]+\s*(?:\(\s*\))?/y);
      else if (raw === "[[") {
        cur.words.push({ parts }, ...wordsUntil(/\]\](?=[\s;|&)]|$)/y, /[\s()<>|&;!]+/y));
      } else if (raw === "case") {
        c.take(/\s+/y);
        cmds.push({ ...newCommand(), words: [{ parts }, { parts: word() }] });
        c.take(/\s*in(?!\w)/y);
        cases += 1;
        casePattern();
      } else if (raw === "time") c.take(/[ \t]+-p(?=\s)/y);
      else return SH_KEYWORDS.has(raw);
      return true;
    };
    while (c.i < src.length) {
      const ch = src[c.i];
      if (ch === "\n") {
        end();
        c.i += 1;
        readHeredocs();
      } else if (c.take(/(?:[^\S\n]|\\\r?\n)+/y) || c.take(/#[^\n]*/y)) continue;
      else if (ch === ")") {
        end();
        c.i += 1;
        if (close === ")") return cmds;
      } else if (ch === "(") {
        const head = cur.words[0]?.parts[0]?.v;
        const opensMath = src[c.i + 1] === "(" && (!cur.words.length || head === "for");
        const math = opensMath && arithmetic(false);
        if (math) {
          if (!head) cur.words.push({ parts: [lit(":")] });
          cur.words.push({ parts: [math] });
        } else if (cur.words.length === 1 && c.take(/\(\s*\)/y)) cur = newCommand();
        else {
          c.i += 1;
          const cmdsInside = script(")");
          if (cur.words.length) {
            cur.words.push({ parts: [{ k: "sub", cmds: cmdsInside, raw: "$()" }] });
          } else cur.group = cmdsInside;
        }
      } else if (ch === ";") {
        end();
        if (c.take(/;;&?|;&/y)) {
          if (cases > 0) casePattern();
        } else c.i += 1;
      } else if ((ch === "&" && src[c.i + 1] !== ">") || ch === "|") {
        const [operator] = c.take(/&&|\|\||\|&|[&|]/y);
        end({ "&": "", "|&": "|" }[operator] ?? operator);
      } else if (/[<>&]/.test(ch) && src[c.i + 1] !== "(") redirect(cur);
      else {
        const start = c.i;
        const parts = word();
        const raw = src.slice(start, c.i);
        if (c.i === start) c.i += 1;
        const isDescriptor = /^\d+$/.test(raw) && /[<>]/.test(src[c.i] ?? "");
        if (!parts.length || isDescriptor) continue;
        if (cur.words.length || !structural(raw, parts)) cur.words.push({ parts });
      }
    }
    end();
    return cmds;
  }

  const text = () => {
    const parts = [];
    expandable(parts, null);
    return parts;
  };
  return { script, text };
}

const PS_BLANK_RE = /(?:[ \t]|`\r?\n|<#[\s\S]*?(?:#>|$)|#[^\n]*)+/y;
const PS_KEYWORD_RE =
  /(?:if|elseif|else|while|until|do|for|switch|try|catch|finally|trap|begin|process|end|return|throw|param|exit|break|continue|default)(?![-\w.:\\=])/iy;
const PS_SCOPE_RE = /^(?:env|global|script|local|private|using|variable):/i;
const PS_ESCAPES = { n: "\n", t: "\t", r: "\r" };

function lexPowerShell(src) {
  const c = cursor(src);

  // Reads `.Name`, `::Name`, `[0]` and `(args)` after a value.
  function postfix(first) {
    let part = first;
    for (;;) {
      const start = c.i;
      const m = c.take(/(?:\??\.|::)([a-z_]\w*)/iy);
      if (m && src[c.i] === "(") {
        c.i += 1;
        part = { k: "call", of: part, name: m[1].toLowerCase(), args: script(")"), raw: "$()" };
      } else if (m) part = { k: "member", of: part, name: m[1], raw: `${part.raw}${m[0]}` };
      else if (src[c.i] === "[" && part.k !== "type") {
        c.i += 1;
        const index = script("]");
        part = { k: "member", of: part, index, raw: `${part.raw}${src.slice(start, c.i)}` };
      } else return part;
    }
  }

  function nested(open, close, k) {
    const start = c.i;
    c.i += open.length;
    const cmds = script(close);
    return { k, cmds, raw: `$${src.slice(start, c.i).replace(/^[$@]/, "")}` };
  }

  function variable(q) {
    if (src[c.i + 1] === "(") {
      const part = nested("$(", ")", "sub");
      return q ? part : postfix(part);
    }
    const m = c.take(/\$(?:\{([^}]+)\}|((?:\w+:)?\w+|[$?^]))/y);
    if (!m) {
      c.i += 1;
      return lit("$", q);
    }
    const part = { k: "var", name: (m[1] ?? m[2]).replace(PS_SCOPE_RE, ""), raw: m[0], q };
    return q ? part : postfix(part);
  }

  // Reads one quoted string or here-string into parts, or returns null.
  function quoted() {
    const here = c.take(/@(['"])[ \t]*\r?\n/y);
    if (!here && !/['"]/.test(src[c.i] ?? "")) return null;
    const mark = here ? here[1] : src[c.i];
    if (!here) c.i += 1;
    const ends = new RegExp(here ? `\\r?\\n${mark}@` : `${mark}(?!${mark})`, "y");
    const parts = [];
    let buf = "";
    while (c.i < src.length && !c.take(ends)) {
      const ch = src[c.i];
      if (!here && ch === mark) {
        buf += ch;
        c.i += 2;
      } else if (mark === '"' && ch === "`") {
        const escaped = src[c.i + 1] ?? "";
        buf += PS_ESCAPES[escaped] ?? escaped;
        c.i += 2;
      } else if (mark === '"' && ch === "$") {
        parts.push(lit(buf), variable(true));
        buf = "";
      } else {
        buf += ch;
        c.i += 1;
      }
    }
    parts.push(lit(buf));
    return parts;
  }

  function group() {
    if (src.startsWith("@(", c.i)) return postfix(nested("@(", ")", "sub"));
    if (src.startsWith("@{", c.i)) return nested("@{", "}", "block");
    if (src[c.i] === "(") return postfix(nested("(", ")", "sub"));
    return src[c.i] === "{" ? nested("{", "}", "block") : null;
  }

  function argument() {
    const grouped = group();
    if (grouped) return [grouped];
    const parts = [];
    let buf = "";
    const flush = () => {
      if (buf) parts.push(lit(buf, false));
      buf = "";
    };
    while (c.i < src.length && !/[\s;|&(){},<>]/.test(src[c.i])) {
      const ch = src[c.i];
      if (ch === "$") {
        flush();
        parts.push(variable(false));
      } else if (ch === "`") {
        buf += src[c.i + 1] ?? "";
        c.i += 2;
      } else {
        const string = quoted();
        if (string) {
          flush();
          parts.push(...string);
        } else {
          buf += ch;
          c.i += 1;
        }
      }
    }
    flush();
    return parts;
  }

  function redirect(cmd) {
    const op = c.take(/[*\d]?>>?(?:&\d)?|</y);
    if (!op) return false;
    c.take(PS_BLANK_RE);
    if (!op[0].includes("&")) cmd.redirs.push({ write: op[0] !== "<", parts: argument() });
    return true;
  }

  function command(link) {
    const cmd = newCommand(link);
    for (let joined = false; ;) {
      c.take(PS_BLANK_RE);
      const ch = src[c.i];
      if (ch === undefined || /[\n\r;|)}&]/.test(ch)) return cmd;
      if (c.take(/,\s*/y)) {
        joined = true;
        continue;
      }
      if (redirect(cmd)) continue;
      const start = c.i;
      const parts = argument();
      if (c.i === start) c.i += 1;
      else cmd.words.push({ parts, joined });
      joined = false;
    }
  }

  function expression(link) {
    const expr = [];
    const cmd = { ...newCommand(link), expr };
    const start = c.i;
    for (;;) {
      c.take(PS_BLANK_RE);
      const ch = src[c.i];
      // `$a.b = …`, `$a['b'] = …` and `$a, $b = …`.
      const end = c.i;
      if (expr.length && c.take(/(?:[-+*/%]|\?\?)?=(?!=)\s*/y)) {
        cmd.assigns = assigned(src.slice(start + 1, end).trim());
        return cmd;
      }
      if (ch === undefined || /[;|)}\]]/.test(ch) || (ch === "&" && expr.length)) return cmd;
      if (redirect(cmd)) continue;
      if (/[\r\n]/.test(ch)) {
        const last = expr.at(-1);
        if (typeof last !== "string" || !/^(?:-[a-z]+|[-+*/%,=!])$/.test(last)) return cmd;
        c.i += 1;
        continue;
      }
      const type = c.take(/\[([a-z][\w.+]*(?:\[[\w.,\s[\]]*\])?)\]/iy);
      if (type) {
        const part = postfix({ k: "type", name: type[1], raw: type[0] });
        if (part.k !== "type") expr.push({ parts: [part] });
        continue;
      }
      const string = quoted();
      if (string) expr.push({ parts: [postfix({ k: "word", parts: string, raw: "$()" })] });
      else if (ch === "$") expr.push({ parts: [variable(false)] });
      else {
        const grouped = group();
        if (grouped) expr.push({ parts: [grouped] });
        else expr.push(c.take(/\+\+|--|-[a-z]+|[\w.:\\]+|[\s\S]/iy)[0].toLowerCase());
      }
    }
  }

  // Reads what an assignment stores: a pipeline, or any block of an `if`, `switch` or `try`.
  function assigned(target) {
    const name = target.replace(PS_SCOPE_RE, "");
    const stored = [];
    while (c.take(PS_KEYWORD_RE)) {
      for (let part = {}; part;) {
        c.take(/\s+/y);
        part = group();
        if (part?.k === "block") stored.push({ name, from: part.cmds });
        else if (part) stored.push({ from: [{ ...newCommand(), expr: [{ parts: [part] }] }] });
      }
    }
    if (stored.length) return stored;
    const from = [];
    statement(from);
    return [{ name, from }];
  }

  function statement(cmds, link) {
    const lines = c.take(/switch\s(?:\s*-(?!f)\w+)*\s*-f(?:i(?:le?)?)?\s+/iy);
    if (lines) {
      cmds.push({
        ...newCommand(),
        words: [{ parts: [lit("get-content")] }, { parts: argument() }],
      });
      return;
    }
    const loop = c.take(/foreach\s*\(\s*\$(\w+)\s+in\s/iy);
    if (loop) {
      cmds.push({ ...newCommand(), assigns: [{ name: loop[1], from: script(")") }] });
      return;
    }
    if (c.take(PS_KEYWORD_RE) || c.take(/(?:function|filter|class|enum)\s+[\w:-]+/iy)) return;
    const assign = c.take(
      /(?:\[[\w.[\]]+\]\s*)*\$(?:\{([^}]+)\}|((?:\w+:)?\w+))\s*(?:\+|\?\?)?=(?!=)\s*/iy,
    );
    if (assign) {
      cmds.push({ ...newCommand(), assigns: assigned(assign[1] ?? assign[2]) });
      return;
    }
    if (c.take(/(?:\w+|'[^'\n]*'|"[^"\n]*")[ \t]*=(?!=)[ \t]*/y)) return;
    for (let operator = link; ; operator = "|") {
      const called = c.take(/(?:&(?!&)|\.(?=\s))\s*/y);
      const isExpression = c.at(/[$"'[({@!+-]|\d+(?![a-z_\d])/iy) !== null;
      cmds.push(called || !isExpression ? command(operator) : expression(operator));
      if (!c.take(/\s*\|(?!\|)\s*/y)) return;
    }
  }

  function script(close) {
    const cmds = [];
    let link = "";
    for (;;) {
      while (c.take(PS_BLANK_RE) || c.take(/[\s;]+/y));
      const ch = src[c.i];
      if (ch === undefined) return cmds;
      if (ch === close) {
        c.i += 1;
        return cmds;
      }
      const start = c.i;
      const operator = c.take(/&&|\|\|?|[)\]},]/y);
      if (!operator) statement(cmds, link);
      link = operator && /[&|]/.test(operator[0]) ? operator[0] : "";
      if (c.i === start) c.i += 1;
    }
  }
  return { script };
}

function parseCmd(src) {
  const cmds = [];
  let cur = newCommand();
  let text;
  let redir;
  const endWord = () => {
    if (text === undefined) return;
    if (redir) cur.redirs.push({ ...redir, parts: [lit(text)] });
    else cur.words.push({ parts: [lit(text)] });
    text = redir = undefined;
  };
  const end = (link) => {
    endWord();
    if (cur.words.length || cur.redirs.length) cmds.push(cur);
    cur = newCommand(link);
  };
  for (const [t] of src.matchAll(
    /\^[\s\S]|"[^"\n]*"?|\d?>>?(?:&\d)?|<|&&?|\|\|?|[()\n]|[^\S\n]+|[^\s"^&|()<>]+|\^/g,
  )) {
    if (/^[&|()\n]/.test(t)) end(/^(?:&&|\|\|?)$/.test(t) ? t : "");
    else if (/^\s/.test(t)) endWord();
    else if (/^\d?>|^</.test(t)) {
      endWord();
      if (!t.includes("&")) redir = { write: t !== "<" };
    } else text = (text ?? "") + (t[0] === "^" ? (t[1] ?? "") : t.replaceAll('"', ""));
  }
  end("");
  return cmds;
}

export const PARSERS = {
  sh: (src) => lexShell(src).script(),
  ps: (src) => lexPowerShell(src).script(),
  cmd: parseCmd,
};
