import { isQuietOutput } from "@genesiscz/utils/cli/output-mode";
import { refuseWithoutPerson } from "@genesiscz/utils/cli/person";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { out } from "@genesiscz/utils/logger";
import type { Command } from "commander";
import { GO_ON_IS_HIS, goOnWithWork, stopAllWork, stopOneJob, type WorkItem, workNow } from "../lib/work-desk";

interface Flags {
    json?: boolean;
}

const quiet = ({ json }: Flags) => json === true || isQuietOutput("text");

function lines(title: string, items: readonly WorkItem[]): string[] {
    return items.length === 0
        ? []
        : [
              title,
              ...items.flatMap(({ id, what, by, say, share }) => [
                  `  ${what}${share === undefined ? "" : `, ${Math.round(share * 100)} %`}`,
                  `    ${say} (${id}, asked by ${by})`,
              ]),
          ];
}

async function work(flags: Flags): Promise<void> {
    const now = await workNow();

    if (quiet(flags)) {
        out.result(now);
        return;
    }

    const failed = now.ended.filter(({ state }) => state === "failed");
    out.println(
        [
            now.say,
            ...lines("Runs", now.running),
            ...(now.beside.length > 0 ? ["Beside it", ...now.beside.map((what) => `  ${what}`)] : []),
            ...lines("Waits", now.waiting),
            ...lines("Failed", failed),
        ].join("\n")
    );
}

export function registerWorkCommands(program: Command): void {
    program
        .command("work")
        .description("what the app does now, what waits and why")
        .option("--json", "print as JSON")
        .action(work);

    program
        .command("stop-all")
        .description("stop everything that works or loads for the clips: jobs, pages, commands and agents")
        .option("--json", "print as JSON")
        .action(async (flags: Flags) => {
            const answer = await stopAllWork();
            quiet(flags) ? out.result(answer) : out.println(`${answer.say} Go on with: ${toolCommand("clips go-on")}`);
        });

    program
        .command("stop <job>")
        .description(`stop one job, by its id from "${toolCommand("clips work")}"`)
        .option("--json", "print as JSON")
        .action(async (id: string, flags: Flags) => {
            const item = await stopOneJob(id);
            quiet(flags) ? out.result(item) : out.println(`${item.what}: ${item.say}`);
        });

    program
        .command("go-on")
        .description("let the work go on after stop-all (only a person)")
        .action(async () => {
            if (!refuseWithoutPerson("Go on", GO_ON_IS_HIS)) {
                out.println((await goOnWithWork()).say);
            }
        });
}
