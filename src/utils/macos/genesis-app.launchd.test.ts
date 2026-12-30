import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "@genesiscz/utils/env";
import { genesisToolsDirIn } from "@genesiscz/utils/storage/root";
import { skip } from "@genesiscz/utils/test/skip";
import {
    GENESIS_APP_BUNDLE_ID,
    genesisAppBundlePath,
    genesisAppInstallMarkerPath,
    genesisAppLauncher,
    launchdPlistNeedsGenesisApp,
    launchdProgramArgumentsXml,
    wrapWithGenesisApp,
} from "./genesis-app";

/** A fake app home (GENESIS_TOOLS_APP_HOME) with a built launcher, so wrapWithGenesisApp() has something to prepend. */
function homeWithLauncher(): { home: string; launcher: string } {
    const home = mkdtempSync(join(tmpdir(), "gt-launchd-home-"));
    const dir = join(home, "Applications", "GenesisTools.app", "Contents", "MacOS");
    mkdirSync(dir, { recursive: true });
    const launcher = join(dir, "GenesisTools");
    writeFileSync(launcher, "");
    return { home, launcher };
}

const clean = { GENESIS_TOOLS_APP_BUNDLE_ID: undefined, GENESIS_TOOLS_NO_APP: undefined };

describe("the installed app's place", () => {
    // R2-MP11: the bundle path followed GENESIS_TOOLS_HOME, so a window launched on a sandbox home found no app there,
    // built a second GenesisTools.app inside the sandbox, Launch Services registered it, and it ran a link relay.
    it("is the real home's, also when GENESIS_TOOLS_HOME is a sandbox", async () => {
        const sandbox = mkdtempSync(join(tmpdir(), "gt-app-place-"));
        const real = { GENESIS_TOOLS_APP_HOME: undefined, GENESIS_TOOLS_TEST_ALLOW_REAL_HOME: "1" };
        await env.testing.withOverrides({ ...real, GENESIS_TOOLS_HOME: sandbox }, () => {
            expect(genesisAppBundlePath()).toBe(join(homedir(), "Applications", "GenesisTools.app"));
            expect(genesisAppInstallMarkerPath()).toBe(genesisToolsDirIn(homedir(), "app", "install.lock"));
        });
    });
});

// macOS only, and all of it: installedGenesisAppLauncher() returns null on any other platform
// (genesis-app.ts:56), so every case below — including the ones that expect NO launcher — would
// pass for the platform check rather than for the behaviour they name. A vacuous pass is worse
// than a skip, because it reads as coverage the suite does not have.
describe.skipIf(skip.unlessMac)("launchdProgramArgumentsXml", () => {
    it("prepends the launcher when it exists and escapes XML", async () => {
        const { home, launcher } = homeWithLauncher();
        await env.testing.withOverrides({ ...clean, GENESIS_TOOLS_APP_HOME: home }, () => {
            const xml = launchdProgramArgumentsXml(["/usr/bin/bun", "run", "/x/a&b.ts"]);
            expect(xml.split("\n")).toEqual([
                "  <array>",
                `    <string>${launcher}</string>`,
                "    <string>/usr/bin/bun</string>",
                "    <string>run</string>",
                "    <string>/x/a&amp;b.ts</string>",
                "  </array>",
            ]);
        });
    });

    it("emits the bare command when no launcher is installed", async () => {
        await env.testing.withOverrides({ ...clean, GENESIS_TOOLS_APP_HOME: "/nonexistent" }, () => {
            expect(launchdProgramArgumentsXml(["/usr/bin/bun", "run", "x.ts"])).not.toContain(
                "GenesisTools.app/Contents/MacOS"
            );
        });
    });
});

describe.skipIf(skip.unlessMac)("launchdPlistNeedsGenesisApp", () => {
    it("is true only for an existing plist that lacks the launcher while the launcher exists", async () => {
        const { home, launcher } = homeWithLauncher();
        const bare = join(home, "bare.plist");
        const wrapped = join(home, "wrapped.plist");
        writeFileSync(bare, "<string>/usr/bin/bun</string>");
        writeFileSync(wrapped, `<string>${launcher}</string><string>/usr/bin/bun</string>`);

        await env.testing.withOverrides({ ...clean, GENESIS_TOOLS_APP_HOME: home }, () => {
            expect(launchdPlistNeedsGenesisApp(bare)).toBe(true);
            expect(launchdPlistNeedsGenesisApp(wrapped)).toBe(false);
            expect(launchdPlistNeedsGenesisApp(join(home, "missing.plist"))).toBe(false);
        });
    });

    it("never asks for a migration when the launcher is absent or switched off", async () => {
        const { home } = homeWithLauncher();
        const bare = join(home, "bare.plist");
        writeFileSync(bare, "<string>/usr/bin/bun</string>");

        await env.testing.withOverrides({ ...clean, GENESIS_TOOLS_APP_HOME: "/nonexistent" }, () => {
            expect(launchdPlistNeedsGenesisApp(bare)).toBe(false);
        });
        await env.testing.withOverrides({ ...clean, GENESIS_TOOLS_APP_HOME: home, GENESIS_TOOLS_NO_APP: "1" }, () => {
            expect(launchdPlistNeedsGenesisApp(bare)).toBe(false);
        });
    });
});

describe.skipIf(skip.unlessMac)("writing a plist while running under the app", () => {
    // Regression: `tools` runs every command through the launcher, so the writer always saw
    // isRunningUnderGenesisApp() === true. Asking the spawn-time question there produced plists
    // with the bare command and made the migration detector answer "nothing to migrate", which
    // disabled the whole feature in real use while the tests (which never set the marker) passed.
    const underApp = { GENESIS_TOOLS_APP_BUNDLE_ID: GENESIS_APP_BUNDLE_ID, GENESIS_TOOLS_NO_APP: undefined };

    it("still puts the launcher into ProgramArguments", async () => {
        const { home, launcher } = homeWithLauncher();
        await env.testing.withOverrides({ ...underApp, GENESIS_TOOLS_APP_HOME: home }, () => {
            expect(wrapWithGenesisApp(["/usr/bin/bun", "run", "x.ts"])[0]).toBe(launcher);
            expect(launchdProgramArgumentsXml(["/usr/bin/bun"])).toContain(launcher);
        });
    });

    it("still reports a bare plist as needing migration", async () => {
        const { home } = homeWithLauncher();
        const bare = join(home, "bare.plist");
        writeFileSync(bare, "<string>/usr/bin/bun</string>");
        await env.testing.withOverrides({ ...underApp, GENESIS_TOOLS_APP_HOME: home }, () => {
            expect(launchdPlistNeedsGenesisApp(bare)).toBe(true);
        });
    });

    it("does not double-wrap a process this command spawns itself", async () => {
        const { home, launcher } = homeWithLauncher();
        const inode = String(statSync(launcher).ino);
        await env.testing.withOverrides(
            { ...underApp, GENESIS_TOOLS_APP_HOME: home, GENESIS_TOOLS_APP_INODE: inode },
            () => {
                // The dispatcher question stays "no": the tree is already covered.
                expect(genesisAppLauncher()).toBeNull();
            }
        );
    });

    it("re-enters the launcher when a rebuild replaced the binary this tree runs under", async () => {
        const { home, launcher } = homeWithLauncher();
        const stale = String(statSync(launcher).ino + 1);
        await env.testing.withOverrides(
            { ...underApp, GENESIS_TOOLS_APP_HOME: home, GENESIS_TOOLS_APP_INODE: stale },
            () => {
                expect(genesisAppLauncher()).toBe(launcher);
            }
        );
    });

    it("re-enters the launcher from a tree whose launcher predates the inode record", async () => {
        const { home, launcher } = homeWithLauncher();
        await env.testing.withOverrides(
            { ...underApp, GENESIS_TOOLS_APP_HOME: home, GENESIS_TOOLS_APP_INODE: undefined },
            () => {
                expect(genesisAppLauncher()).toBe(launcher);
            }
        );
    });
});
