import { builtinModules } from "node:module";
import { posix } from "node:path";
import { adapterFor } from "./adapters";
import type { Analysis, Site, TreeName } from "./analyze";
import { shaOf } from "./git";

const DECLARATION_KEYS = [
    "dependencies",
    "devDependencies",
    "peerDependencies",
    "optionalDependencies",
    "overrides",
    "resolutions",
];
const BUILTIN = new Set(builtinModules);
/** What a manifest says about a package it does not declare, and what a missing manifest says. */
const ABSENT = JSON.stringify(DECLARATION_KEYS.map(() => null));

function parse(text: string | null): Record<string, unknown> | null {
    if (!text) {
        return null;
    }

    // Strict first: the trailing-comma cleanup would also rewrite a string such as "a,}".
    for (const candidate of [text, text.replace(/,(\s*[}\]])/g, "$1")]) {
        try {
            return JSON.parse(candidate) as Record<string, unknown>;
        } catch {}
    }

    return null;
}

function declaration(manifest: Record<string, unknown> | null, pkg: string): string {
    if (!manifest) {
        return ABSENT;
    }

    return JSON.stringify(
        DECLARATION_KEYS.map((k) => (manifest[k] as Record<string, unknown> | undefined)?.[pkg] ?? null)
    );
}

/** Manifests on the way from a file up to the root. */
function manifestsAbove(path: string): string[] {
    const out: string[] = [];
    let dir = posix.dirname(path);

    while (true) {
        out.push(dir === "." ? "package.json" : `${dir}/package.json`);

        if (dir === "." || dir === "/") {
            break;
        }

        dir = posix.dirname(dir);
    }

    return out;
}

/**
 * `DEP_DECLARED`: a package the branch's files import whose declaration changed or went away on the way to the root.
 * Compared O to B (what the base changed) and, in verify, T to R (what the rebased result declares against the old tip,
 * which also sees a declaration a conflict resolution on R dropped).
 */
function depDeclared(a: Analysis, side: TreeName): void {
    const users = new Map<string, Site[]>();
    const own = [...a.own].filter((p) => a.trees[side].has(p) && adapterFor(p));
    a.blobs.load(own.map((p) => shaOf(a.trees[side].get(p))));

    for (const p of own) {
        const adapter = adapterFor(p)!;

        for (const ref of adapter.refs(a.text(side, p) ?? "")) {
            const res = adapter.resolve(ref.spec, p, a.views[side]);

            if (res.kind !== "package" || res.name.startsWith("node:") || BUILTIN.has(res.name)) {
                continue;
            }

            const key = `${p}\0${res.name}`;
            const sites = users.get(key) ?? [];
            sites.push({ path: p, line: ref.line });
            users.set(key, sites);
        }
    }

    const found = new Map<string, { manifest: string; pkg: string; sites: Site[]; gone: boolean }>();
    const pairs: Array<[TreeName, TreeName]> =
        a.quad.mode === "verify"
            ? [
                  ["O", "B"],
                  ["T", "R"],
              ]
            : [["O", "B"]];

    for (const [from, to] of pairs) {
        const changedManifests = new Map<string, [Record<string, unknown> | null, Record<string, unknown> | null]>();

        for (const [key, sites] of users) {
            const [file, pkg] = key.split("\0") as [string, string];

            for (const m of manifestsAbove(file)) {
                if (a.trees[from].get(m) === a.trees[to].get(m)) {
                    continue;
                }

                if (!changedManifests.has(m)) {
                    changedManifests.set(m, [parse(a.text(from, m)), parse(a.text(to, m))]);
                }

                const [o, b] = changedManifests.get(m)!;
                const after = declaration(b, pkg);

                if (declaration(o, pkg) === after) {
                    continue;
                }

                const id = `${m}|${pkg}`;
                const gone = after === ABSENT;
                const known = found.get(id) ?? { manifest: m, pkg, sites: [], gone };

                for (const s of sites) {
                    if (!known.sites.some((k) => k.path === s.path && k.line === s.line)) {
                        known.sites.push(s);
                    }
                }

                found.set(id, known);
            }
        }
    }

    for (const [key, f] of found) {
        const scoped = a.cfg.tier1Scopes.some((g) => new Bun.Glob(g).match(f.pkg));
        a.add({
            key,
            tier: scoped ? 1 : 2,
            class: "DEP_DECLARED",
            kind: f.gone ? "gone" : "changed",
            unit: f.pkg,
            path: f.manifest,
            sites: f.sites.slice(0, 20),
            prints: a.prints(f.manifest),
            movedTo: [],
            successors: [],
            settledBy: scoped
                ? `read the ${f.pkg} change against the branch's uses; ack <id> --verdict ok --why "<path:line> ..."`
                : "the gates that see dep-declared, or one verdict for the group",
            group: scoped ? null : "DEP_DECLARED",
            gateKind: scoped ? null : "dep-declared",
            importProved: true,
            uses: f.sites.length,
        });
    }
}

/** Root-hoisted lock entries: name -> version, from bun.lock or package-lock.json. */
export function rootLockVersions(path: string, text: string | null): Map<string, string> {
    const out = new Map<string, string>();
    const lock = parse(text);
    const packages = lock?.packages as Record<string, unknown> | undefined;

    if (!packages) {
        return out;
    }

    for (const [key, value] of Object.entries(packages)) {
        if (path === "bun.lock") {
            const slashes = key.split("/").length - 1;

            if ((key.startsWith("@") && slashes === 1) || (!key.startsWith("@") && slashes === 0)) {
                const spec = Array.isArray(value) ? String(value[0]) : "";
                out.set(key, spec.slice(spec.lastIndexOf("@") + 1));
            }
        } else if (/^node_modules\/(@[^/]+\/)?[^/]+$/.test(key) && value && typeof value === "object") {
            const version: unknown = (value as Record<string, unknown>).version;

            if (typeof version === "string") {
                out.set(key.slice("node_modules/".length), version);
            }
        }
    }

    return out;
}

function major(version: string): number {
    return Number.parseInt(version.replace(/^[^\d]*/, ""), 10);
}

/** `LOCK_ROOT_DOWN`: a root lock entry the branch ran with (T) that steps down a major version (B in plan, R in verify). */
function lockRootDown(a: Analysis, side: TreeName): void {
    for (const lock of ["bun.lock", "package-lock.json"]) {
        if (!a.trees.T.has(lock) || a.trees.T.get(lock) === a.trees[side].get(lock)) {
            continue;
        }

        const before = rootLockVersions(lock, a.text("T", lock));
        const after = rootLockVersions(lock, a.text(side, lock));

        for (const [name, version] of before) {
            const now = after.get(name);

            if (!now || !(major(now) < major(version))) {
                continue;
            }

            a.add({
                key: `${lock}|${name}`,
                tier: 2,
                class: "LOCK_ROOT_DOWN",
                kind: `${version} -> ${now}`,
                unit: name,
                path: lock,
                sites: [{ path: lock, text: `${name} ${version} -> ${now}` }],
                prints: a.prints(lock),
                movedTo: [],
                successors: [],
                settledBy: "a hint: run the branch's tests that reach this package; one verdict for the group",
                group: "LOCK_ROOT_DOWN",
                gateKind: null,
                importProved: false,
                uses: 0,
            });
        }
    }
}

/** 3.D ambient: declarations and the root lock. GENERATED rows come from the file table. */
export function ambient(a: Analysis): void {
    const side: TreeName = a.quad.mode === "plan" ? "B" : "R";
    depDeclared(a, a.quad.mode === "plan" ? "M" : "R");
    lockRootDown(a, side);
}
