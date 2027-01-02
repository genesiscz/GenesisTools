/** Where a model can read for the integrations. A new place is one file and one row here. */
import type { JudgeAsk, JudgeCall } from "@genesiscz/utils/work/integrations/judge";
import type { Reader, ReaderOption } from "@genesiscz/utils/work/integrations/shapes";
import { accountReader } from "./account";
import { jevReader } from "./jev";
import type { ReaderBy, ReaderKind, ReaderOf } from "./kind";
import { proxyReader } from "./proxy";

export type ReaderTable = { readonly [B in ReaderBy]: ReaderKind<B> };

const READERS: ReaderTable = { account: accountReader(), proxy: proxyReader(), jev: jevReader() };

/** The row of a reader, with the types of its own place. */
const kindOf = <B extends ReaderBy>(table: ReaderTable, reader: ReaderOf<B>): ReaderKind<B> =>
    table[reader.by as B] as ReaderKind<B>;

export function readersOf(table: ReaderTable = READERS) {
    const call: JudgeCall = (ask: JudgeAsk) => kindOf(table, ask.reader).ask(ask.reader, ask);
    return {
        call,
        problem: async (reader: Reader): Promise<string | null> =>
            reader.by === "off" ? null : kindOf(table, reader).problem(reader),
        async options(): Promise<ReaderOption[]> {
            const off: ReaderOption = { reader: { by: "off" }, title: "No model", costs: "nothing", note: null };
            const found = await Promise.allSettled(
                [table.account, table.proxy, table.jev].map((kind) => kind.options())
            );
            // A place that cannot be asked now offers nothing: the others still do.
            return [off, ...found.flatMap((one) => (one.status === "fulfilled" ? one.value : []))];
        },
    };
}
