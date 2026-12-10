import { definePatch } from "./define-patch";
import { restartWithoutModePatch } from "./restart-without-mode";

export const claudeCodePatches = [
    definePatch({
        id: "version-label",
        description: "Mark patched builds in --version output",
        find: " (Claude Code)${",
        // Same byte length as the match (`definePatch` refuses another), and it keeps the words "Claude Code", so every
        // check that reads them (`isClaudeVersionOutput`, other tools) still knows the build.
        replace: " Claude Code++${",
    }),
    restartWithoutModePatch,
];
