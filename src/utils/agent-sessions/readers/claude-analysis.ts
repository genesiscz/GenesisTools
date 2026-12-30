import { isRecord } from "@genesiscz/utils/ai/usage/transcripts/parse-helpers";
import type { SessionAnalysisReader, SessionCall, SessionCompaction } from "../analysis-types";
import { factsOrFailure, forEachTranscriptLine, isoOf, parseRow, readAppendedCalls } from "./analysis-lines";

import {
    claudeCall,
    decodeClaudeRow,
    isCompactBoundary,
    lastClaudeContext,
    readClaudeLoops,
} from "./claude-analysis-loops";
import { collectContext } from "./claude-context";
import { collectResumes } from "./claude-resumes";

/**
 * Claude's analysis facts. Calls are the assistant rows with usage, one per message id. Claude Code writes one row per
 * content block, and the output count grows as the response streams, so the last row of an id carries the final usage;
 * the call keeps the time of its first row. A compaction is a system row of subtype `compact_boundary`.
 * Claude transcripts carry no quota reading: the limits live in response headers the CLI does not write down.
 */
export const claudeAnalysis: SessionAnalysisReader = {
    lastContext: lastClaudeContext,
    contextItems(path, selection = {}) {
        return readClaudeLoops(path, selection, collectContext);
    },
    resumes(path, selection = {}) {
        return readClaudeLoops(path, selection, collectResumes);
    },
    async callTrace(transcriptPath) {
        const indexOf = new Map<string, number>();
        const items: SessionCall[] = [];

        const failed = await forEachTranscriptLine(transcriptPath, (line) => {
            if (!line.includes('"assistant"')) {
                return;
            }

            const row = decodeClaudeRow(line, transcriptPath);
            const call = row && claudeCall(row);
            if (!call) {
                return;
            }

            const at = indexOf.get(call.id);

            if (at === undefined) {
                indexOf.set(call.id, items.length);
                items.push(call);
                return;
            }

            items[at] = { ...call, t: items[at].t };
        });

        return factsOrFailure(items, failed);
    },

    async appendedCalls(transcriptPath, since) {
        return readAppendedCalls({
            path: transcriptPath,
            since,
            parser: () => ({
                visit(line, emit) {
                    const row = line.includes('"assistant"') ? decodeClaudeRow(line, transcriptPath) : null;
                    const call = row && claudeCall(row);
                    if (call) {
                        emit(call);
                    }
                },
                snapshot: () => undefined,
            }),
        });
    },

    async compactions(transcriptPath) {
        const items: SessionCompaction[] = [];

        const failed = await forEachTranscriptLine(transcriptPath, (line) => {
            if (!line.includes("compact_boundary")) {
                return;
            }

            const row = parseRow(line, transcriptPath);

            if (!row || !isCompactBoundary(row)) {
                return;
            }

            const t = isoOf(row.timestamp);
            const meta = isRecord(row.compactMetadata) ? row.compactMetadata : {};

            if (t) {
                items.push({
                    t,
                    trigger: typeof meta.trigger === "string" ? meta.trigger : null,
                    preTokens: typeof meta.preTokens === "number" ? meta.preTokens : null,
                });
            }
        });

        return factsOrFailure(items, failed);
    },

    async quotaReadings() {
        return {
            supported: false,
            reason: "Claude Code writes no quota reading into its transcript; the usage poller records the windows",
        };
    },
};
