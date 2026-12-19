import { type TargetOptions, withProject } from "@app/gitlab/commands/shared";
import { resolveProjectApi } from "@app/gitlab/lib/client";
import { fixLinkFor, loadFixLinkContext } from "@app/gitlab/lib/fix-links";
import { out } from "@genesiscz/utils/logger";
import type { Command } from "commander";

interface FixLinkOptions extends TargetOptions {
    commit?: string;
    test?: boolean;
}

export function registerFixLink(pr: Command): void {
    withProject(
        pr
            .command("fix-link")
            .description("Print the link that cites a fix: the MR diff of one file at the commit that changed it")
            .argument("<iid>", "MR iid (the number after `pr`)")
            .argument("<path>", "The file's path from the repository root")
            .option(
                "--commit <sha>",
                "That commit (a sha or a unique prefix) instead of the newest one that changes the file"
            )
            .option("--test", "Label the link test instead of fixed")
    ).action(runFixLink);
}

async function runFixLink(iid: string, path: string, opts: FixLinkOptions): Promise<void> {
    if (!/^\d+$/.test(iid)) {
        throw new Error(`The MR iid must be a positive integer; got "${iid}".`);
    }

    const api = await resolveProjectApi({ host: opts.host, project: opts.project });
    const ctx = await loadFixLinkContext(api, Number(iid));
    const result = await fixLinkFor(ctx, { path, sha: opts.commit ?? null, label: opts.test ? "test" : "fixed" });

    if ("error" in result) {
        throw new Error(result.error);
    }

    out.println(result.link);
}
