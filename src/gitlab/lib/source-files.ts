import type { DiffFile } from "@app/gitlab/lib/pr-review";

const MODULE = /\.(?:tsx?|jsx?|mts|cts|mjs|cjs)$/;
const TEST = /\.(?:test|spec)\.(?:tsx?|jsx?|mts|cts|mjs|cjs)$/;
const TEST_FOLDER = /(?:^|\/)__(?:tests|mocks)__\//;

/**
 * The changed files whose behaviour a reviewer attacks: TypeScript and JavaScript modules with a
 * content change that are no tests, mocks or declaration files. A rename with no content change is
 * a move, and a deleted file has no new behaviour.
 */
export function changedSourceFiles(files: DiffFile[]): string[] {
    return files
        .filter((file) => file.status !== "deleted" && (file.additions + file.deletions > 0 || file.truncated))
        .map((file) => file.path)
        .filter((path) => MODULE.test(path) && !TEST.test(path) && !TEST_FOLDER.test(path) && !path.endsWith(".d.ts"));
}

/** `src/Form` for `src/Form.tsx` and for `src/Form.test.tsx`: a test sits next to its source under the same stem. */
export function moduleStem(path: string): string {
    return path.replace(TEST, "").replace(MODULE, "");
}
