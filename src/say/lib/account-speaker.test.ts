import { describe, expect, it } from "bun:test";
import { accountSpeaker, typedOptions } from "./account-speaker";
import type { SayAccount } from "./credential";

const WORK = { entry: { id: "acc-1", name: "work" }, provider: "xai" } as unknown as SayAccount;
const PROFILE = { voice: "Zuzana", provider: "macos", model: null, account: null } as const;
const find = async (name: string) => (name === "work" ? WORK : new Error(`No account is named ${name}`));

describe("the account that speaks", () => {
    it("decides the provider, and the voice of the profile goes with the old one", async () => {
        const base = { asked: null, unfit: null, find };
        const settings = { ...PROFILE, account: "work" };
        expect(await accountSpeaker({ ...base, settings, typed: { account: "work" } })).toMatchObject({
            provider: "xai",
            account: WORK,
            settings: { voice: null },
        });
        const typed = { account: "work", voice: "eve" };
        expect(await accountSpeaker({ ...base, settings: { ...settings, voice: "eve" }, typed })).toMatchObject({
            provider: "xai",
            settings: { voice: "eve" },
        });
        expect(await accountSpeaker({ ...base, settings: PROFILE, typed: {} })).toEqual({
            settings: PROFILE,
            provider: "macos",
            account: null,
            error: null,
        });
    });

    it("says why it cannot speak", async () => {
        const base = { settings: { ...PROFILE, account: "work" }, asked: null, unfit: null, find };
        const other = await accountSpeaker({ ...base, typed: { provider: "openai" } });
        expect(other.error).toBe("--provider openai does not match account work (xai)");
        const gone = await accountSpeaker({ ...base, settings: { ...PROFILE, account: "home" }, typed: {} });
        expect(gone.error).toBe("No account is named home");
        expect((await accountSpeaker({ ...base, unfit: "It has no key.", typed: {} })).error).toBe("It has no key.");
    });

    it("is chosen again by the same options", () => {
        expect(typedOptions({ voice: "eve", provider: "xai" })).toEqual(["--provider", "xai", "--voice", "eve"]);
        expect(typedOptions({ voice: true, app: "claude" })).toEqual(["--app", "claude"]);
    });
});
