#!/usr/bin/env bun
/**
 * Typecheck a SwiftPM package with `swiftc` alone: every library and executable target emits its module, and test
 * targets are typechecked against those fresh modules. No binary is produced or launched, so it works while syspolicyd is stuck (a
 * fresh build output or test bundle hangs at its first launch then) and while another session holds the one Swift
 * build slot. It proves the code compiles, not that tests pass: run the tests when a build is allowed.
 *
 *   bun swift-typecheck.ts --package <dir> [--deps <dir with prebuilt .swiftmodule files>] [--out <dir>]
 *       [--dump <package dir>=<saved dump-package json>]…
 *
 * `dump-package` evaluates Package.swift: on a manifest cache miss SwiftPM compiles it into a new program and runs
 * it, which hangs while syspolicyd is stuck. Save the dumps while it works and pass `--dump` for the package and for
 * each local dependency it uses; then nothing is evaluated, and a missing or stale dump is an error.
 *
 * The targets come from `swift package dump-package`, so targets that the manifest computes are seen too. Local path
 * dependencies are typechecked first from this checkout, so a change in one is checked against the package that uses it.
 * External package products are not built here: `--deps` points at a build that has them (default: the package's build
 * in the main checkout, `<main>/<same relative path>/.build`). Measured 2026-10-14: GenesisKit 113 s plus its tests
 * 23 s; ax-tool and SnapshotSupport in under a minute.
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { flag, loadRun } from "./run";

interface TargetDependency {
    name: string;
    /** A product of another package; `package` is its identity. */
    package?: string;
    /** `.target` names a target of this package; `.byName` may name a product instead. */
    local: boolean;
}

interface Target {
    kind: "target" | "executableTarget" | "testTarget";
    name: string;
    path: string;
    sources: string[] | undefined;
    exclude: string[];
    defines: string[];
    resources: boolean;
    dependencies: TargetDependency[];
}

/** A `.when(…)` of a setting or a target dependency. */
interface DumpedCondition {
    platformNames?: string[];
    config?: string | null;
    traits?: string[] | null;
}

interface DumpedDependency {
    target?: [string, DumpedCondition | null];
    byName?: [string, DumpedCondition | null];
    product?: [string, string, unknown, DumpedCondition | null];
}

interface DumpedPackage {
    platforms?: { platformName: string; version: string }[];
    products?: { name: string; targets: string[] }[];
    dependencies?: { fileSystem?: { identity: string; path: string }[] }[];
    traits?: { name: string; enabledTraits?: string[] }[];
    targets: {
        name: string;
        type: string;
        path?: string;
        sources?: string[];
        exclude?: string[];
        resources?: unknown[];
        dependencies?: DumpedDependency[];
        settings?: { tool: string; kind: { define?: { _0: string } }; condition?: DumpedCondition | null }[];
    }[];
}

/** A target together with the package that declares it: the package name and the source root are per package. */
interface PackageTarget extends Target {
    pkg: string;
}

const KINDS: Record<string, Target["kind"] | undefined> = {
    regular: "target",
    executable: "executableTarget",
    test: "testTarget",
};

/** Where SwiftPM leaves built modules under `.build`: the app build's scratch folder, then a plain build, old then new layout. */
const MODULE_DIRS = ["opt/out/Products/Debug", "out/Products/Debug", "arm64-apple-macosx/debug/Modules"];

export function swiftCompilerCommand(options: { pkg: string; triple: string; args: string[] }): string[] {
    const identity = basename(resolve(options.pkg))
        .toLowerCase()
        .replace(/[^a-z0-9_]/g, "_");
    return ["xcrun", "swiftc", "-target", options.triple, "-package-name", identity, ...options.args];
}

/** The module name SwiftPM gives a target (`C-Bridge` imports as `C_Bridge`): a C99 identifier. */
function moduleName(target: string): string {
    return target.replace(/[^\p{L}\p{N}_]/gu, "_").replace(/^\p{N}/u, "_");
}

/** The traits a plain build turns on: `default` and everything it enables. */
function defaultTraits(parsed: DumpedPackage): Set<string> {
    const enables = new Map((parsed.traits ?? []).map((trait) => [trait.name, trait.enabledTraits ?? []]));
    const on = new Set(enables.has("default") ? ["default"] : []);

    // A Set visits what is added during the walk, so this closes over the chain.
    for (const trait of on) {
        for (const next of enables.get(trait) ?? []) {
            on.add(next);
        }
    }

    return on;
}

/** Whether a `.when(…)` holds for what this script compiles: a macOS debug build with the default traits. */
function applies(condition: DumpedCondition | null | undefined, traits: Set<string>): boolean {
    if (!condition) {
        return true;
    }

    const { platformNames, config, traits: wanted } = condition;
    return (
        (!platformNames?.length || platformNames.includes("macos")) &&
        (!config || config === "debug") &&
        (!wanted?.length || wanted.some((trait) => traits.has(trait)))
    );
}

function readDump(dump: string): DumpedPackage {
    return SafeJSON.parse(dump, { strict: true }) as DumpedPackage;
}

/** The targets of a `swift package dump-package` answer, each after the local targets it depends on. */
export function parseSwiftTargets(dump: string): Target[] {
    const found: Target[] = [];
    const parsed = readDump(dump);
    const traits = defaultTraits(parsed);

    for (const raw of parsed.targets) {
        const kind = KINDS[raw.type];

        if (!kind) {
            console.log(`- not checked: ${raw.name} (${raw.type} target)`);
            continue;
        }

        const used = (raw.dependencies ?? []).filter((dependency) =>
            applies((dependency.target ?? dependency.byName)?.[1] ?? dependency.product?.[3], traits)
        );
        const dependencies = used.map((dependency): TargetDependency => {
            if (dependency.target) {
                return { name: dependency.target[0], local: true };
            }
            if (dependency.byName) {
                return { name: dependency.byName[0], local: false };
            }
            if (dependency.product) {
                return { name: dependency.product[0], package: dependency.product[1], local: false };
            }
            throw new Error("unsupported Swift target dependency: " + SafeJSON.stringify(dependency));
        });

        found.push({
            kind,
            name: raw.name,
            path: raw.path ?? join(kind === "testTarget" ? "Tests" : "Sources", raw.name),
            sources: raw.sources,
            exclude: raw.exclude ?? [],
            defines: (raw.settings ?? []).flatMap((setting) =>
                setting.tool === "swift" && setting.kind.define && applies(setting.condition, traits)
                    ? [setting.kind.define._0]
                    : []
            ),
            resources: (raw.resources ?? []).length > 0,
            dependencies,
        });
    }

    const byName = new Map(found.map((target) => [target.name, target]));
    const visiting = new Set<string>();
    const visited = new Set<string>();
    const ordered: Target[] = [];
    const visit = (name: string) => {
        const target = byName.get(name);
        if (!target) {
            throw new Error("unknown local dependency: " + name);
        }
        if (visiting.has(name)) {
            throw new Error("Swift target dependency cycle: " + name);
        }
        if (visited.has(name)) {
            return;
        }
        visiting.add(name);
        for (const dependency of target.dependencies) {
            if (dependency.package) {
                continue;
            }
            if (byName.has(dependency.name)) {
                visit(dependency.name);
            } else if (dependency.local) {
                throw new Error("unknown local dependency: " + dependency.name);
            }
        }
        visiting.delete(name);
        visited.add(name);
        ordered.push(target);
    };
    found.forEach((target) => {
        visit(target.name);
    });
    return ordered;
}

function realDir(dir: string): string {
    return existsSync(dir) ? realpathSync(dir) : resolve(dir);
}

/** The `--dump <package dir>=<json file>` pairs: saved answers that spare SwiftPM from evaluating a manifest. */
function savedDumps(): Map<string, string> {
    const saved = new Map<string, string>();

    process.argv.forEach((word, index) => {
        if (word !== "--dump") {
            return;
        }

        const pair = process.argv[index + 1] ?? "";
        const split = pair.indexOf("=");

        if (split <= 0 || split === pair.length - 1) {
            throw new Error(`--dump takes <package dir>=<json file>, got "${pair}"`);
        }

        saved.set(realDir(pair.slice(0, split)), resolve(pair.slice(split + 1)));
    });

    return saved;
}

function howToSave(pkg: string): string {
    return `save it with \`swift package dump-package --package-path ${pkg} > <file>\` and pass \`--dump ${pkg}=<file>\``;
}

function dumpPackage(pkg: string, saved: Map<string, string>): string {
    const file = saved.get(realDir(pkg));
    const manifest = join(pkg, "Package.swift");

    if (file) {
        if (existsSync(manifest) && statSync(manifest).mtimeMs > statSync(file).mtimeMs) {
            throw new Error(`${file} is older than ${manifest}; ${howToSave(pkg)}`);
        }

        return readFileSync(file, "utf8");
    }

    // With any saved dump the caller asked for no new program, so a missing one is an error, not a silent evaluation.
    if (saved.size > 0) {
        throw new Error(
            `SwiftPM must evaluate ${manifest} (it compiles and runs a new program) and no saved dump was given for it; ${howToSave(pkg)}`
        );
    }

    console.log(`- SwiftPM evaluates ${manifest}; a cache miss runs a new program. To avoid that, ${howToSave(pkg)}`);
    const p = Bun.spawnSync(["swift", "package", "dump-package", "--package-path", pkg], {
        stdout: "pipe",
        stderr: "pipe",
    });

    if (p.exitCode !== 0) {
        throw new Error(`swift package dump-package failed for ${pkg}: ${p.stderr.toString().slice(0, 2000)}`);
    }

    return p.stdout.toString();
}

/**
 * The targets to compile for `pkg`: the targets behind the `products` another package asks for (all of them without
 * `products`), with the local path packages those need in front.
 */
function packageTargets({
    pkg,
    dump,
    saved,
    products,
}: {
    pkg: string;
    dump: string;
    saved: Map<string, string>;
    products?: Set<string>;
}): PackageTarget[] {
    const parsed = readDump(dump);
    let targets = parseSwiftTargets(dump);

    if (products) {
        const wanted = new Set(
            (parsed.products ?? []).filter((product) => products.has(product.name)).flatMap((p) => p.targets)
        );

        // Dependencies come first in `targets`, so one backwards walk closes over them.
        for (const target of [...targets].reverse()) {
            if (wanted.has(target.name)) {
                for (const dependency of target.dependencies) {
                    // A product of another package may share its name with a target here that nothing asks for.
                    if (!dependency.package) {
                        wanted.add(dependency.name);
                    }
                }
            }
        }

        targets = targets.filter((target) => wanted.has(target.name));
    }

    const dependencies = (parsed.dependencies ?? []).flatMap((dependency) => dependency.fileSystem ?? []);
    const used = targets.flatMap((target) => target.dependencies);
    const ownNames = new Set(parsed.targets.map((target) => target.name));
    // `"Core"` alone may name a product of another package: SwiftPM dumps it as `byName`, without the package.
    const byProduct = used.filter((dep) => !dep.local && !dep.package && !ownNames.has(dep.name));
    const upstream = dependencies.flatMap((dependency) => {
        const named = used.filter((dep) => dep.package?.toLowerCase() === dependency.identity.toLowerCase());

        if (named.length === 0 && byProduct.length === 0) {
            return [];
        }

        const answer = dumpPackage(dependency.path, saved);
        const offered = new Set((readDump(answer).products ?? []).map((product) => product.name));
        const asked = [...named, ...byProduct.filter((dep) => offered.has(dep.name))].map((dep) => dep.name);

        return asked.length === 0
            ? []
            : packageTargets({ pkg: dependency.path, dump: answer, saved, products: new Set(asked) });
    });

    return [...upstream, ...targets.map((target) => ({ ...target, pkg }))];
}

export function typecheckPackage(): number {
    const pkg = resolve(flag("--package") ?? ".");
    const saved = savedDumps();
    const dump = dumpPackage(pkg, saved);
    const orderedTargets = packageTargets({ pkg, dump, saved });

    if (orderedTargets.length === 0) {
        console.error("swift-typecheck: no supported targets found in Package.swift; no sources were checked");
        return 1;
    }

    const version = readDump(dump).platforms?.find((platform) => platform.platformName === "macos")?.version;
    const triple = `arm64-apple-macos${version?.replace(/\.0$/, "") ?? "14"}`;
    const out = resolve(
        flag("--out") ?? join(loadRun().dir, "swift-typecheck", relative("/", pkg).replaceAll("/", "_"))
    );
    // git names its root by the real path, so a package under a symlink (/tmp) has to be resolved the same way.
    const build = join(loadRun().main, relative(gitRoot(pkg), realpathSync(pkg)), ".build");
    const deps =
        flag("--deps") ?? MODULE_DIRS.map((dir) => join(build, dir)).find((dir) => existsSync(dir)) ?? undefined;

    function gitRoot(dir: string): string {
        const p = Bun.spawnSync(["git", "-C", dir, "rev-parse", "--show-toplevel"], { stdout: "pipe", stderr: "pipe" });
        return p.stdout.toString().trim() || dir;
    }

    function swiftFiles(target: PackageTarget): string[] {
        const root = join(target.pkg, target.path);
        // The manifest's own spelling arrives here: `./Fixture.swift`, `Generated/`, or `.` for the whole target.
        const under = (file: string, entry: string) => {
            const clean = join(entry, ".").replace(/\/$/, "");
            return clean === "." || file === clean || file.startsWith(`${clean}/`);
        };

        // The host links shared files into its folder (Router.swift), as SwiftPM reads them.
        return [...new Bun.Glob("**/*.swift").scanSync({ cwd: root, followSymlinks: true, onlyFiles: false })]
            .filter((file) => !target.exclude.some((entry) => under(file, entry)))
            .filter((file) => !target.sources || target.sources.some((entry) => under(file, entry)))
            .map((file) => join(root, file))
            .sort();
    }

    function swiftc(packageDir: string, args: string[]): { code: number; errors: string[] } {
        const p = Bun.spawnSync(swiftCompilerCommand({ pkg: packageDir, triple, args }), {
            cwd: packageDir,
            stdout: "pipe",
            stderr: "pipe",
        });
        const text = `${p.stdout.toString()}${p.stderr.toString()}`;
        return { code: p.exitCode ?? 1, errors: [...new Set(text.split("\n").filter((l) => /^\S.*error:/.test(l)))] };
    }

    mkdirSync(out, { recursive: true });
    // SwiftPM generates `Bundle.module` for a target with resources; a plain swiftc run needs a stand-in.
    const shim = join(out, "ResourceBundleShim.swift");
    writeFileSync(shim, "import Foundation\nextension Bundle { static var module: Bundle { .main } }\n");
    // `--sdk macosx`: with SDKROOT pointing at the Command Line Tools, the bare command names no platform.
    const platform = Bun.spawnSync(["xcrun", "--sdk", "macosx", "--show-sdk-platform-path"], { stdout: "pipe" })
        .stdout.toString()
        .trim();

    if (!deps || !existsSync(deps)) {
        console.log(`- no prebuilt modules under ${build}; external products will not resolve (pass --deps)`);
    }

    const includes = ["-I", out, ...(deps && existsSync(deps) ? ["-I", deps] : [])];
    let failed = 0;

    for (const target of orderedTargets) {
        const files = swiftFiles(target);

        // A C or Objective-C target has nothing for swiftc to compile; its importers need a module map.
        if (files.length === 0) {
            const headers = join(target.pkg, target.path, "include");

            if (existsSync(headers)) {
                const moduleDir = join(out, moduleName(target.name));
                mkdirSync(moduleDir, { recursive: true });
                writeFileSync(
                    join(moduleDir, "module.modulemap"),
                    `module ${moduleName(target.name)} {\n    umbrella "${headers}"\n    export *\n}\n`
                );
                includes.push("-I", moduleDir);
            }

            console.log(`- not checked: ${target.name} (no Swift files)`);
            continue;
        }

        const started = performance.now();
        const flags = target.defines.flatMap((define) => ["-D", define]);
        const result =
            target.kind !== "testTarget"
                ? swiftc(target.pkg, [
                      "-emit-module",
                      ...(target.kind === "target" || !files.some((file) => basename(file) === "main.swift")
                          ? ["-parse-as-library"]
                          : []),
                      "-enable-testing",
                      "-module-name",
                      moduleName(target.name),
                      "-emit-module-path",
                      join(out, `${moduleName(target.name)}.swiftmodule`),
                      ...flags,
                      ...includes,
                      ...files,
                      ...(target.resources ? [shim] : []),
                  ])
                : swiftc(target.pkg, [
                      "-typecheck",
                      "-module-name",
                      moduleName(target.name),
                      ...flags,
                      ...includes,
                      "-I",
                      join(platform, "Developer/usr/lib"),
                      "-F",
                      join(platform, "Developer/Library/Frameworks"),
                      ...files,
                  ]);
        const seconds = ((performance.now() - started) / 1000).toFixed(0);

        if (result.code === 0) {
            console.log(`✔ ${target.kind} ${target.name}: ${files.length} files, ${seconds} s`);
            continue;
        }

        failed++;
        console.log(`✖ ${target.kind} ${target.name}: ${result.errors.length} error(s), ${seconds} s`);

        for (const error of result.errors.slice(0, 10)) {
            console.log(`    ${error.slice(0, 220)}`);
        }
    }

    return failed > 0 ? 1 : 0;
}

if (import.meta.main) {
    process.exitCode = typecheckPackage();
}
