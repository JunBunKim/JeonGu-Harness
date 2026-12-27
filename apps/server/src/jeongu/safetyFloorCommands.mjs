import {
  ABSOLUTE_RE,
  GLOB_RE,
  NONE,
  base,
  isSecretName,
  parentDir,
  resolvePath,
  slash,
  words,
} from "./safetyFloorPaths.mjs";
import {
  COMMANDS,
  DELETE_REASON,
  REMOTE,
  REMOTE_EXEC_REASON,
  UNKNOWN,
  asArg,
  asksForHelp,
  bind,
  bindList,
  checkFiles,
  checkPiped,
  checkPlacement,
  checkSecretStore,
  commandName,
  hasRemote,
  joinPaths,
  on,
  optionArgs,
  optionValues,
  parseArgs,
  refuse,
  requireRemovable,
  runArgv,
  runOther,
  runText,
  tempRoot,
  textOf,
  valuesOf,
  without,
} from "./safetyFloorEvaluator.mjs";
import { runCode } from "./safetyFloorPrograms.mjs";

const CMD_DELETES = words("rmdir rd del erase");
on(
  "rm rmdir rd del erase unlink remove-item ri shred srm rimraf del-cli",
  ({ name, args, st, input }) => {
    checkFiles(args, st);
    if (!input && asksForHelp(args, st)) return;
    const isCmdlet = st.ps || name === "remove-item" || name === "ri";
    const { opts, pos } = parseArgs(args, NONE, isCmdlet);
    const isRehearsal = (o) =>
      /^-whatif$/i.test(o.name) && /^\$?true$/i.test(o.vals?.[0] ?? "true");
    if (isCmdlet && opts.some(isRehearsal)) return;
    if (name === "rm" && !args.length && !input) return;
    const isSwitch = (v) => CMD_DELETES.has(name) && /^\/{1,2}[a-z](?::.*)?$/i.test(v);
    const named = [...valuesOf(pos), ...optionValues(opts, "path", "literalpath")];
    const targets = named.filter((v) => !isSwitch(v));
    requireRemovable(targets.length ? targets : (input ?? []), st);
  },
);

on("echo write-output write", ({ args }) => {
  const at = args.findIndex((a) => !/^-[neE]+$/.test(a.text));
  return [at < 0 ? "" : textOf(args.slice(at))];
});
on("printf", ({ args }) => [textOf(args).replaceAll("\\n", "\n")]);
on(
  "write-host write-verbose write-error write-warning write-information write-debug : true false exit return break continue shift wait sleep start-sleep kill stop-process jobs man help get-help hash umask ulimit let expr read-host case test [ [[ seq",
  () => undefined,
);
on("which where whereis get-command gcm", ({ args }) => valuesOf(args));
on("date get-date uuidgen new-guid get-random hostname id whoami", () => ["x"]);
on("pwd get-location", ({ st }) => (st.cwd ? [st.cwd] : undefined));
on("cygpath realpath", ({ args }) => args.at(-1)?.vals);
on("dirname", ({ args }) =>
  args.at(-1)?.vals.map((v) => (hasRemote(v) ? v : parentDir(slash(v)) || ".")),
);
on("basename", ({ args }) =>
  args.find((a) => !a.text.startsWith("-"))?.vals.map((v) => base(slash(v))),
);
on("join-path", ({ args }) => {
  const { opts, pos } = parseArgs(args, NONE, true);
  const parent = optionValues(opts, "path");
  const children = optionValues(opts, "childpath", "additionalchildpath").map((v) => [v]);
  const parts = [...(parent.length ? [parent] : []), ...pos.map((a) => a.vals), ...children];
  return parts.length ? parts.reduce((a, b) => joinPaths(a, b)) : undefined;
});
on("new-temporaryfile", ({ st }) => [`${tempRoot(st)}/x`]);
on("mktemp", ({ args, st }) => {
  const { opts, pos } = parseArgs(args, words("-p --suffix"));
  const folders = optionValues(opts, "-p", "--tmpdir");
  const made = pos.length ? valuesOf(pos) : ["x"];
  if (!folders.length && !pos.length) folders.push(tempRoot(st));
  const paths = folders.length ? joinPaths(folders, made) : made;
  checkPlacement(paths, st);
  return paths;
});

const leaveFolder = ({ st }) => {
  st.cwd = undefined;
  st.moved = false;
};
on("popd pop-location", leaveFolder);
on("cd chdir set-location sl pushd push-location", ({ args, st }) => {
  const { opts, pos } = parseArgs(args, NONE, st.ps);
  const named = [...valuesOf(pos), ...optionValues(opts, "path", "literalpath")];
  const [to = st.home] = named.filter((v) => !/^\/d$/i.test(v));
  checkSecretStore([to], st);
  const isAbsolute = ABSOLUTE_RE.test(to);
  if (/^[$-]/.test(to) || !(isAbsolute || st.cwd)) return leaveFolder({ st });
  st.cwd = resolvePath(to, st.home, st.cwd);
  st.moved ||= isAbsolute;
});

on("export declare local readonly typeset set", ({ args, st }) => {
  for (const { vals, text } of args) {
    const assign = /^(\w+)=/.exec(text);
    if (assign) bind(st, assign[1], without(vals, assign[0]));
  }
  const at = args.findIndex((a) => a.text === "--");
  if (at >= 0) bindList(st, "@", [valuesOf(args.slice(at + 1))]);
});
on("for select", ({ args, st }) => {
  // cmd's own `for %f in (…) do …`, met when the shell is not known.
  const at = args.findIndex((a) => a.text.toLowerCase() === "do");
  if (at > 0) runArgv(args.slice(at + 1), st);
  else if (args[1]?.text === "in") bind(st, args[0].text, valuesOf(args.slice(2)));
});
on("read", ({ args, st, input }) => {
  const { pos } = parseArgs(args, words("-d -p -a -n -N -t -u -i"));
  for (const { text } of pos) bind(st, text, input && input !== UNKNOWN ? input : [`$${text}`]);
});

// The positional argument that would be number `index` if the cmdlet's source were not named.
const positional = ({ opts, pos }, index) =>
  pos[opts.some((o) => /^(?:path|literalpath|source)$/.test(o.name)) ? index - 1 : index];

// These report names or sizes and never show contents, so only the secret store itself is closed.
on("get-item gi stat test-path resolve-path rvpa split-path readlink du file", ({ args, st }) => {
  const { opts, pos } = parseArgs(args, NONE, st.ps);
  const files = [...valuesOf(pos), ...optionValues(opts, "path", "literalpath")];
  checkSecretStore(files, st);
  return files.length ? files : undefined;
});
// A search finds names at any depth, and unlike sh its `*` matches dotfiles. `**` says both.
const listed = (folders, names) =>
  joinPaths(
    folders,
    names.length ? names.map((v) => `**/${slash(v).replaceAll(/\*+/g, "**")}`) : ["**"],
  );
on("ls dir gci get-childitem tree exa eza lsd", ({ name, args, st }) => {
  const isCmdlet = st.ps || /^g/.test(name);
  const parsed = parseArgs(args, NONE, isCmdlet);
  const { opts, pos } = parsed;
  if (isCmdlet) {
    const roots = [
      ...optionValues(opts, "path", "literalpath"),
      ...(positional(parsed, 0)?.vals ?? []),
    ];
    const names = [
      ...optionValues(opts, "filter", "include"),
      ...(positional(parsed, 1)?.vals ?? []),
    ];
    checkSecretStore(roots, st);
    const found = listed(roots.length ? roots : ["."], names);
    return names.length ? found : [...roots, ...found];
  }
  const roots = valuesOf(pos);
  checkSecretStore(roots, st);
  // sh prints a file as it was named, but what is in a folder by its bare name.
  const isFile = (v) => GLOB_RE.test(v) || /[^/\\]\.\w+$/.test(v);
  if (opts.some((o) => /^-\w*d/.test(o.name))) return roots;
  return roots.length ? roots.map((v) => (isFile(v) ? v : "**")) : ["**"];
});
on(
  "where-object ? sort-object select-object measure-object group-object format-table ft format-list fl format-wide fw out-string out-host out-null convertto-json convertto-csv",
  ({ input }) => input,
);
on(
  "cat type gc get-content head tail tac sort uniq less more wc nl diff cmp md5sum sha1sum sha256sum get-filehash",
  ({ name, args, st, input }) => {
    checkFiles(args, st);
    checkPiped({ name, st, input });
    return args.some((a) => !/^(?:-.*|\+?\d+)$/s.test(a.text)) ? undefined : input;
  },
);
on("foreach-object % foreach", ({ args, st, input }) => {
  const [first] = args;
  if (/^delete$/i.test(first?.text ?? "")) requireRemovable(input ?? [], st);
  return first?.made ?? (/^(?:full)?name$/i.test(first?.text ?? "") ? input : undefined);
});

// Tools whose first arguments are a pattern or program rather than a file.
const PROGRAM_FILE_RE = /^(?:-f|--file|--from-file|--files)$/;
function search({ program = NONE, prose = NONE, paths = NONE, skip = 1, ps = false }) {
  const valued = new Set([...program, ...prose, ...paths]);
  const unchecked = new Set([...program, ...prose]);
  return ({ args, st, input }) => {
    const { opts, pos } = parseArgs(args, valued, ps);
    const given = opts.some((o) => program.has(o.name) || PROGRAM_FILE_RE.test(o.name));
    const files = given ? pos : pos.slice(skip);
    checkFiles([...files, ...optionArgs(opts, unchecked)], st);
    if (ps && input) checkFiles([asArg(input)], st);
    if (files.length || !input) return undefined;
    // Filtering a listing for secret names leaves those names.
    const isInverted = opts.some((o) => /^(?:-\w*v\w*|--invert-match|-notmatch)$/i.test(o.name));
    const pattern = isInverted ? "" : (pos[0]?.text.replace(/[\\^$]/g, "") ?? "");
    const name = [pattern, `x${pattern}`].find((p) => isSecretName(base(p)));
    if (name === undefined) return input === UNKNOWN ? undefined : input;
    const isOpen = (v) => v === UNKNOWN[0] || hasRemote(v) || GLOB_RE.test(v);
    return input.map((v) => (isOpen(v) ? v.replace(/[^/]*$/, () => name) : v));
  };
}
const searchText = search({
  program: words("-e --regexp"),
  prose: words("-A -B -C -m -d -D --color --max-count"),
  paths: words("-f --file --include"),
});
on("grep egrep fgrep zgrep ugrep pcregrep ag ack", searchText);
on(
  "rg ripgrep",
  search({
    program: words("-e --regexp"),
    prose: words("-A -B -C -m -j -M -t -T -r --replace --color --type --max-count --sort"),
    paths: words("-f --file -g --glob --iglob"),
  }),
);
on("sed gsed", search({ program: words("-e --expression"), paths: words("-f --file") }));
on("sd", search({ skip: 2 }));
on(
  "ast-grep sg",
  search({ program: words("-p --pattern -r --rewrite"), prose: words("-l --lang"), skip: 0 }),
);
on("yq dasel gron", search({}));
on(
  "select-string sls",
  search({ program: words("pattern"), paths: words("path literalpath"), ps: true }),
);
on("findstr", ({ args, st, input }) => {
  const hasLiteral = args.some((a) => /^\/{1,2}c:/i.test(a.text));
  const rest = args.filter((a) => !/^\/{1,2}[a-fh-z]/i.test(a.text));
  return search({ skip: hasLiteral ? 0 : 1 })({ args: rest, st, input });
});
const searchAwk = search({ prose: words("-F -v"), paths: words("-f --file") });
on("awk gawk mawk nawk", ({ args, st, input }) => {
  const { opts, pos } = parseArgs(args, words("-F -v -f --file"));
  if (pos.length && !opts.some((o) => o.name === "-f")) runCode(pos[0].text, "awk", st);
  return searchAwk({ args, st, input });
});
const searchJson = search({ prose: words("--indent"), paths: words("-f --from-file -L") });
on("jq", ({ args, st, input }) => {
  const rest = [];
  for (let i = 0; i < args.length; i += 1) {
    if (/^--arg(?:json)?$/.test(args[i].text)) i += 2;
    else if (/^--(?:slurpfile|rawfile|argfile)$/.test(args[i].text)) {
      checkFiles(args.slice(i + 2, i + 3), st);
      i += 2;
    } else rest.push(args[i]);
  }
  return searchJson({ args: rest, st, input });
});
const GH_PROSE = words(
  "-t --title -b --body -n --notes -m --message -q --jq -S --search -l --label -s --subject --template -c --comment -d --description",
);
on("gh glab", ({ args, st }) => {
  const { opts, pos } = parseArgs(
    args,
    new Set([...GH_PROSE, "-F", "--field", "-f", "--body-file"]),
  );
  checkFiles([...pos, ...optionArgs(opts, GH_PROSE)], st);
  if (pos[0]?.text === "repo" && pos[1]?.text === "clone") {
    checkPlacement(pos[3]?.vals ?? [base(pos[2]?.text ?? "")], st);
  }
});

on(
  "set-content sc add-content ac out-file tee-object export-csv export-clixml",
  ({ name, args, st, input }) => {
    const { opts, pos } = parseArgs(args, NONE, true);
    const named = optionValues(opts, "path", "literalpath", "filepath");
    const files = named.length ? named : valuesOf(pos.slice(0, 1));
    checkFiles([asArg(files)], st);
    checkPlacement(files, st);
    return name === "tee-object" ? input : undefined;
  },
);
on("new-item ni", ({ args, st }) => {
  const { opts, pos } = parseArgs(args, NONE, true);
  const named = [...optionValues(opts, "path"), ...valuesOf(pos)];
  const names = optionValues(opts, "name");
  const files = names.length ? joinPaths(named.length ? named : ["."], names) : named;
  checkFiles([asArg([...files, ...optionValues(opts, "target")])], st);
  checkPlacement(files, st);
});
on("mkdir md touch tee truncate", ({ name, args, st, input }) => {
  checkFiles(args, st);
  const valued = words("-m --mode -d --date -t -r --reference -s --size");
  const { opts, pos } = parseArgs(args, valued, st.ps);
  checkPlacement([...valuesOf(pos), ...optionValues(opts, "path")], st);
  return name === "tee" ? input : undefined;
});
on(
  "tr base64 gzip gunzip zcat xz xzcat bzip2 bzcat iconv dos2unix",
  ({ name, args, st, input }) => {
    runOther({ name, args, st, input });
    return input?.some(hasRemote) ? REMOTE : undefined;
  },
);
on(
  "cp mv copy move copy-item move-item cpi mi install ln rsync scp xcopy robocopy",
  ({ name, args, st, input }) => {
    checkFiles(args, st);
    checkPiped({ name, st, input });
    const ps = st.ps || /-item$|^(?:cpi|mi)$/.test(name);
    const valued = /^(?:cp|mv|ln|install)$/.test(name) ? words("-t --target-directory") : NONE;
    const { opts, pos } = parseArgs(args, valued, ps);
    const files = /^(?:copy|move|xcopy|robocopy)$/.test(name)
      ? pos.filter((a) => !/^\/{1,2}[a-z]+(?::\S*)?$/i.test(a.text))
      : pos;
    const named = optionValues(opts, "-t", "--target-directory", "destination");
    const hasSource = (ps && input) || opts.some((o) => /^(?:literal)?path$/.test(o.name));
    const last =
      name === "robocopy"
        ? files[1]
        : files.length > (hasSource ? 0 : 1)
          ? files.at(-1)
          : undefined;
    const destination = named.length ? named : (last?.vals ?? []);
    const mirrors =
      name === "robocopy"
        ? args.some((a) => /^\/{1,2}(?:mir|purge)$/i.test(a.text))
        : name === "rsync" && args.some((a) => /^--del(?:ete.*)?$/.test(a.text));
    if (mirrors) requireRemovable(destination, st);
    checkPlacement(destination, st, "into");
  },
);
on("tar bsdtar unzip 7z 7za expand-archive", ({ name, args, st }) => {
  runOther({ args, st });
  const isTar = name.endsWith("tar");
  const extracts = args.some(
    ({ text }, i) =>
      /^(?:--(?:extract|get)|-[a-eg-zJSZ]*x.*)$/.test(text) ||
      (i === 0 && /^[a-zA-Z]*x[a-zA-Z]*$/.test(text)),
  );
  if ((isTar || name.startsWith("7z")) && !extracts) return;
  const parsed = parseArgs(args, words("-C --directory -d"), name === "expand-archive");
  const folders = optionValues(parsed.opts, "-C", "--directory", "-d", "destinationpath");
  if (name === "expand-archive") folders.push(...(positional(parsed, 1)?.vals ?? []));
  if (name.startsWith("7z")) {
    folders.push(...args.filter((a) => a.text.startsWith("-o")).map((a) => a.text.slice(2)));
  }
  checkPlacement(folders.length ? folders : ["."], st, "into");
});
on(
  "curl wget iwr irm invoke-webrequest invoke-restmethod start-bitstransfer",
  ({ name, args, st }) => {
    checkFiles(args, st);
    const output = name === "wget" ? ["-O", "--output-document"] : ["-o", "--output"];
    const folder = ["-P", "--directory-prefix", "--output-dir"];
    const isCmdlet = st.ps || /^(?:i|start-)/.test(name);
    const parsed = parseArgs(args, new Set([...output, ...folder]), isCmdlet);
    const { opts, pos } = parsed;
    const files = optionValues(opts, ...output, "outfile", "destination");
    if (name === "start-bitstransfer") files.push(...(positional(parsed, 1)?.vals ?? []));
    checkPlacement(files, st);
    checkPlacement(optionValues(opts, ...folder), st, "into");
    const usesRemoteName =
      name === "wget"
        ? !files.length
        : opts.some((o) => /^(?:-[a-zA-Z]*O|--remote-name)$/.test(o.name));
    if (usesRemoteName) {
      checkPlacement(
        valuesOf(pos).map((url) => base(url.replace(/[?#].*$/, ""))),
        st,
      );
    }
    if (name === "start-bitstransfer") return undefined;
    if (name === "wget") return files.some((f) => f === "-") ? REMOTE : undefined;
    return !usesRemoteName && (!files.length || files.some((f) => f === "-")) ? REMOTE : undefined;
  },
);

const GIT_VALUED = words("-C -c --git-dir --work-tree --namespace --config-env --exec-path");
const GIT_NAMES_ONLY = words(
  "check-ignore check-attr ls-files ls-tree status rev-parse rev-list update-index",
);
const GIT_CLONE_VALUED = words(
  "-b --branch -o --origin -u --upload-pack --depth -j --jobs --reference -c --config --filter --template --separate-git-dir",
);
const GIT_PROSE = words("-m --message --author --date --trailer");
on("git", ({ args, st: outer, input }) => {
  const st = { ...outer };
  let unforced = false;
  let i = 0;
  for (; args[i]?.text.startsWith("-"); i += 1) {
    const flag = args[i].text;
    if (!GIT_VALUED.has(flag)) continue;
    i += 1;
    const value = args[i]?.text ?? "";
    if (flag === "-C") st.cwd = resolvePath(value, st.home, st.cwd);
    unforced ||= flag === "-c" && /^clean\.requireforce=(?:false|no|off|0)$/i.test(value);
  }
  const sub = args[i]?.text.toLowerCase();
  const rest = args.slice(i + 1);
  const isHelp = (list) => list.length === 1 && /^(?:--help|-h)$/.test(list[0].text);
  if (!sub || GIT_NAMES_ONLY.has(sub) || isHelp(rest)) return undefined;
  switch (sub) {
    case "clean": {
      const { opts } = parseArgs(rest, words("-e --exclude"));
      const has = (re) => opts.some((o) => re.test(o.name));
      if (!unforced && !has(/^(?:--force|-[a-zA-Z]*f[a-zA-Z]*)$/)) return undefined;
      if (!has(/^(?:--dry-run|-[a-zA-Z]*n[a-zA-Z]*)$/)) refuse(DELETE_REASON);
      return undefined;
    }
    case "rm": {
      const { opts, pos } = parseArgs(rest);
      if (opts.some((o) => /^(?:--cached|--dry-run|-[a-z]*n[a-z]*)$/.test(o.name)))
        return undefined;
      requireRemovable(valuesOf(pos), st);
      return undefined;
    }
    case "worktree": {
      const { pos } = parseArgs(rest.slice(1), words("-b -B --reason"));
      if (isHelp(rest.slice(1))) return undefined;
      if (rest[0]?.text === "remove") requireRemovable(valuesOf(pos), st);
      else if (rest[0]?.text === "add") checkPlacement(pos[0]?.vals ?? [], st);
      return undefined;
    }
    case "clone": {
      const { pos } = parseArgs(rest, GIT_CLONE_VALUED);
      const url = slash(pos[0]?.text ?? "").replace(/\/+$/, "");
      const name = url.split(/[/:]/).at(-1);
      checkFiles(pos, st);
      checkPlacement(pos[1]?.vals ?? [name.replace(/\.git$/, "")], st);
      return undefined;
    }
    case "init": {
      const { pos } = parseArgs(rest, words("-b --initial-branch --template"));
      checkPlacement(pos[0]?.vals ?? [".git"], st);
      return undefined;
    }
    case "log":
    case "shortlog": {
      const showsContents = rest.some((a) => /^(?:-p|-u|--patch|-L.*)$/.test(a.text));
      const { pos } = parseArgs(rest, words("-S -G --grep --author -n --format"));
      if (showsContents) checkFiles(pos, st);
      return undefined;
    }
    case "config": {
      const { opts } = parseArgs(rest, words("-f --file"));
      checkFiles(optionArgs(opts, NONE), st);
      return undefined;
    }
    case "commit":
    case "tag":
    case "merge":
    case "notes":
    case "stash": {
      const files = ["-F", "--file", "-t", "--template"];
      const { opts, pos } = parseArgs(rest, new Set([...GIT_PROSE, ...files]));
      checkFiles([...pos, ...optionArgs(opts, GIT_PROSE)], st);
      return undefined;
    }
    case "grep":
      return searchText({ args: rest, st, input });
    case "submodule": {
      const at = rest.findIndex((a) => a.text === "foreach");
      const inner = rest.slice(at + 1).filter((a) => a.text !== "--recursive");
      if (at < 0) return undefined;
      return inner.length === 1 ? runText("sh", inner[0].vals, st) : runArgv(inner, st);
    }
    default:
      return runOther({ args: rest, st });
  }
});

on("find", ({ args, st }) => {
  let i = 0;
  while (/^-(?:[HLPD]|O\d?)$/.test(args[i]?.text ?? "")) i += args[i].text === "-D" ? 2 : 1;
  const roots = [];
  for (; i < args.length && !/^(?:-.*|!|\()$/s.test(args[i].text); i += 1) {
    roots.push(...args[i].vals);
  }
  if (!roots.length) roots.push(".");
  checkSecretStore(roots, st);
  const names = [];
  const paths = [];
  const actions = [];
  for (; i < args.length; i += 1) {
    const flag = args[i].text;
    if (/^-(?:i?name|i?path|i?wholename)$/.test(flag)) {
      const isNegated = /^(?:!|-not)$/.test(args[i - 1]?.text ?? "");
      i += 1;
      if (!isNegated && args[i]) (flag.endsWith("name") ? names : paths).push(...args[i].vals);
    } else if (/^-i?regex$/.test(flag)) {
      i += 1;
      paths.push((args[i]?.text ?? "").replaceAll(".*", "*").replace(/\\(.)/g, "$1"));
    } else if (/^-(?:exec|ok)(?:dir)?$/.test(flag)) {
      const start = i + 1;
      while (i + 1 < args.length && !/^[;+]$/.test(args[i + 1].text)) i += 1;
      actions.push(args.slice(start, i + 1));
    } else if (/^-f(?:print0?|printf|ls)$/.test(flag)) checkPlacement(args[++i]?.vals ?? [], st);
    else if (flag === "-delete") requireRemovable(roots, st);
  }
  const found = listed(roots, names.length ? names : paths);
  for (const action of actions) runOn(found, action, "{}", st);
  return found;
});
// Runs a command on the names a search gives, in place of `slot` or, without one, after the rest.
function runOn(names, args, slot, st) {
  if (slot === undefined) return runArgv([...args, ...names.map((v) => asArg([v]))], st);
  return names.flatMap((name) => {
    const filled = args.map((a) => asArg([a.text.replaceAll(slot, () => name)]));
    return runArgv(filled, st, [name]) ?? UNKNOWN;
  });
}
on("fd fdfind", ({ args, st }) => {
  const at = args.findIndex((a) => /^(?:-x|-X|--exec|--exec-batch)$/.test(a.text));
  const own = at < 0 ? args : args.slice(0, at);
  const { pos } = parseArgs(own, words("-e --extension -E --exclude -t --type -d"));
  const [pattern = UNKNOWN, ...roots] = pos.map((a) => a.vals);
  const found = roots.length ? listed(roots.flat(), []) : pattern;
  const action = args.slice(at + 1);
  const slot = action.some((a) => a.text.includes("{}")) ? "{}" : undefined;
  return at < 0 ? found : runOn(found, action, slot, st);
});
on("xargs parallel", ({ args, st, input }) => {
  const valued = words("-I -n -P -L -s -d -a -E -j --max-args --max-procs --delimiter --arg-file");
  let i = 0;
  let slot;
  for (; args[i]?.text.startsWith("-"); i += 1) {
    const flag = args[i].text;
    if (flag.startsWith("-I")) slot = flag.slice(2) || args[i + 1]?.text;
    if (valued.has(flag)) i += 1;
  }
  checkFiles(args.slice(0, i), st);
  const given = (input ?? UNKNOWN).flatMap((v) => v.split(/\s+/)).filter(Boolean);
  const names = given.length ? given : UNKNOWN;
  // On its own, xargs prints the names.
  return i < args.length ? runOn(names, args.slice(i), slot, st) : names;
});

on("bash sh zsh dash ksh ash", ({ args, st, input }) => {
  let i = 0;
  let isInline = false;
  for (; /^[-+]./.test(args[i]?.text ?? ""); i += 1) {
    if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(args[i].text)) isInline = true;
    else if (/^(?:[-+][a-zA-Z]*o|--rcfile|--init-file)$/.test(args[i].text)) i += 1;
    else if (args[i].text === "-s") return runText("sh", input ?? [], st);
  }
  if (isInline) {
    const vars = new Map(st.vars);
    const given = args.slice(i + 1);
    given.forEach((a, n) => vars.set(String(n), a.vals));
    const lists = new Map([["@", [valuesOf(given.slice(1))]]]);
    return runText("sh", args[i]?.vals ?? [], { ...st, vars, lists });
  }
  checkFiles(args, st);
  if (args[i] === undefined || args[i].text === "-" || args[i].text === "/dev/stdin") {
    return runText("sh", input ?? [], st);
  }
  if (args[i].vals.some(hasRemote)) refuse(REMOTE_EXEC_REASON);
  return undefined;
});
on("source .", ({ args, st }) => {
  checkFiles(args, st);
  if (args[0]?.vals.some(hasRemote)) refuse(REMOTE_EXEC_REASON);
});
on("powershell pwsh", ({ args, st, input }) => {
  let i = 0;
  for (; /^-./.test(args[i]?.text ?? ""); i += 1) {
    const flag = args[i].text.toLowerCase();
    if (/^-c(?:o(?:m\w*)?)?$/.test(flag)) {
      i += 1;
      break;
    }
    if (/^-(?:e|ec|en\w*)$/.test(flag)) {
      const code = Buffer.from(args[i + 1]?.text ?? "", "base64").toString("utf16le");
      return runText("ps", [code], st);
    }
    if (/^-f(?:i\w*)?$/.test(flag)) {
      checkFiles(args.slice(i + 1), st);
      if (args[i + 1]?.vals.some(hasRemote)) refuse(REMOTE_EXEC_REASON);
      return undefined;
    }
    if (/^-(?:ex\w*|ep|v\w*|o\w*|i[nf]\w*|w\w*|config\w*|cu\w*|settings\w*|psc\w*)$/.test(flag)) {
      i += 1;
    }
  }
  const code = args.slice(i).filter((a) => a.text !== "-" && a.text !== "{}");
  if (!code.length) return runText("ps", input ?? [], st);
  return runText("ps", code.length === 1 ? code[0].vals : [textOf(code)], st);
});
on("cmd", ({ args, st, input }) => {
  const at = args.findIndex((a) => /^\/{1,2}[ck]/i.test(a.text));
  if (at < 0) return runText("cmd", input ?? [], st);
  const [first, ...rest] = args.slice(at).map((a) => a.text);
  const quoted = rest.map((text) => (rest.length > 1 && /\s/.test(text) ? `"${text}"` : text));
  return runText("cmd", [[first.replace(/^\/{1,2}[ck]/i, ""), ...quoted].join(" ")], st);
});
// cmd's `if exist x del x`. In the other shells `if` is a keyword and `exist` leads the command.
on("if not", ({ args, st }) => {
  const rest = /^\/i$/i.test(args[0]?.text ?? "") ? args.slice(1) : args;
  const head = rest[0]?.text.toLowerCase() ?? "";
  const isPlain = !/^(?:not|exist|defined|errorlevel)$/.test(head);
  runArgv(isPlain ? rest.slice(head.includes("==") ? 1 : 3) : rest, st);
});
on("exist defined errorlevel", ({ args, st }) => runArgv(args.slice(1), st));
on("su script", ({ args, st }) => {
  const { opts } = parseArgs(args, words("-c --command"));
  return runText("sh", optionValues(opts, "-c", "--command"), st);
});
on("watch", ({ args, st }) => {
  let i = 0;
  while (/^-./.test(args[i]?.text ?? "")) i += /^(?:-n|--interval)$/.test(args[i].text) ? 2 : 1;
  runText("sh", [textOf(args.slice(i))], st);
});
on("eval", ({ args, st }) => runText(st.ps ? "ps" : "sh", [textOf(args)], st));
on("iex invoke-expression", ({ args, st, input }) =>
  runText("ps", args.length ? valuesOf(args) : (input ?? []), st),
);
on("trap", ({ args, st }) => {
  if (args.length > 1 && !args[0].text.startsWith("-")) runText("sh", args[0].vals, st);
});
on("start-process saps", ({ args, st }) => {
  const { opts, pos } = parseArgs(args, NONE, true);
  const named = [...optionValues(opts, "filepath"), ...valuesOf(pos)];
  const list = optionValues(opts, "argumentlist").flatMap((v) => v.split(/\s+/));
  return runArgv(
    [...named, ...list].map((v) => asArg([v])),
    st,
  );
});
on("start", ({ args, st }) => {
  const at = args.findIndex((a) => a.text && !/^\/|\s/.test(a.text));
  return at < 0 ? undefined : runArgv(args.slice(at), st);
});

// Commands that run the command given to them, with their options that take a value.
const WRAPPERS = {
  sudo: "-u -g -h -p -C -T -U -D -R -r -t",
  doas: "-u -C",
  env: "-u -C --unset --chdir",
  nice: "-n",
  ionice: "-c -n -p",
  timeout: "-s -k --signal --kill-after",
  stdbuf: "-i -o -e",
  time: "-f -o",
  exec: "-a",
  wsl: "-d -u --distribution --user --cd",
  dotenv: "-e -f",
  npx: "-p --package",
  bunx: "-p --package",
  pnpx: "--package",
  vpx: "-p --package",
  uvx: "--from --with",
};
for (const name of words(
  "command builtin nohup setsid busybox winpty call do else shx cross-env",
)) {
  WRAPPERS[name] = "";
}
for (const [name, options] of Object.entries(WRAPPERS)) {
  const valued = words(options);
  on(name, ({ args, st, input }) => {
    if (name === "command" && /^-[vV]$/.test(args[0]?.text ?? "")) return valuesOf(args.slice(1));
    let i = 0;
    for (; i < args.length; i += 1) {
      const { text, vals } = args[i];
      const assign = /^(\w+)=/.exec(text);
      if (assign) bind(st, assign[1], without(vals, assign[0]));
      else if (/^(?:-c|--call)$/.test(text) && /px$/.test(name)) {
        return runText("sh", args[i + 1]?.vals ?? [], st);
      } else if (text === "--" || !text.startsWith("-")) break;
      else if (valued.has(text)) i += 1;
    }
    if (args[i]?.text === "--") i += 1;
    if (name === "timeout") i += 1;
    checkFiles(args.slice(0, i), st);
    return runArgv(args.slice(i), st, input);
  });
}

// Test runners take a test name after -t.
const runTests = ({ args, st }) => {
  const at = args.findIndex((a) => a.text === "-t");
  return runOther({ args: at < 0 ? args : args.toSpliced(at, 2), st });
};
on("vitest jest", runTests);
const PACKAGE_DELETERS = words("rimraf del-cli shx");
on("npm pnpm yarn vp uv poetry pipx", ({ args, st, input }) => {
  const at = args.findIndex((a) => !a.text.startsWith("-"));
  const sub = args[at]?.text ?? "";
  const runsKnown = sub === "run" && COMMANDS.has(commandName(args[at + 1]?.text ?? ""));
  if (runsKnown || /^(?:exec|dlx|x)$/.test(sub)) {
    return COMMANDS.get("npx")({ args: args.slice(at + 1), st, input });
  }
  if (PACKAGE_DELETERS.has(commandName(sub))) return runArgv(args.slice(at), st, input);
  return runTests({ args, st });
});

// Program text given to an interpreter.

// `short` matches a cluster of options up to the first that takes text, which is the rest of the
// word or the next one. `code` names those whose text is a program, and `valued` other long ones.
const NODE = {
  lang: "js",
  short: /^-(e|pe?|r|C)()$/,
  code: words("e p pe --eval --print"),
  valued: words(
    "--require --import --loader --experimental-loader --conditions --env-file --env-file-if-exists --input-type --title --watch-path --test-name-pattern --test-reporter --test-reporter-destination --disable-warning --tsconfig",
  ),
};
const PYTHON = {
  lang: "py",
  short: /^-[bBdEhiIOPqRsStuvVx\d]*([cmWXQ])([\s\S]*)$/,
  code: words("c"),
  valued: words("--check-hash-based-pycs"),
};
const INTERPRETERS = {
  node: NODE,
  tsx: NODE,
  "ts-node": {
    ...NODE,
    short: /^-(e|pe?|[rPCOID])()$/,
    valued: words("--require --project --compiler --compilerOptions --ignore --ignoreDiagnostics"),
  },
  bun: {
    ...NODE,
    short: /^-(e|p|[rdlF])()$/,
    valued: words("--preload --cwd --env-file --define --loader --conditions --filter"),
  },
  deno: {
    ...NODE,
    short: /^-([cL])()$/,
    valued: words("--config --import-map --ext --lock --cert --log-level --location --seed"),
  },
  python: PYTHON,
  py: PYTHON,
  ruby: {
    lang: "rb",
    short: /^-[acdhlnpsSvwy\d]*([eCEIr])([\s\S]*)$/,
    code: words("e"),
    valued: words("--encoding --external-encoding --internal-encoding --enable --disable"),
  },
  perl: {
    lang: "pl",
    short: /^-[acdfglnpsStTuUvwWX\d]*([eEI])([\s\S]*)$/,
    code: words("e E"),
    valued: NONE,
  },
  php: {
    lang: "php",
    short: /^-[aCeHhilmnqsvw]*([rBREdcfFztS])([\s\S]*)$/,
    code: words("r B R E --run --process-begin --process-code --process-end"),
    valued: words("--define --php-ini --file --process-file --zend-extension --docroot --server"),
  },
};
for (const [name, { lang, short, code, valued }] of Object.entries(INTERPRETERS)) {
  on(name, ({ args, st, input }) => {
    let ran = false;
    for (let i = 0; i < args.length; i += 1) {
      const { text } = args[i];
      if (name === "deno" && text === "eval") {
        const { pos } = parseArgs(args.slice(i + 1), new Set([...valued, "-c", "-L"]));
        runCode(pos[0]?.text ?? "", lang, st);
        return runOther({ args: pos.slice(1), st });
      }
      if (name === "bun" && /^(?:x|exec)$/.test(text)) return runArgv(args.slice(i + 1), st, input);
      if (text === "-") {
        runOther({ args: args.slice(i + 1), st });
        break;
      }
      if (!text.startsWith("-")) {
        if (!ran && args[i].vals.some(hasRemote)) refuse(REMOTE_EXEC_REASON);
        return runOther({ args: args.slice(i), st });
      }
      const cluster = short.exec(text);
      const [, option, attached] = cluster ?? /^(--[a-z][\w-]*)(?:=([\s\S]*))?$/i.exec(text) ?? [];
      const isCode = code.has(option);
      // Node prints the program of a later `-e` when `-p` has none of its own.
      if (isCode && lang === "js" && !attached && /^-/.test(args[i + 1]?.text ?? "")) continue;
      checkFiles([args[i]], st);
      if (!isCode && !cluster && !valued.has(option)) continue;
      const value = attached ? asArg([attached]) : args[++i];
      if (!value) continue;
      if (isCode) runCode(value.text, lang, st);
      else checkFiles([value], st);
      ran ||= isCode;
      if (option === "m") return runOther({ args: args.slice(i + 1), st });
    }
    if (!ran) for (const source of input ?? []) runCode(source, lang, st);
    return undefined;
  });
}
