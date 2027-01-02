import { setLimit } from "@genesiscz/utils/ai/media/person";
import type { RpcHandlers } from "@genesiscz/utils/api-descriptor";
import { changeAuto, readAuto } from "../../../auto";
import { diskUse } from "../../../disk-use";
import { oldMovies } from "../../../old-movies";
import { chooseWho, spendNow, whoRows } from "../../../who";
import type { HandlerContext } from "../../handlers";
import type { Changed, clipsApi } from "../../protocol";
import { answered } from "../../tune-handlers";

type SettingsMethod = "who.get" | "who.set" | "who.limit" | "disk.get" | "disk.clean";

async function oldMovieWords() {
    const auto = await readAuto();
    const movies = oldMovies(auto);
    const { cleanMovies: on, dropDays, outDays } = auto;
    return { on, count: movies.length, bytes: movies.reduce((sum, { bytes }) => sum + bytes, 0), dropDays, outDays };
}

/** The pages "Who does what" and "Disk". confirmed.ts says which of these only a person may call. */
export function settingsHandlers({
    changed,
}: {
    changed: (change: Changed) => void;
}): Pick<RpcHandlers<typeof clipsApi, HandlerContext>, SettingsMethod> {
    const answer = async () => ({ rows: await whoRows(), spend: spendNow() });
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
        "disk.get": () => answered(async () => ({ ...(await diskUse()), oldMovies: await oldMovieWords() })),
        "disk.clean": ({ on }) =>
            answered(async () => {
                // Switched on, it looks at the next round of the service, not a day later.
                await changeAuto(() => ({ cleanMovies: on, cleanedAt: null }));
                return oldMovieWords();
            }),
    };
}
