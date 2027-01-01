/** One read of one integration, for the settings' preview and for the "Read now" of a pause. */
import { writeWork } from "@app/work/ui/lib/hooks";
import type { IntakeRunResult } from "@genesiscz/utils/work/integrations/shapes";
import type { QueryClient } from "@tanstack/react-query";

export type IntakeReportRow = IntakeRunResult["reports"][number];

export async function readIntegration(
    client: QueryClient,
    integration: string,
    options: { dryRun?: boolean } = {}
): Promise<IntakeReportRow | undefined> {
    const params = { integration, force: true };
    const call = options.dryRun ? { dryRun: true } : {};
    const reply = await writeWork(client, "intakeRun", { params, call });
    return reply.data.reports[0];
}

export function IntakeProblem({ report }: { report: IntakeReportRow }) {
    return (
        <p className="work-tone-warn text-[0.75rem]" data-integration-problem="">
            {report.problem} {report.fix?.sentence} {report.fix !== null && <code>{report.fix.command}</code>}
        </p>
    );
}
