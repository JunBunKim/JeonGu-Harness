// oxlint-disable effecttsgo/node-builtin-import, t3code/no-global-process-runtime -- runs before dependencies exist, so only Node built-ins are available.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export type Json = string | number | boolean | null | Json[] | JsonMap;
export type JsonMap = { [key: string]: Json };
type Fields = (readonly [key: string, encoded: string])[];
type Graph = Map<string, { identity: string; children: Map<string, string> }>;

const lstat = (path: string) => NodeFS.lstatSync(path, { throwIfNoEntry: false });

export function isInside(parent: string, path: string): boolean {
  const relative = NodePath.relative(parent, path);
  return !NodePath.isAbsolute(relative) && relative.split(NodePath.sep, 1).join("") !== "..";
}

export const packageName = (id: string) => id.slice(0, id.indexOf("@", 1));
export const withoutPeers = (id: string) => id.split("(", 1).join("");

/** An alias can install a package under another name, as in `alias: name@1.0.0`. */
export function lockedId(alias: string, version: string): string {
  const renamed = !version.startsWith("file:") && withoutPeers(version).indexOf("@", 1) > 0;
  return renamed ? version : `${alias}@${version}`;
}

/** Source setup writes this once, before the first install. No checkout has it by default. */
export const sharedStoreRequest = (root: string) =>
  NodePath.join(root, ".t3", "shared-dependencies");

export function usesSharedStore(root: string): boolean {
  const request = sharedStoreRequest(root);
  const stat = lstat(request);
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error(`Redirected ${request}`);
  return stat !== undefined;
}

/** Returns pnpm's versioned directory in the private store, or throws before pnpm can write elsewhere. */
export function sharedStore(root: string): string {
  const base = process.env.LOCALAPPDATA ?? "";
  if (process.platform !== "win32" || !NodePath.isAbsolute(base))
    throw new Error("The shared JeonGu store needs Windows and LOCALAPPDATA");
  const parent = NodePath.join(base, "JeonGu", "pnpm-store");
  const store = NodePath.join(parent, "v11");
  const { dev } = NodeFS.statSync(root);
  for (const path of [
    parent,
    store,
    NodePath.join(store, "files"),
    NodePath.join(store, "links"),
  ]) {
    const stat = lstat(path);
    // pnpm creates the inner directories. The parent is created when sharing is activated.
    if (!stat && path !== parent) continue;
    if (!stat?.isDirectory() || NodePath.relative(NodeFS.realpathSync.native(path), path) !== "")
      throw new Error(`The shared store directory ${path} is missing or redirected`);
    if (stat.dev !== dev) throw new Error(`${path} is on a different drive from ${root}`);
  }
  return store;
}

/** Only an install gets these. A dev server would pass them on to installs in other projects. */
export function sharedInstallSettings(env: NodeJS.ProcessEnv, root: string): NodeJS.ProcessEnv {
  // Windows ignores case in names, so an inherited PNPM_CONFIG_STORE_DIR could win over ours.
  const inherited = Object.entries(env).filter(([name]) => !/^pnpm_config_/iu.test(name));
  return {
    ...Object.fromEntries(inherited),
    pnpm_config_store_dir: NodePath.dirname(sharedStore(root)),
    pnpm_config_enable_global_virtual_store: "true",
    pnpm_config_package_import_method: "hardlink",
    pnpm_config_verify_store_integrity: "true",
    pnpm_config_verify_deps_before_run: "error",
  };
}

// pnpm hashes the byte format of npm's object-hash. Every value it hashes here is a string or object.
const text = (value: string) => `string:${value.length}:${value}`;
const object = (fields: Fields) =>
  `object:${fields.length}:${fields.map(([key, value]) => `${text(key)}:${value},`).join("")}`;
const sorted = (fields: Fields) => object(fields.toSorted(([a], [b]) => (a < b ? -1 : 1)));
const hash = (encoded: string) => NodeCrypto.hash("sha256", encoded, "base64");

function known<Value>(map: Map<string, Value>, id: string): Value {
  return map.get(id) ?? raise(`The lockfile does not contain ${id}`);
}

function raise(problem: string): never {
  throw new Error(problem);
}

/** Packages that depend on each other hash as one unit, so a change below any of them moves all. */
function hashCycle(graph: Graph, members: string[], initial: Map<string, string>) {
  let labels = initial;
  const inner = (id: string) =>
    sorted(
      Array.from(known(graph, id).children).flatMap(([alias, child]): Fields => {
        const label = labels.get(child);
        return label === undefined ? [] : [[alias, text(label)]];
      }),
    );
  const relabel = (encode: (id: string, label: string) => Fields) =>
    new Map(members.map((id) => [id, hash(object(encode(id, known(labels, id))))]));
  const groups = (of: Map<string, string>) => new Set(of.values()).size;
  for (;;) {
    const refined = relabel((id, label) => [
      ["color", text(label)],
      ["deps", inner(id)],
    ]);
    if (groups(refined) === groups(labels)) break;
    labels = refined;
  }
  const shape = new Map(members.map((id) => [known(labels, id), inner(id)]));
  const component = text(hash(sorted(Array.from(shape))));
  return relabel((_, label) => [
    ["component", component],
    ["member", text(label)],
  ]);
}

function hashGraph(graph: Graph): Map<string, string> {
  const hashes = new Map<string, string>();
  const visits = new Map<string, number>();
  const open: string[] = [];
  function visit(id: string): number {
    const index = visits.size;
    visits.set(id, index);
    open.push(id);
    let lowest = index;
    for (const child of known(graph, id).children.values()) {
      if (!hashes.has(child)) lowest = Math.min(lowest, visits.get(child) ?? visit(child));
    }
    if (lowest < index) return lowest;
    const members = open.splice(open.lastIndexOf(id));
    const own = members.map((member) => {
      const { identity, children } = known(graph, member);
      const outer = Array.from(children).flatMap(([alias, child]): Fields => {
        const childHash = hashes.get(child);
        return childHash === undefined ? [] : [[alias, text(childHash)]];
      });
      const fields: Fields = [
        ["deps", sorted(outer)],
        ["id", text(identity)],
      ];
      return [member, hash(object(fields))] as const;
    });
    const cyclic = members.length > 1 || new Set(known(graph, id).children.values()).has(id);
    const finished = cyclic ? hashCycle(graph, members, new Map(own)) : own;
    for (const [member, value] of finished) hashes.set(member, value);
    return index;
  }
  for (const id of graph.keys()) if (!hashes.has(id)) visit(id);
  return hashes;
}

/**
 * Computes the directory pnpm's shared layout 4 gives each locked package, relative to `links`.
 * It covers integrity, patch, peers, every dependency below, and whether build scripts ran.
 * A package copied from a local folder also gets this checkout's path, so no other checkout can use it.
 */
export function sharedPackagePaths(
  checkout: string,
  ids: string[],
  metadata: (id: string) => JsonMap,
  children: (id: string) => Map<string, string>,
  allowBuilds: JsonMap,
): Map<string, string> {
  const graph: Graph = new Map();
  const versions = new Map<string, string>();
  const built = new Set<string>();
  for (const id of ids) {
    const name = packageName(id);
    const bare = withoutPeers(id);
    const { resolution, hasBin, bundledDependencies, version } = metadata(id);
    const integrity = /\bintegrity: ([^,}]+)/u.exec(String(resolution))?.[1];
    const local = /^\{directory: /u.test(String(resolution));
    if (!integrity && !local) raise(`${id} comes from a source this check cannot verify`);
    let identity = /^[^(]+(?:\(patch_hash=[^)]+\))?/u.exec(id)?.[0] ?? id;
    if (integrity) identity += `:${integrity}`;
    if ((hasBin ?? local) || bundledDependencies !== undefined)
      identity = `physical-bin-shim:${identity}`;
    if (local) identity = `${Buffer.byteLength(checkout)}:${checkout}:${identity}`;
    graph.set(id, { identity, children: children(id) });
    versions.set(id, local ? "directory" : String(version ?? bare.slice(name.length + 1)));
    const rules = [allowBuilds[bare], bare.startsWith(`${name}@file:`) ? null : allowBuilds[name]];
    if (rules.includes(true) && !rules.includes(false)) built.add(id);
  }
  for (let size = -1; size !== built.size;) {
    size = built.size;
    for (const [id, { children }] of graph)
      if (children.values().some((child) => built.has(child))) built.add(id);
  }
  const engine = `${process.platform};${process.arch};node${process.versions.node.split(".", 1).join("")}`;
  const hashes = hashGraph(graph);
  return new Map(
    Array.from(graph.keys(), (id) => {
      const fields: Fields = [
        ["engine", built.has(id) ? text(engine) : "Null"],
        ["deps", text(known(hashes, id))],
      ];
      if (built.has(id)) fields.push(["built", "bool:true"]);
      const name = packageName(id);
      const scope = name.startsWith("@") ? "" : "@";
      const folder = NodeCrypto.hash("sha256", object(fields), "hex");
      return [id, NodePath.join(scope, name, known(versions, id), folder)];
    }),
  );
}
