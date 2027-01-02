import {
    agentVariables,
    type KindTable,
    NOT_HEAVY,
    RUNS_ANYWAY,
    SERVERS,
    sessionVariables,
    shellPatterns,
    startsOf,
    WATCHERS,
} from "@genesiscz/utils/pool";
import { pathLine } from "@genesiscz/utils/pool/shell-path";
import { shellQuote } from "@genesiscz/utils/shell/quote";

export interface ShimInput {
    /** The program that this shim stands for: `swift`. */
    program: string;
    kinds: KindTable;
    /** The folder of the pool, with `front.js` and the `off` file. */
    home: string;
    /** The bun that runs the front. */
    bun: string;
    /** Where the install found the program, for a caller whose PATH has none. */
    saved: string | null;
}

/** Finds the next program of this name on PATH that is no shim, also not one of a second pool, or ends with 127. */
function findReal(program: string, saved: string | null): string[] {
    return [
        `name=${shellQuote(program)} real=`,
        "set -f",
        "IFS=:",
        "# An empty entry of PATH is the current folder. sh drops an empty last one without a colon behind it.",
        'gt_path="$PATH:"',
        "for folder in $gt_path; do",
        "    folder=${folder:-.}",
        '    case "$folder" in */pool/bin | */pool/bin/ | */pool/bin/. | */pool/bin/./) continue ;; esac',
        '    if [ -x "$folder/$name" ] && [ ! -d "$folder/$name" ] && ! [ "$folder/$name" -ef "$0" ]; then',
        "        real=$folder/$name",
        "        break",
        "    fi",
        "done",
        "unset IFS gt_path",
        "set +f",
        ...(saved
            ? [
                  "# A service whose PATH has none: the one that the install found, while it is still there.",
                  `[ -n "$real" ] || [ ! -x ${shellQuote(saved)} ] || real=${shellQuote(saved)}`,
              ]
            : []),
        '[ -n "$real" ] || { echo "$name: command not found" >&2; exit 127; }',
    ];
}

/** Characters of a command line: `node -e <a whole script>`. At 20,000 the patterns take 14 ms, at 100,000 65 ms. */
const LONGEST_LINE = 20_000;

const variables = (names: readonly string[]): string => names.map((name) => `$${name}`).join("");
const patterns = (starts: readonly string[]): string => starts.flatMap(shellPatterns).join(" | ");

/**
 * The shim of one program. It is a doorman and no wrapper: after the turn it BECOMES the command (`exec`), so the exit
 * code, the signals, the input and the terminal are the command's own. Every way to fail ends at the real program.
 */
export function renderShim({ program, kinds, home, bun, saved }: ShimInput): string {
    const isMine = (start: string): boolean => ["*", program].includes(start.split(" ")[0]);
    const rows = startsOf(program, kinds).map(({ kind, starts }) => `    ${patterns(starts)}) kind=${kind} ;;`);
    const outside = "GT_POOL_JOB=$$.$session; export GT_POOL_JOB";
    const anyway = RUNS_ANYWAY.filter(isMine);

    return [
        "#!/bin/sh",
        "# Written by `tools pool install` from src/utils/pool/kinds.ts. Do not edit.",
        `# Off in one second: touch ${shellQuote(`${home}/off`)}`,
        ...findReal(program, saved),
        `home=${shellQuote(home)}`,
        "# At once: no agent, the pool is off, or a job inside a job or a server that still lives.",
        `session=${variables(sessionVariables())}`,
        `[ -n "${variables(agentVariables())}" ] || exec "$real" "$@"`,
        "# Off for all, but this session may have a trial: one file with its name.",
        `[ ! -e "$home/off" ] || { [ -n "$session" ] && [ -f "$home/trial/$session" ]; } || exec "$real" "$@"`,
        'case "$GT_POOL_JOB" in',
        `    *."$session") ! kill -0 "\${GT_POOL_JOB%%.*}" 2>/dev/null || exec "$real" "$@" ;;`,
        "esac",
        "# No job has a line like that, and to match it would take longer than most programs.",
        `line="$name $*" kind=`,
        `[ \${#line} -lt ${LONGEST_LINE} ] || exec "$real" "$@"`,
        "# These only ask a program about itself.",
        'case "$line" in',
        ...(anyway.length > 0 ? [`    ${patterns(anyway)}) ;;`] : []),
        `    ${patterns(NOT_HEAVY.filter(isMine))}) exec "$real" "$@" ;;`,
        "esac",
        'case "$line" in',
        "    # A watcher or a server never ends: it and what it starts run outside the pool while it lives.",
        `    ${patterns(WATCHERS)}) ${outside} ;;`,
        ...rows,
        `    ${patterns(SERVERS)}) ${outside} ;;`,
        "esac",
        '[ -n "$kind" ] || exec "$real" "$@"',
        'if [ "$GT_POOL" = off ]; then',
        '    { echo "$kind" >>"$home/skipped"; } 2>/dev/null',
        '    exec "$real" "$@"',
        "fi",
        '# The answer is "<utility|normal> <workers|-> <flag|->", or nothing when the pool is broken. The front runs in',
        "# the folder of the pool: a bunfig.toml or a .env of the project must not reach it.",
        "folder=$PWD",
        `grant=$(cd "$home" && exec ${shellQuote(bun)} --no-install front.js "$kind" $$ "$session" "$folder" "$name" "$@" </dev/null)`,
        "# No answer, no turn: what runs below measures itself, because no `pool.run` covers it.",
        `[ -z "$grant" ] || { ${outside}; }`,
        "unset GT_POOL_CORES",
        "class=${grant%% *} grant=${grant#* }",
        "workers=${grant%% *} flag=${grant#* }",
        'case "$workers" in',
        '    "" | *[!0-9]*) ;;',
        "    *)",
        "        GT_POOL_CORES=$workers",
        "        export GT_POOL_CORES",
        '        [ "$flag" = - ] || set -- "$@" "$flag" "$workers"',
        "        ;;",
        "esac",
        'if [ "$class" = utility ] && [ -x /usr/sbin/taskpolicy ]; then',
        '    exec /usr/sbin/taskpolicy -c utility "$real" "$@"',
        "fi",
        'exec "$real" "$@"',
        "",
    ].join("\n");
}

/**
 * What `uninstall` leaves in the place of each shim: a service that saved this path still finds its program. The lines
 * in the shell files go, so no new shell meets them.
 */
export function renderPassThrough(program: string, saved: string | null): string {
    return ["#!/bin/sh", ...findReal(program, saved), 'exec "$real" "$@"', ""].join("\n");
}

export const BLOCK_START = "# >>> tools pool >>>";
export const BLOCK_END = "# <<< tools pool <<<";

/** The block in the shell files: only a shell of an agent gets the folder, and it stands first on PATH. */
export function renderBlock(binDir: string): string {
    const dir = shellQuote(binDir);
    const isAgent = agentVariables()
        .map((name) => `\${${name}-}`)
        .join("");
    return [
        BLOCK_START,
        `if [ -n "${isAgent}" ] && [ -d ${dir} ]; then`,
        `    ${pathLine(binDir)}`,
        "fi",
        BLOCK_END,
    ].join("\n");
}

const BLOCK = new RegExp(`\\n*${BLOCK_START}[\\s\\S]*?${BLOCK_END}\\n?`, "g");

/**
 * The text of a shell file with the block at its end, or without one when `block` is null. Throws when a block has no
 * end line: nobody can say which lines after its start are the owner's.
 */
export function withBlock(text: string, block: string | null): string {
    if (!text.includes(BLOCK_START)) {
        return block === null ? text : `${text}${text === "" || text.endsWith("\n") ? "" : "\n"}\n${block}\n`;
    }

    if ((text.match(BLOCK)?.length ?? 0) !== text.split(BLOCK_START).length - 1) {
        throw new Error(
            `A line "${BLOCK_START}" has no line "${BLOCK_END}" after it. Remove that line and what of the block is left.`
        );
    }

    const without = text.replace(BLOCK, "\n").replace(/^\n$/, "");
    return block === null ? without : withBlock(without, block);
}
