/** Which code this Mac's dashboard runs from, by git's tree hashes: two reads differ when a commit changed that code. */
import { createGit } from "@genesiscz/utils/git/core";
import { logger } from "@genesiscz/utils/logger";
import { PROJECT_ROOT } from "@genesiscz/utils/paths";

const log = logger.child({ component: "work:dashboard" });

/** What the page is built from. */
const PAGE_PATHS = ["src/work", "src/utils", "bun.lock"];
const HASH_CHARS = 10;
/** A read of git's index and trees; a git that hangs costs one look for newer code. */
const GIT_TIMEOUT_MS = 20_000;

export interface Sources {
    /** Changes with the code of the page. */
    page: string;
    /** Changes with the folders of `src/` the running server loaded. */
    server: string;
}

/** The commit of the checkout now; null outside a git checkout. */
export async function readHead(cwd = PROJECT_ROOT): Promise<string | null> {
    const { executor } = createGit({ cwd });
    const read = await executor.exec(["rev-parse", "HEAD"], { timeout: GIT_TIMEOUT_MS });

    if (!read.success) {
        log.debug({ cwd, stderr: read.stderr }, "work dashboard: git names no commit of the code");
        return null;
    }

    return read.stdout.trim();
}

/** The code of one commit; null outside a git checkout, where nothing tells that the code moved. */
export async function readSources(
    folders: readonly string[],
    { cwd = PROJECT_ROOT, rev = "HEAD" }: { cwd?: string; rev?: string } = {}
): Promise<Sources | null> {
    const { executor } = createGit({ cwd });
    const refs = [...PAGE_PATHS, ...folders.map((folder) => `src/${folder}`)].map((path) => `${rev}:${path}`);
    const read = await executor.exec(["rev-parse", ...refs], { timeout: GIT_TIMEOUT_MS });

    if (!read.success) {
        log.debug({ cwd, stderr: read.stderr }, "work dashboard: git names no tree of the code");
        return null;
    }

    const hashes = read.stdout.trim().split("\n");
    const short = (from: number, to?: number) =>
        hashes
            .slice(from, to)
            .map((hash) => hash.slice(0, HASH_CHARS))
            .join("-");
    return { page: short(0, PAGE_PATHS.length), server: short(PAGE_PATHS.length) };
}

/** True while the page's code holds edits that no commit has: a start then builds what is on disk. */
export async function hasUncommittedPage(cwd = PROJECT_ROOT): Promise<boolean> {
    const { executor } = createGit({ cwd });
    const read = await executor.exec(["status", "--porcelain", "--", ...PAGE_PATHS], { timeout: GIT_TIMEOUT_MS });
    return read.success && read.stdout.trim().length > 0;
}
