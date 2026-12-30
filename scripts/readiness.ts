// oxlint-disable effecttsgo/node-builtin-import, t3code/no-global-process-runtime -- runs before dependencies exist, so only Node built-ins are available.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import {
  isInside,
  lockedId,
  packageName,
  sharedPackagePaths,
  sharedStore,
  usesSharedStore,
  withoutPeers,
  type Json,
  type JsonMap,
} from "./shared-store.ts";

type Entry = Pick<NodeFS.Stats, "isSymbolicLink">;
type Packages = {
  directoryOf: (id: string) => string;
  versionOf: (id: string) => string | undefined;
  skipped: Set<string>;
};

// The pnpm metadata read below is undocumented and was checked against this version only.
const VERIFIED_PNPM = "pnpm@12.26.0";
const STORE_NAME_LIMIT = 60;
const RECEIPT = "node_modules/.jeongu-dependencies.json";
const GROUPS = ["dependencies", "devDependencies", "optionalDependencies"];
export const INSTALL_FIELD = /^(?:name|version|bin|engines|.*ependenc.*)$/u;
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
const samePath = (left: string, right: string) =>
  left === right || NodePath.relative(left, right) === "";
const digest = (data: string | Buffer, algorithm = "sha256", encoding: "hex" | "base64" = "hex") =>
  NodeCrypto.hash(algorithm, data, encoding);
const asList = (value: Json | undefined) => (Array.isArray(value) ? value.map(String) : []);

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

function checkLink(link: string, target: string, entry: Entry | undefined = lstat(link)): void {
  if (!entry?.isSymbolicLink()) return reject(`${link} is missing or is not a link`);
  let actual = "nothing";
  try {
    actual = NodeFS.realpathSync.native(link);
  } catch (cause) {
    if (!(cause instanceof Error && "code" in cause && cause.code === "ENOENT")) throw cause;
  }
  if (!samePath(actual, target)) reject(`${link} leads to ${actual}, not ${target}`);
}

function checkCanonicalFile(file: string): void {
  const stat = lstat(file);
  if (!stat?.isFile() || !samePath(file, NodeFS.realpathSync.native(file)))
    reject(`${file} is missing or redirected`);
}

function checkCommand(shim: string, candidates: { canonical: string; targets: string[] }[]): void {
  for (const file of [shim, shim + ".cmd"]) checkCanonicalFile(file);
  const recorded = /# cmd-shim-target=(.+)\s*$/u.exec(read(shim).toString())?.[1] ?? "";
  const match = candidates.find(({ targets }) => targets.some((path) => samePath(path, recorded)));
  const target = match?.targets.find((path) => samePath(path, recorded));
  if (!match || !target) return reject(`${shim} does not start the locked package`);
  checkCanonicalFile(match.canonical);
  if (!samePath(NodeFS.realpathSync.native(target), match.canonical))
    reject(`${shim} resolves outside its locked package`);
  const launch = `"%~dp0\\${NodePath.relative(NodePath.dirname(shim), target)}"`;
  if (!read(`${shim}.cmd`).includes(launch)) reject(`${shim}.cmd does not run ${launch}`);
}

function checkManifest(directory: string, id: string, version: string | undefined): JsonMap {
  const manifest = readJson(NodePath.join(directory, "package.json"));
  requireSame(`the package name in ${directory}`, manifest.name, packageName(id));
  if (version !== undefined) requireSame(`${directory} version`, manifest.version, version);
  return manifest;
}

/** Any checkout can write to the shared store, so a correct path does not prove what is in it. */
function checkSharedPackage(id: string, children: Map<string, string>, packages: Packages): void {
  const target = packages.directoryOf(id);
  if (!samePath(NodeFS.realpathSync.native(target), target)) reject(`${target} is redirected`);
  checkManifest(target, id, packages.versionOf(id));
  const nested = NodePath.join(target, "node_modules");
  if (lstat(nested)) {
    const unexpected = entries(nested).find(
      (entry) => entry.name !== ".bin" || !entry.isDirectory(),
    );
    if (unexpected)
      reject(`${NodePath.join(nested, unexpected.name)} is an unexpected nested entry in ${id}`);
  }
  const name = packageName(id);
  const modules = NodePath.join(target, name.startsWith("@") ? "../.." : "..");
  const found = new Map<string, Entry>();
  for (const entry of entries(modules)) {
    if (!entry.name.startsWith("@")) found.set(entry.name, entry);
    else
      for (const child of entries(NodePath.join(modules, entry.name)))
        found.set(`${entry.name}/${child.name}`, child);
  }
  for (const [alias, child] of children) {
    const entry = found.get(alias);
    // pnpm leaves out a package's link to itself and links to packages for other platforms.
    if (alias === name || (!entry && packages.skipped.has(child))) continue;
    if (!entry) reject(`${NodePath.join(modules, alias)} is missing`);
    checkLink(NodePath.join(modules, alias), packages.directoryOf(child), entry);
  }
  const extra = found.keys().find((alias) => alias !== name && !children.has(alias));
  if (extra) reject(`${NodePath.join(modules, extra)} is not a locked dependency of ${id}`);
}

function binEntries(manifest: JsonMap, name: string, required: boolean): [string, string][] {
  const raw = manifest.bin;
  if (raw === undefined) {
    if (required) reject(`${name} is missing its locked bin field`);
    return [];
  }
  const map = typeof raw === "string" ? { [name]: raw } : asMap(raw, `${name} bin`);
  const list = Object.entries(map).map(([command, file]): [string, string] => {
    if (!command || command !== command.trim() || typeof file !== "string" || !file.trim())
      reject(`${name} has an invalid bin entry ${JSON.stringify(command)}`);
    const shim = command.replace(/^@[^/]+\//u, "");
    if (!shim || shim.includes("/") || shim.includes("\\") || shim === "." || shim === "..")
      reject(`${name} has an invalid bin command ${JSON.stringify(command)}`);
    return [shim, file];
  });
  if (required && list.length === 0) reject(`${name} has an empty locked bin field`);
  return list;
}

function checkImporter(
  root: string,
  importer: string,
  groups: JsonMap,
  packages: Packages,
  metadata: (id: string) => JsonMap,
) {
  const modules = NodePath.join(root, importer, "node_modules");
  const commands = new Map<string, { canonical: string; targets: string[] }[]>();
  const locked = GROUPS.flatMap((group) => Object.entries(asMap(groups[group] ?? {}, group)));
  for (const [alias, entry] of locked) {
    const version = String(asMap(entry, `${importer} ${alias}`).version);
    const link = NodePath.join(modules, alias);
    if (version.startsWith("link:")) {
      const project = NodePath.join(root, importer, version.slice(5));
      if (!isInside(root, project)) reject(`${link} is locked to ${project} outside this checkout`);
      checkLink(link, project);
      continue;
    }
    const id = lockedId(alias, version);
    if (packages.skipped.has(id)) continue;
    const target = packages.directoryOf(id);
    checkLink(link, target);
    const manifest = checkManifest(target, id, packages.versionOf(id));
    const name = packageName(id);
    for (const [command, file] of binEntries(manifest, name, metadata(id).hasBin === true)) {
      const shim = NodePath.join(modules, ".bin", command);
      const canonical = NodePath.join(target, file);
      if (!isInside(target, canonical)) reject(`${name} bin ${command} escapes ${target}`);
      const targets = [canonical, NodePath.join(link, file)];
      commands.set(shim, [...(commands.get(shim) ?? []), { canonical, targets }]);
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
  const at = (path: string) => {
    const full = NodePath.join(root, path);
    return isInside(root, full) ? full : reject(`${path} is outside this checkout`);
  };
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
  requireSame("the set of installed groups", modules.included, everyGroup);
  requireSame("the list of unfinished build scripts", modules.pendingBuilds, []);
  requireSame("the filtered install flag", state.filteredInstall, false);
  requireSame("the hook list", asList(state.pnpmfiles).map(fromRoot), [".pnpmfile.cjs"]);
  requireSame("the installed project list", recordedProjects.toSorted(), projects);
  requireSame("the installed lockfile", validation.lockfile, digest(lockBytes).slice(0, 32));
  const settings = asMap(state.settings, "pnpm's recorded settings");
  const shared = usesSharedStore(root);
  if ((settings.enableGlobalVirtualStore ?? false) !== shared) {
    reject(
      shared
        ? "this checkout asked for shared packages but has its own copies"
        : "this checkout has shared packages without having asked for them",
    );
  }
  requireSame("shared layout", settings.globalVirtualStoreLayoutVersion, shared ? 4 : undefined);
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
  const store = typeof modules.storeDir === "string" ? modules.storeDir : "";
  const recordedStore = settings.storeDir;
  const expected = shared
    ? sharedStore(root)
    : (recordedStore ?? NodePath.join(process.env.LOCALAPPDATA ?? "", "pnpm/store/v11"));
  const filesDir = store ? NodePath.join(store, "files") : "";
  const indexFile = store ? NodePath.join(store, "index.db") : "";
  const indexStat = indexFile ? lstat(indexFile) : undefined;
  if (
    typeof expected !== "string" ||
    !NodePath.isAbsolute(expected) ||
    !samePath(store, expected) ||
    (shared && (typeof recordedStore !== "string" || !samePath(recordedStore, expected))) ||
    (!shared &&
      recordedStore !== undefined &&
      (typeof recordedStore !== "string" || !samePath(recordedStore, store))) ||
    !lstat(filesDir)?.isDirectory() ||
    !samePath(NodeFS.realpathSync.native(filesDir), filesDir) ||
    !indexStat?.isFile() ||
    indexStat.nlink !== 1 ||
    !samePath(NodeFS.realpathSync.native(indexFile), indexFile) ||
    !samePath(NodeFS.realpathSync.native(store), store)
  )
    reject("The installed pnpm store is missing or different");
  const virtualStore = shared ? NodePath.join(store, "links") : at("node_modules/.pnpm");
  if (!samePath(String(modules.virtualStoreDir), virtualStore))
    reject(`the package directory is ${String(modules.virtualStoreDir)}, not ${virtualStore}`);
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
  const locked = asMap(lock.packages, "locked packages");
  const snapshots = asMap(lock.snapshots, "locked snapshots");
  const metadata = (id: string) => asMap(locked[withoutPeers(id)], `locked package ${id}`);
  const unneeded = (id: string) => {
    const { os, cpu, libc } = metadata(id);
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
  const childrenOf = (id: string) => {
    const { dependencies, optionalDependencies } = asMap(snapshots[id], `locked snapshot ${id}`);
    const groups = [dependencies, optionalDependencies].map((group) => asMap(group ?? {}, id));
    const versions = groups.flatMap((group) => Object.entries(group));
    return new Map(versions.map(([alias, version]) => [alias, lockedId(alias, String(version))]));
  };
  const builds = asMap(workspace.allowBuilds ?? {}, "allowed build scripts");
  const paths = shared
    ? sharedPackagePaths(root, Object.keys(snapshots), metadata, childrenOf, builds)
    : new Map(installed.map((id) => [id, storeName(id)]));
  const packages: Packages = {
    skipped,
    directoryOf(id) {
      const path = paths.get(id) ?? reject(`the lockfile does not contain ${id}`);
      return NodePath.join(virtualStore, path, "node_modules", packageName(id));
    },
    versionOf(id) {
      const version = metadata(id).version ?? withoutPeers(id).slice(packageName(id).length + 1);
      return String(version).startsWith("file:") ? undefined : String(version);
    },
  };
  if (shared) {
    const copies = stored.difference(new Set(["node_modules"]));
    if (copies.size > 0) reject(`shared packages also have local copies (${[...copies][0]})`);
    for (const id of installed) checkSharedPackage(id, childrenOf(id), packages);
  } else {
    const absent = installed.find((id) => !stored.has(storeName(id)));
    if (absent) reject(`the locked package ${absent} is not installed`);
  }
  const manifests = asMap(validation.manifestFiles, "pnpm's manifest record");
  const importers = asMap(lock.importers, "locked projects");
  for (const project of projects) {
    const current = readJson(at(`${project}/package.json`));
    const recorded = asMap(asMap(manifests[project], project).fields, `${project} manifest record`);
    const changed = Object.keys({ ...current, ...recorded }).find(
      (key) => (key in recorded || INSTALL_FIELD.test(key)) && !same(current[key], recorded[key]),
    );
    if (changed) reject(`${project}/package.json changed its ${changed} after the install`);
    checkImporter(
      root,
      project,
      asMap(importers[project], `locked project ${project}`),
      packages,
      metadata,
    );
  }
  for (const [id, aliases] of Object.entries(asMap(modules.hoistedDependencies, "hoisted list"))) {
    for (const [alias, visibility] of Object.entries(asMap(aliases, id))) {
      if (skipped.has(id)) continue;
      const target = id in snapshots ? packages.directoryOf(id) : at(id);
      if (visibility === "public") checkLink(at(`node_modules/${alias}`), target);
      // Commands find undeclared packages here, because the shared store is outside the checkout.
      else if (shared) checkLink(at(`node_modules/.pnpm/node_modules/${alias}`), target);
    }
  }
  const localPackages: JsonMap = {};
  for (const [, key = "", directory = ""] of lockText.matchAll(LOCAL_FOLDER)) {
    if (lstat(at(directory + "/node_modules"))) reject("Unexpected dependencies in " + directory);
    if (typeof validation.recordedAtNs !== "number") reject("Missing install timestamp");
    const source = fileDigests(at(directory), validation.recordedAtNs / 1e6);
    localPackages[directory] = source;
    for (const id of installed.filter((candidate) => withoutPeers(candidate) === yamlScalar(key))) {
      const copy = fileDigests(packages.directoryOf(id));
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
    // Receipts of checkouts with their own packages stay as they were.
    ...(shared ? { sharedStore: store } : {}),
  };
}

function examine(root: string, receiptPath?: string): JsonMap | undefined {
  try {
    const evidence = verifyInstall(root);
    if (!evidence || !receiptPath) return evidence;
    const stat = lstat(receiptPath);
    if (!stat) {
      if (evidence.sharedStore !== undefined)
        reject("Missing install receipt for shared dependencies");
      return evidence;
    }
    if (!stat.isFile() || stat.nlink !== 1) reject("Invalid install receipt");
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

/** Shared checkouts require a matching receipt; legacy local checkouts still work without one. */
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
