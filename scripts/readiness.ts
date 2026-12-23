// oxlint-disable effecttsgo/node-builtin-import, t3code/no-global-process-runtime -- runs before dependencies exist, so only Node built-ins are available.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

type Json = string | number | boolean | null | Json[] | JsonMap;
type JsonMap = { [key: string]: Json };

// The pnpm metadata read below is undocumented and was checked against this version only.
const VERIFIED_PNPM = "pnpm@12.26.0";
const STORE_NAME_LIMIT = 60;
const RECEIPT = "node_modules/.jeongu-dependencies.json";
const GROUPS = ["dependencies", "devDependencies", "optionalDependencies"];
const INSTALL_FIELD = /^(?:name|version|bin|engines|.*ependenc.*)$/u;
// Compared even when pnpm-workspace.yaml lacks them, so removing one is noticed.
const REMOVABLE_SETTINGS =
  "allowBuilds catalog minimumReleaseAgeExclude overrides packageExtensions patchedDependencies publicHoistPattern";
// pnpm does not record these in this form, and none changes what a frozen install puts on disk.
const IGNORED_SETTINGS = new Set(["strictPeerDependencies", "peerDependencyRules", "permissions"]);
// The block-style subset pnpm writes. Any other YAML is rejected, never guessed at.
const YAML_LINE = /^( *)(?:- (.+)|("[^"]*"|'[^']*'|[^\s"'#-].*?):(?: (.+))?)$/u;
const LOCAL_ARCHIVE = /integrity: sha512-([^,}]+), tarball: file:([^,}]+)\}/gu;
const LOCAL_FOLDER = /^ {2}(\S.*):\n {4}resolution: \{directory: ([^,}]+), type: directory\}$/gmu;

const same = NodeUtil.isDeepStrictEqual;
const read = (...path: string[]) => NodeFS.readFileSync(NodePath.join(...path));
const lstat = (path: string) => NodeFS.lstatSync(path, { throwIfNoEntry: false });
const samePath = (left: string, right: string) => NodePath.relative(left, right) === "";
const digest = (data: string | Buffer, algorithm = "sha256", encoding: "hex" | "base64" = "hex") =>
  NodeCrypto.hash(algorithm, data, encoding);
const asList = (value: Json | undefined) => (Array.isArray(value) ? value.map(String) : []);
const packageName = (id: string) => id.slice(0, id.indexOf("@", 1));
const withoutPeers = (id: string) => id.split("(", 1).join("");

function reject(problem: string): never {
  throw new Error(problem);
}

function requireSame(what: string, actual: Json | undefined, wanted: Json | undefined): void {
  const [found, needed] = [actual, wanted].map((value) => JSON.stringify(value)?.slice(0, 200));
  if (!same(actual, wanted)) reject(`${what} is ${found} instead of ${needed}`);
}

function entries(directory: string): NodeFS.Dirent[] {
  if (!lstat(directory)?.isDirectory()) reject(`${directory} is missing or is a link`);
  return NodeFS.readdirSync(directory, { withFileTypes: true });
}

function asMap(value: Json | undefined, what: string): JsonMap {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) return value;
  return reject(`${what} is missing or malformed`);
}

function readJson(path: string): JsonMap {
  try {
    return asMap(JSON.parse(read(path).toString()) as Json, "its content");
  } catch (cause) {
    return reject(`${path} is unreadable (${String(cause)})`);
  }
}

function yamlScalar(text: string): Json {
  if (text.startsWith("'")) return text.slice(1, -1).replaceAll("''", "'");
  const literal = /^(?:\{\}|\[\]|true|false|0|[1-9]\d*|".*")$/u.test(text);
  return literal ? (JSON.parse(text) as Json) : text;
}

function parseYaml(text: string, file: string): JsonMap {
  const top: JsonMap = { document: {} };
  const open = [{ indent: -1, parent: top, slot: "document" }];
  for (const [index, line] of text.split("\n").entries()) {
    if (/^\s*(?:#|$)/u.test(line)) continue;
    const where = `${file}:${index + 1}`;
    const [, spaces = "", item, key = "", value] =
      YAML_LINE.exec(line) ?? reject(`${where} uses YAML this check cannot read`);
    while ((open.at(-1)?.indent ?? -1) >= spaces.length) open.pop();
    const { parent, slot } = open.at(-1) ?? reject(where);
    const owner = parent[slot];
    if (item !== undefined) {
      parent[slot] = [...(Array.isArray(owner) ? owner : []), yamlScalar(item)];
      continue;
    }
    const map = asMap(owner, where);
    const name = String(yamlScalar(key));
    map[name] = value === undefined ? {} : yamlScalar(value);
    if (value === undefined) open.push({ indent: spaces.length, parent: map, slot: name });
  }
  return asMap(top.document, file);
}

/** Matches pnpm's store naming, so a correct link also proves the locked peers and patch hash. */
function storeName(id: string): string {
  const flat = id.replace(/[\\/:*?"<>|#]/gu, "+").replace(/\)$/u, "");
  const name = flat.replace(/\)\(|[()]/gu, "_");
  if (name.length <= STORE_NAME_LIMIT && name === name.toLowerCase()) return name;
  return `${name.slice(0, STORE_NAME_LIMIT - 33)}_${digest(name).slice(0, 32)}`;
}

const packageDirectory = (root: string, id: string) =>
  NodePath.join(root, "node_modules/.pnpm", storeName(id), "node_modules", packageName(id));

function gitIdentity(root: string): { gitDir: string; branch: string } {
  const dotGit = NodePath.join(root, ".git");
  let gitDir = dotGit;
  if (!lstat(dotGit)?.isDirectory()) {
    const pointer = /^gitdir: (.+?)\s*$/u.exec(read(dotGit).toString())?.[1];
    gitDir = NodePath.resolve(root, pointer ?? reject(`${dotGit} names no Git directory`));
    const owner = NodePath.resolve(gitDir, read(gitDir, "gitdir").toString().trim());
    if (!samePath(owner, dotGit)) reject(`this folder is a copy of the worktree with ${owner}`);
  }
  const head = read(gitDir, "HEAD").toString().trim();
  return { gitDir, branch: head.startsWith("ref: ") ? head.slice(5) : head };
}

function checkLink(link: string, target: string): void {
  if (!lstat(link)?.isSymbolicLink()) reject(`${link} is missing or is not a link`);
  const actual = NodeFS.existsSync(link) ? NodeFS.realpathSync.native(link) : "nothing";
  if (!samePath(actual, target)) reject(`${link} leads to ${actual}, not ${target}`);
}

function checkCommand(shim: string, targets: string[]): void {
  for (const file of [shim, shim + ".cmd"]) {
    if (!lstat(file)?.isFile() || !samePath(file, NodeFS.realpathSync.native(file)))
      reject(file + " is missing or redirected");
  }
  const recorded = /# cmd-shim-target=(.+)\s*$/u.exec(read(shim).toString())?.[1] ?? "";
  const target = targets.find((path) => samePath(path, recorded) && lstat(path)?.isFile());
  if (!target) return reject(`${shim} does not start the locked package`);
  const launch = `"%~dp0\\${NodePath.relative(NodePath.dirname(shim), target)}"`;
  if (!read(`${shim}.cmd`).includes(launch)) reject(`${shim}.cmd does not run ${launch}`);
}

function checkImporter(root: string, importer: string, groups: JsonMap, skipped: Set<string>) {
  const modules = NodePath.join(root, importer, "node_modules");
  const commands = new Map<string, string[]>();
  const locked = GROUPS.flatMap((group) => Object.entries(asMap(groups[group] ?? {}, group)));
  for (const [alias, entry] of locked) {
    const version = String(asMap(entry, `${importer} ${alias}`).version);
    const link = NodePath.join(modules, alias);
    if (version.startsWith("link:")) {
      checkLink(link, NodePath.join(root, importer, version.slice(5)));
      continue;
    }
    const renamed = !version.startsWith("file:") && withoutPeers(version).indexOf("@", 1) > 0;
    const id = renamed ? version : `${alias}@${version}`;
    if (skipped.has(id)) continue;
    const target = packageDirectory(root, id);
    checkLink(link, target);
    const manifest = readJson(NodePath.join(target, "package.json"));
    const name = packageName(id);
    const wanted = withoutPeers(id).slice(name.length + 1);
    requireSame(`the package name in ${target}`, manifest.name, name);
    if (!wanted.startsWith("file:")) requireSame(`${target} version`, manifest.version, wanted);
    const bin = typeof manifest.bin === "string" ? { [name]: manifest.bin } : manifest.bin;
    for (const [command, file] of Object.entries(asMap(bin ?? {}, `${name} bin`))) {
      const shim = NodePath.join(modules, ".bin", command.replace(/^@[^/]+\//u, ""));
      const paths = [target, link].map((directory) => NodePath.join(directory, String(file)));
      commands.set(shim, [...(commands.get(shim) ?? []), ...paths]);
    }
  }
  for (const [shim, targets] of commands) checkCommand(shim, targets);
}

function fileDigests(directory: string, cutoff = Infinity, prefix = ""): JsonMap {
  const files: JsonMap = {};
  // pnpm omits .gitignore. On a legacy tree check it and its parent for edits or removals.
  function changed(path: string) {
    if (cutoff === Infinity) return;
    const { mtimeMs, ctimeMs } = NodeFS.lstatSync(path);
    if (Math.max(mtimeMs, ctimeMs) > cutoff) reject(path + " changed after installation");
  }
  changed(NodePath.join(directory, prefix));
  for (const entry of entries(NodePath.join(directory, prefix))) {
    const file = `${prefix}${entry.name}`;
    if (file === "node_modules") continue;
    if (entry.name === ".gitignore") changed(NodePath.join(directory, file));
    if (entry.isDirectory()) Object.assign(files, fileDigests(directory, cutoff, `${file}/`));
    else if (entry.isFile()) files[file] = digest(read(directory, file));
    else reject(`${NodePath.join(directory, file)} is a link`);
  }
  return files;
}

function checkSettings(workspace: JsonMap, settings: JsonMap): void {
  const { workspacePackagePatterns: packages, catalogs = {} } = settings;
  const catalog = asMap(catalogs, "pnpm's recorded catalogs").default;
  const recorded: Record<string, Json | undefined> = { ...settings, packages, catalog };
  const filled = (value?: Json) => (same(value, {}) || same(value, []) ? undefined : value);
  const skills = Object.fromEntries(
    Object.entries(asMap(workspace.permissions, "permissions")).map(([name, rule]) => [
      name,
      asMap(rule, name).skills ?? reject("Missing skill policy for " + name),
    ]),
  );
  requireSame("skills", settings.allowSkills, skills);
  const names = new Set([...Object.keys(workspace), ...REMOVABLE_SETTINGS.split(" ")]);
  for (const name of names.difference(IGNORED_SETTINGS)) {
    if (same(filled(workspace[name]), filled(recorded[name]))) continue;
    reject(`the pnpm setting ${name} differs from the one used at install`);
  }
}

/** Returns what a receipt must match, or undefined when nothing is installed. */
function verifyInstall(root: string): JsonMap | undefined {
  const at = (path: string) => NodePath.join(root, path);
  const fromRoot = (path: string) => NodePath.relative(root, path).replaceAll("\\", "/") || ".";
  const identity = gitIdentity(root);
  const { packageManager, engines } = readJson(at("package.json"));
  requireSame("the pinned package manager", packageManager, VERIFIED_PNPM);
  const pinnedNode = asMap(engines, "engines").node;
  if (typeof pinnedNode !== "string") reject("Missing Node version in package.json");
  if (process.versions.node !== pinnedNode) {
    reject(
      `Running Node ${process.versions.node}. Run the command with the full path to Node ${pinnedNode} from package.json`,
    );
  }
  const workspace = parseYaml(read(at("pnpm-workspace.yaml")).toString(), "pnpm-workspace.yaml");
  const patterns = asList(workspace.packages).map((pattern) => `${pattern}/package.json`);
  const found = NodeFS.globSync(["package.json", ...patterns], { cwd: root });
  const projects = found.map((file) => fromRoot(at(NodePath.dirname(file)))).toSorted();
  const present = projects.filter((project) => lstat(at(`${project}/node_modules`)));
  const lockBytes = read(at("pnpm-lock.yaml"));
  const hook = digest(read(at(".pnpmfile.cjs")), "sha256", "base64");
  const checksum = /^pnpmfileChecksum: (\S+)$/mu.exec(lockBytes.toString())?.[1];
  requireSame(".pnpmfile.cjs", checksum, `sha256-${hook}`);
  if (present.length === 0) return undefined;
  for (const project of new Set([".", ...present])) entries(at(`${project}/node_modules`));

  const modules = readJson(at("node_modules/.modules.yaml"));
  const state = readJson(at("node_modules/.pnpm-workspace-state-v1.json"));
  const validation = asMap(state.validation, "pnpm's validation record");
  const recordedProjects = Object.keys(asMap(state.projects, "pnpm's project list")).map(fromRoot);
  const everyGroup = Object.fromEntries(GROUPS.map((group) => [group, true]));
  requireSame("the installing pnpm", modules.packageManager, VERIFIED_PNPM);
  requireSame("the layout version", modules.layoutVersion, 5);
  requireSame("the linker", modules.nodeLinker, "isolated");
  requireSame("the store", fromRoot(String(modules.virtualStoreDir)), "node_modules/.pnpm");
  requireSame("the set of installed groups", modules.included, everyGroup);
  requireSame("the list of unfinished build scripts", modules.pendingBuilds, []);
  requireSame("the filtered install flag", state.filteredInstall, false);
  requireSame("the hook list", asList(state.pnpmfiles).map(fromRoot), [".pnpmfile.cjs"]);
  requireSame("the installed project list", recordedProjects.toSorted(), projects);
  requireSame("the installed lockfile", validation.lockfile, digest(lockBytes).slice(0, 32));
  const settings = asMap(state.settings, "pnpm's recorded settings");
  checkSettings(workspace, settings);
  for (const name of [
    "nodeLinker",
    "allowBuilds",
    "virtualStoreDirMaxLength",
    "hoistPattern",
    "publicHoistPattern",
  ]) {
    requireSame(name, modules[name], settings[name]);
  }
  requireSame("store name length", modules.virtualStoreDirMaxLength, STORE_NAME_LIMIT);
  requireSame("build policy", settings.dangerouslyAllowAllBuilds, false);
  requireSame("supported targets", settings.supportedArchitectures, {
    os: ["current", "linux"],
    cpu: ["current", "x64"],
    libc: ["current", "glibc"],
  });
  const store = String(modules.storeDir);
  const expected =
    settings.storeDir ?? NodePath.join(process.env.LOCALAPPDATA ?? "", "pnpm/store/v11");
  if (
    typeof expected !== "string" ||
    !NodePath.isAbsolute(expected) ||
    !samePath(store, expected) ||
    !lstat(NodePath.join(store, "files"))?.isDirectory() ||
    !lstat(NodePath.join(store, "index.db"))?.isFile() ||
    !samePath(NodeFS.realpathSync.native(store), store)
  )
    reject("The installed pnpm store is missing or different");
  // The first lock document only pins pnpm itself, and pnpm omits it from the installed copy.
  const lockText = lockBytes.toString().split("\n---\n").at(-1) ?? "";
  const lock = parseYaml(lockText, "pnpm-lock.yaml");
  const installedLock = parseYaml(read(at("node_modules/.pnpm/lock.yaml")).toString(), "lock.yaml");
  if (!same(installedLock, lock)) reject("the installed packages come from a different lockfile");
  const patches = asMap(lock.patchedDependencies ?? {}, "locked patches");
  for (const [id, file] of Object.entries(asMap(workspace.patchedDependencies ?? {}, "patches"))) {
    requireSame(String(file), digest(read(at(String(file)))), patches[id]);
  }
  for (const [, integrity, file = ""] of lockText.matchAll(LOCAL_ARCHIVE)) {
    requireSame(file, digest(read(at(file)), "sha512", "base64"), integrity);
  }
  const local = asMap(
    asMap(validation.localDependencies, "local inputs")[String(validation.lockfile)],
    "recorded paths",
  );
  requireSame(
    "local archives",
    asList(local.tarballs).map(fromRoot).toSorted(),
    Array.from(lockText.matchAll(LOCAL_ARCHIVE), (match) => String(match[2])).toSorted(),
  );
  const packages = asMap(lock.packages, "locked packages");
  const snapshots = asMap(lock.snapshots, "locked snapshots");
  const unneeded = (id: string) => {
    const { os, cpu, libc } = asMap(packages[withoutPeers(id)], `skipped package ${id}`);
    const native = os === `[${process.platform}]` && cpu === `[${process.arch}]`;
    const wsl = os === "[linux]" && cpu === "[x64]" && (!libc || libc === "[glibc]");
    return !native && !wsl && asMap(snapshots[id], `skipped package ${id}`).optional === true;
  };
  const skipped = new Set(asList(modules.skipped).filter(unneeded));
  const stored = new Set(
    entries(at("node_modules/.pnpm"))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name),
  );
  const installed = Object.keys(snapshots).filter((id) => !skipped.has(id));
  const absent = installed.find((id) => !stored.has(storeName(id)));
  if (absent) reject(`the locked package ${absent} is not installed`);
  const manifests = asMap(validation.manifestFiles, "pnpm's manifest record");
  const importers = asMap(lock.importers, "locked projects");
  for (const project of projects) {
    const current = readJson(at(`${project}/package.json`));
    const recorded = asMap(asMap(manifests[project], project).fields, `${project} manifest record`);
    const changed = Object.keys({ ...current, ...recorded }).find(
      (key) => (key in recorded || INSTALL_FIELD.test(key)) && !same(current[key], recorded[key]),
    );
    if (changed) reject(`${project}/package.json changed its ${changed} after the install`);
    checkImporter(root, project, asMap(importers[project], `locked project ${project}`), skipped);
  }
  for (const [id, aliases] of Object.entries(asMap(modules.hoistedDependencies, "hoisted list"))) {
    for (const [alias, visibility] of Object.entries(asMap(aliases, id))) {
      if (visibility !== "public" || skipped.has(id)) continue;
      checkLink(at(`node_modules/${alias}`), packageDirectory(root, id));
    }
  }
  const localPackages: JsonMap = {};
  for (const [, key = "", directory = ""] of lockText.matchAll(LOCAL_FOLDER)) {
    if (lstat(at(directory + "/node_modules"))) reject("Unexpected dependencies in " + directory);
    if (typeof validation.recordedAtNs !== "number") reject("Missing install timestamp");
    const source = fileDigests(at(directory), validation.recordedAtNs / 1e6);
    localPackages[directory] = source;
    for (const id of installed.filter((candidate) => withoutPeers(candidate) === yamlScalar(key))) {
      const copy = fileDigests(packageDirectory(root, id));
      const changed = Object.keys({ ...source, ...copy }).find(
        (file) => source[file] !== copy[file] && NodePath.basename(file) !== ".gitignore",
      );
      if (changed) reject(`${directory}/${changed} differs from its installed copy`);
    }
  }
  requireSame(
    "local packages",
    asList(local.directories).map(fromRoot).toSorted(),
    Object.keys(localPackages).toSorted(),
  );
  const runtime = `${process.platform}-${process.arch}-${process.version}`;
  const tree = digest(read(at("node_modules/.modules.yaml")));
  return {
    checkout: root,
    ...identity,
    runtime,
    workspace,
    tree,
    localPackages,
    lock: digest(lockBytes),
  };
}

function examine(root: string, receiptPath?: string): JsonMap | undefined {
  try {
    const evidence = verifyInstall(root);
    if (!evidence || !receiptPath || !lstat(receiptPath)) return evidence;
    const stat = lstat(receiptPath);
    if (!stat?.isFile() || stat.nlink !== 1) reject("Invalid install receipt");
    const receipt = readJson(receiptPath);
    const keys = Object.keys({ ...receipt, ...evidence });
    const changed = keys.filter((key) => !same(receipt[key], evidence[key]));
    if (changed.length > 0) reject(`the install receipt has a different ${changed.join(", ")}`);
    return evidence;
  } catch (cause) {
    const advice =
      "Check the branch and local edits with git status --short --branch. Use the original checkout and inputs or request an authorized repair. Never copy node_modules here.";
    throw new Error(`Cannot reuse dependencies in ${root}. ${String(cause)}. ${advice}`, { cause });
  }
}

/** A receipt can only add reasons to reject. Without one, every other check must still pass. */
export function inspectDependencies(root: string): "missing" | "ready" {
  const checkout = NodeFS.realpathSync.native(root);
  return examine(checkout, NodePath.join(checkout, RECEIPT)) ? "ready" : "missing";
}

/** Call only after a frozen install succeeds, while still holding this checkout's install lock. */
export function recordDependencies(root: string): void {
  const checkout = NodeFS.realpathSync.native(root);
  const evidence = examine(checkout) ?? reject(`The install left no node_modules in ${checkout}`);
  const path = NodePath.join(checkout, RECEIPT);
  const draft = `${path}.${process.pid}.tmp`;
  NodeFS.writeFileSync(draft, `${JSON.stringify(evidence, null, 2)}\n`, { flag: "wx" });
  NodeFS.renameSync(draft, path);
}
