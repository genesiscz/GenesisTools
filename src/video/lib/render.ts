import { clock, factsLine, planLine } from "@genesiscz/utils/video/look";
import { facts, type SheetsResult, sheets } from "./api";

function renderSheets(result: SheetsResult): string {
    const leftOut = result.leftOut > 0 ? `, ${result.leftOut} left out as too similar` : "";
    return [
        `${planLine({ sheets: result.sheets.length, everySec: result.everySec })}, ${result.frames} frames${leftOut}. Open them:`,
        ...result.sheets.map((sheet) => `${sheet.path}  ${clock(sheet.fromSec)} to ${clock(sheet.toSec)}`),
        `Every frame at full size: ${result.framesDir}`,
        `The time of each frame: ${result.manifest}`,
    ].join("\n");
}

/** The result of a method as the text that a person and an MCP client read. */
export function videoAnswer(method: string, result: unknown): string {
    if (method === sheets.name) {
        return renderSheets(sheets.result.parse(result));
    }

    const video = facts.result.parse(result);
    return `${video.path}\n${factsLine(video)}\nThe whole of it: ${planLine(video.plan)} (fps ${video.plan.fps}, framesPerImage ${video.plan.framesPerImage})`;
}
