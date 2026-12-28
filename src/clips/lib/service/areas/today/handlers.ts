import type { RpcHandlers } from "@genesiscz/utils/api-descriptor";
import type { clipsApi } from "../../protocol";
import { readToday, type TodayParts } from "../../today";

export const todayHandlers = (parts: TodayParts): Pick<RpcHandlers<typeof clipsApi, object>, "today.get"> => ({
    "today.get": () => readToday(parts),
});
