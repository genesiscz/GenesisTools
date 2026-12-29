import type { RpcHandlers } from "@genesiscz/utils/api-descriptor";
import { exportLoudness, setExportLoudness } from "../../../settings";
import type { clipsApi } from "../../protocol";

type ExportMethod = "export.settings.get" | "export.settings.set";

const settings = async () => ({ loudness: await exportLoudness() });

export const exportHandlers = (): Pick<RpcHandlers<typeof clipsApi, object>, ExportMethod> => ({
    "export.settings.get": settings,
    "export.settings.set": async ({ loudness }) => {
        if (loudness) {
            await setExportLoudness(loudness);
        }

        return settings();
    },
});
