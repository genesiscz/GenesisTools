#!/usr/bin/env bun
/**
 * Typecheck a SwiftPM package with `swiftc` alone: every library and executable target emits its module, and test
 * targets are typechecked against those fresh modules. No binary is produced or launched, so it works while syspolicyd is stuck (a
 * fresh build output or test bundle hangs at its first launch then) and while another session holds the one Swift
 * build slot. It proves the code compiles, not that tests pass: run the tests when a build is allowed.
 *
 *   bun swift-typecheck.ts --package <dir> [--deps <dir with prebuilt .swiftmodule files>] [--out <dir>]
 *
 * The targets come from `swift package dump-package`, so targets that the manifest computes are seen too. Local path
 * dependencies are typechecked first from this checkout, so a change in one is checked against the package that uses it.
 * External package products are not built here: `--deps` points at a build that has them (default: the package's build
 * in the main checkout, `<main>/<same relative path>/.build`). Measured 2026-10-14: GenesisKit 113 s plus its tests
 * 23 s; ax-tool and SnapshotSupport in under a minute.
 */
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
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

interface DumpedDependency {
    target?: [string, unknown];
    byName?: [string, unknown];
    product?: [string, string, unknown, unknown];
}

interface DumpedPackage {
    platforms?: { platformName: string; version: string }[];
    products?: { name: string; targets: string[] }[];
    dependencies?: { fileSystem?: { identity: string; path: string }[] }[];
    targets: {
        name: string;
        type: string;
        path?: string;
        sources?: string[];
        exclude?: string[];
        resources?: unknown[];
        dependencies?: DumpedDependency[];
        settings?: { tool: string; kind: { define?: { _0: string } } }[];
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

function readDump(dump: string): DumpedPackage {
    return SafeJSON.parse(dump, { strict: true }) as DumpedPackage;
}

/** The targets of a `swift package dump-package` answer, each after the local targets it depends on. */
export function parseSwiftTargets(dump: string): Target[] {
    const found: Target[] = [];

    for (const raw of readDump(dump).targets) {
        const kind = KINDS[raw.type];

        if (!kind) {
            console.log(`- not checked: ${raw.name} (${raw.type} target)`);
            continue;
        }

        const dependencies = (raw.dependencies ?? []).map((dependency): TargetDependency => {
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
                setting.tool === "swift" && setting.kind.define ? [setting.kind.define._0] : []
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

function dumpPackage(pkg: string): string {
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
function packageTargets(pkg: string, dump: string, products?: Set<string>): PackageTarget[] {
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
                    wanted.add(dependency.name);
                }
            }
        }

        targets = targets.filter((target) => wanted.has(target.name));
    }

    const dependencies = (parsed.dependencies ?? []).flatMap((dependency) => dependency.fileSystem ?? []);
    const upstream = dependencies.flatMap((dependency) => {
        const asked = targets
            .flatMap((target) => target.dependencies)
            .filter((used) => used.package?.toLowerCase() === dependency.identity.toLowerCase())
            .map((used) => used.name);

        return asked.length === 0 ? [] : packageTargets(dependency.path, dumpPackage(dependency.path), new Set(asked));
    });

    return [...upstream, ...targets.map((target) => ({ ...target, pkg }))];
}

export function typecheckPackage(): number {
    const pkg = resolve(flag("--package") ?? ".");
    const dump = dumpPackage(pkg);
    const orderedTargets = packageTargets(pkg, dump);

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
        const under = (file: string, entry: string) => file === entry || file.startsWith(`${entry}/`);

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
                const moduleDir = join(out, target.name);
                mkdirSync(moduleDir, { recursive: true });
                writeFileSync(
                    join(moduleDir, "module.modulemap"),
                    `module ${target.name} {\n    umbrella "${headers}"\n    export *\n}\n`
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
                      target.name.replaceAll("-", "_"),
                      "-emit-module-path",
                      join(out, `${target.name}.swiftmodule`),
                      ...flags,
                      ...includes,
                      ...files,
                      ...(target.resources ? [shim] : []),
                  ])
                : swiftc(target.pkg, [
                      "-typecheck",
                      "-module-name",
                      target.name.replaceAll("-", "_"),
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
