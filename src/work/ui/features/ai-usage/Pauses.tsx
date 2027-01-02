/** What stands still now, above everything else, and the integrations that a run reads at this moment. */
import { InlineError } from "@app/work/ui/components/Failure";
import { CopyButton } from "@app/work/ui/features/detail/Outside";
import { formatDate } from "@app/work/ui/lib/dates";
import { workKeys } from "@app/work/ui/lib/hooks";
import type { AiHeld, AiPause } from "@genesiscz/utils/work/ai-usage/shapes";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Button } from "@ui/vitrinka/atoms/button";
import { CircleAlert, CirclePause, LoaderCircle } from "lucide-react";
import { IntakeProblem, type IntakeReportRow, readIntegration } from "./intake-read";

function moment(iso: string): string {
    return formatDate(iso, "dayTime");
}

function heldWords(held: AiHeld): string {
    return `${held.label} is being read now. If that read was killed, its lock ends at ${moment(held.until)}.`;
}

function reportWords(report: IntakeReportRow): string {
    const filed = report.made === 1 ? "1 new item" : `${report.made} new items`;
    return `Read ${report.read} and filed ${filed}. ${report.known} were known already.`;
}

export function Pauses({ pauses, held }: { pauses: readonly AiPause[]; held: readonly AiHeld[] }) {
    if (pauses.length === 0 && held.length === 0) {
        return null;
    }

    return (
        <section className="flex flex-col gap-2" aria-label="Integrations that stand still or read now">
            {pauses.map((pause) => (
                <PauseNotice
                    key={pause.integration}
                    pause={pause}
                    held={held.find((entry) => entry.integration === pause.integration)}
                />
            ))}
            {held
                .filter((entry) => !pauses.some((pause) => pause.integration === entry.integration))
                .map((entry) => (
                    <HeldLine key={entry.integration} held={entry} />
                ))}
        </section>
    );
}

function HeldLine({ held }: { held: AiHeld }) {
    return (
        <p
            className="m-0 flex items-baseline gap-1.5 text-xs text-muted-foreground"
            role="status"
            data-ai-held={held.integration}
        >
            <LoaderCircle aria-hidden="true" className="size-3.5 flex-none self-center" />
            {heldWords(held)}
        </p>
    );
}

function PauseNotice({ pause, held }: { pause: AiPause; held: AiHeld | undefined }) {
    const client = useQueryClient();
    const read = useMutation({
        mutationFn: () => readIntegration(client, pause.integration),
        onSettled: () => client.invalidateQueries({ queryKey: workKeys.of("aiUsage") }),
    });
    const Glyph = pause.outcome === "failed" ? CircleAlert : CirclePause;
    const tone = pause.outcome === "failed" ? "work-tone-danger" : "work-tone-warn";
    const report = read.data;

    return (
        <div
            role="status"
            className="flex flex-col gap-1.5 rounded-md border border-[var(--work-hairline)] bg-[var(--work-wash)] px-3 py-2 text-[0.8125rem]"
            data-ai-pause={pause.integration}
        >
            <p className={`m-0 flex items-baseline gap-1.5 font-medium ${tone}`}>
                <Glyph aria-hidden="true" className="size-4 flex-none self-center" />
                <span>
                    {pause.outcome === "failed" ? `The last read of ${pause.label} broke` : `${pause.label} is waiting`}
                    , since {moment(pause.since)} ({formatDate(pause.since, "relative")})
                </span>
            </p>
            <p className="m-0 [overflow-wrap:anywhere]">{pause.why}</p>
            {/* Often the read that stopped it is also the last one, and the line above says that time already. */}
            {(pause.lastRead === null || moment(pause.lastRead) !== moment(pause.since)) && (
                <p className="m-0 text-xs text-muted-foreground">
                    {pause.lastRead === null
                        ? "It never read anything."
                        : `It last read on ${moment(pause.lastRead)} (${formatDate(pause.lastRead, "relative")}).`}
                </p>
            )}
            {held !== undefined && <HeldLine held={held} />}
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                {pause.fix.reads ? (
                    <Button
                        size="sm"
                        aria-busy={read.isPending}
                        reason={held === undefined ? undefined : heldWords(held)}
                        onClick={() => {
                            if (!read.isPending) {
                                read.mutate();
                            }
                        }}
                    >
                        {read.isPending && <LoaderCircle aria-hidden="true" className="size-3.5 animate-spin" />}
                        {read.isPending ? "Reading…" : "Read now"}
                    </Button>
                ) : (
                    <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        <span>{pause.fix.sentence}</span>
                        <code className="rounded bg-[var(--work-wash-strong)] px-1.5 py-0.5 text-xs [overflow-wrap:anywhere]">
                            {pause.fix.command}
                        </code>
                        <CopyButton text={pause.fix.command} label="Copy the command" />
                    </span>
                )}
                <Link to="/settings" search={{ q: pause.label }} className="work-link px-0 text-xs underline">
                    Settings of {pause.label}
                </Link>
            </div>
            {report !== undefined &&
                (report.problem === null ? (
                    <p className="m-0 text-xs" data-ai-read="">
                        {reportWords(report)}
                    </p>
                ) : (
                    <IntakeProblem report={report} />
                ))}
            <InlineError error={read.error} typed={false} verb="read" />
        </div>
    );
}
