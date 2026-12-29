import { renderLooks } from "@app/recorder/lib/style-render";
import { styleHandlers } from "@genesiscz/utils/recording-editor/style-library/methods";
import type { HandlerDeps } from "./handlers";
import { answered } from "./tune-handlers";

/** The style library, as the clips service answers it. */
export const clipStyleHandlers = ({ renderExport }: Pick<HandlerDeps, "renderExport">) =>
    styleHandlers({
        render: renderLooks(renderExport),
        signalOf: ({ signal }: { signal: AbortSignal }) => signal,
        guard: answered,
    });
