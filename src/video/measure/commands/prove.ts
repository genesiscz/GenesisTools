import { parseVariadic } from "@genesiscz/utils/cli";
import { withInterrupt } from "@genesiscz/utils/cli/interrupt";
import { out } from "@genesiscz/utils/logger";
import { formatTable } from "@genesiscz/utils/table";
import { PROVED } from "@genesiscz/utils/video/measure/prove/proved";
import { allRows, worseSets } from "@genesiscz/utils/video/measure/prove/table";
import type { Command } from "commander";
import { readoutCommand } from "../name";
import { PROOF_SETS } from "../prove";
import { orLater } from "../prove/later";
import { keep, prove } from "../prove/run";
import { PROOF_HEADERS, proofCells, sayMistake, TRUTH_HEADERS, truthCells } from "../prove/say";
import { TRUTH_SETS } from "../prove/truth";
import { testMeter } from "../prove/truth/run";

interface Options {
    sets?: string;
    fetch?: boolean;
    quick?: boolean;
    now?: boolean;
    keep?: boolean;
    worst: string;
    json?: boolean;
}

async function run({
    sets,
    fetch = false,
    quick = false,
    now = false,
    keep: isKept = false,
    worst,
    json = false,
}: Options) {
    const names = parseVariadic(sets);
    const unknown = names.filter((name) => !PROOF_SETS.some(({ id }) => id === name));

    if (unknown.length > 0) {
        out.log.error(
            `No set is called ${unknown.join(", ")}. There are ${PROOF_SETS.map(({ id }) => id).join(", ")}.`
        );
        process.exitCode = 1;
        return;
    }

    const wanted = PROOF_SETS.filter(({ id }) => names.length === 0 || names.includes(id));
    const proof = await orLater(
        withInterrupt(async (signal) => {
            for (const { collected } of wanted) {
                if (fetch && collected && !collected.isHere()) {
                    out.printlnErr(
                        `Fetching ${collected.megabytes} MB: ${collected.say}, ${collected.licence}, ${collected.page}`
                    );
                    await collected.fetch({ signal, onProgress });
                }
            }

            const here = wanted.filter(({ collected }) => collected?.isHere() ?? true);
            return prove(here, { isQuick: quick, isNow: now, worst: Number(worst), signal, onProgress });
        })
    );

    if (!proof) {
        return;
    }

    const worse = quick ? [] : worseSets(proof.table, PROVED);
    const absent = wanted.filter(({ id }) => !(id in proof.table.sets));

    if (json) {
        out.result({ ...proof, worse, absent: absent.map(({ id }) => id) });
    } else {
        for (const [detector, rows] of Map.groupBy(allRows(proof.table), (row) => row.detector)) {
            out.println(`\n${detector}\n${formatTable(rows.map(proofCells), [...PROOF_HEADERS])}`);
        }

        if (proof.worst.length > 0) {
            out.println(`\nThe worst mistakes\n${proof.worst.map((trial) => `  ${sayMistake(trial)}`).join("\n")}`);
        }
    }

    for (const { id, collected } of absent) {
        out.printlnErr(
            `Not run: ${id}. ${collected?.say} is not on this Mac (${collected?.megabytes} MB, ${collected?.licence}): ${readoutCommand("prove", "--sets", id, "--fetch")}`
        );
    }

    if (quick) {
        out.printlnErr("A quick run shows that the sets work. It has too few people for a number.");
        return;
    }

    out.printlnErr(`Saved: ${proof.path}`);

    if (isKept) {
        out.printlnErr(`Kept: ${await keep(proof.table)}`);
        return;
    }

    for (const line of worse) {
        out.log.error(`Worse than the kept table: ${line}`);
        process.exitCode = 1;
    }
}

const onProgress = (say: string, share: number): void =>
    out.printlnErr(`${`${Math.round(100 * share)}%`.padStart(4)} ${say}`);

interface MeterOptions {
    sets?: string;
    now?: boolean;
    json?: boolean;
}

async function runMeter({ sets, now = false, json = false }: MeterOptions): Promise<void> {
    const names = parseVariadic(sets);

    for (const set of TRUTH_SETS.filter(({ id }) => names.length === 0 || names.includes(id))) {
        const missing = set.missing();

        if (missing) {
            out.log.warn(`Not run: ${set.id}. ${missing}`);
            continue;
        }

        const test = await orLater(withInterrupt((signal) => testMeter(set, { isNow: now, signal, onProgress })));

        if (!test) {
            return;
        }

        if (json) {
            out.result(test);
            continue;
        }

        out.println([`\n${test.what}`, ...test.limits.map((limit) => `- ${limit}`)].join("\n"));

        for (const { name, rows, doubt } of test.groups) {
            out.println(`\n${name}\n${formatTable(rows.map(truthCells), [...TRUTH_HEADERS])}`);

            if (doubt) {
                out.println(doubt);
            }
        }

        out.println("\nChance is 50% in the last two columns. People without any help are right in 54%.");
        out.printlnErr(`Saved: ${test.path}`);
    }
}

export function registerProveCommand(program: Command): void {
    program
        .command("prove-meter")
        .description("test the lie meter on people whose lies are known, and say how often it stood on the right side")
        .option("--sets <names>", `only these sets, with commas: ${TRUTH_SETS.map(({ id }) => id).join(", ")}`)
        .option("--now", "run although somebody uses this Mac, with a low load")
        .option("--json", "print the rows as JSON")
        .action(runMeter);
    program
        .command("prove")
        .description("measure material whose answer is known, and say how often the clues are right")
        .option("--sets <names>", `only these sets, with commas: ${PROOF_SETS.map(({ id }) => id).join(", ")}`)
        .option("--fetch", "get the real material that is not on this Mac yet")
        .option("--quick", "a few people only, to see that the sets work")
        .option(
            "--now",
            "run although somebody uses this Mac, with a low load; without it the run stops (exit code 75)"
        )
        .option("--worst <count>", "how many mistakes to name for each set", "20")
        .option("--keep", "make this the table that the product shows and that later runs are compared with")
        .option("--json", "print the table and the mistakes as JSON")
        .action(run);
}
