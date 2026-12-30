import { setLimit } from "@genesiscz/utils/ai/media/person";
import type { RpcHandlers } from "@genesiscz/utils/api-descriptor";
import { diskUse } from "../../../disk-use";
import { turnVoiceService, voiceServices } from "../../../studio/voice-services";
import { chooseWho, spendNow, whoRows } from "../../../who";
import type { HandlerContext } from "../../handlers";
import type { Changed, clipsApi } from "../../protocol";
import { answered } from "../../tune-handlers";

type SettingsMethod = "who.get" | "who.set" | "who.limit" | "who.voiceService" | "disk.get";

/** The pages "Who does what" and "Disk". confirmed.ts says which of these only a person may call. */
export function settingsHandlers({
    changed,
}: {
    changed: (change: Changed) => void;
}): Pick<RpcHandlers<typeof clipsApi, HandlerContext>, SettingsMethod> {
    const answer = async () => ({ rows: await whoRows(), spend: spendNow(), voiceServices: await voiceServices() });
    // The Studio says on its own page what a part would cost and who would make it.
    const told = async () => {
        changed({ what: "studio", id: null });
        return answer();
    };
    return {
        "who.get": () => answered(answer),
        "who.set": ({ job, choice, confirmed }) =>
            answered(async () => {
                await chooseWho(job, choice, { confirmed: confirmed === true });
                return told();
            }),
        "who.limit": ({ usd }) =>
            answered(async () => {
                await setLimit(usd);
                return told();
            }),
        "who.voiceService": ({ provider, on }) =>
            answered(async () => {
                turnVoiceService(provider, on);
                return told();
            }),
        "disk.get": () => answered(diskUse),
    };
}
