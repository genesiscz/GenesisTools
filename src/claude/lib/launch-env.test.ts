import { describe, expect, test } from "bun:test";
import { pinnedLaunchEnv, tokenLaunchEnv } from "./launch-env";

describe("pinnedLaunchEnv", () => {
    // Pinned key-by-key: dropping any one of these silently changes how the
    // launched session authenticates or which models `/model` offers.
    test("carries all seven keys", () => {
        const env = pinnedLaunchEnv({ name: "work" }, { value: "sk-ant-oat01-token" });

        expect(env).toEqual({
            TOOLS_CLAUDE_ACCOUNT: "work",
            TOOLS_CLAUDE_AUTH: "token",
            CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-token",
            ANTHROPIC_DEFAULT_FABLE_MODEL: "claude-fable-5-2",
            ANTHROPIC_CUSTOM_MODEL_OPTION: "claude-fable-5-2[1m]",
            ANTHROPIC_CUSTOM_MODEL_OPTION_NAME: "Fable 5.2",
            ANTHROPIC_CUSTOM_MODEL_OPTION_DESCRIPTION: "Fable 5.2 · Most capable for hardest and longest-running tasks",
        });
    });

    test("names the token's scopes for Claude Code when the grant is known", () => {
        const env = pinnedLaunchEnv({ name: "work" }, { value: "t", scopes: ["user:inference", "user:profile"] });

        expect(env.CLAUDE_CODE_OAUTH_SCOPES).toBe("user:inference user:profile");
    });

    // A plan name makes Claude Code class the login as a personal plan and skip the policy fetch, so Code Mode refused
    // for every token whose grant was inference-only or unknown (2.1.354, 2026-12-22).
    test.each([
        { grant: "profile", scopes: ["user:inference", "user:profile"] },
        { grant: "inference-only", scopes: ["user:inference"] },
        { grant: "unknown", scopes: undefined },
    ])("never names the plan, for a token with a grant that is $grant", ({ scopes }) => {
        expect(pinnedLaunchEnv({ name: "work" }, { value: "t", scopes })).not.toHaveProperty(
            "CLAUDE_CODE_SUBSCRIPTION_TYPE"
        );
    });

    test("leaves the scopes out for a token whose grant is unknown", () => {
        expect(pinnedLaunchEnv({ name: "work" }, { value: "t" })).not.toHaveProperty("CLAUDE_CODE_OAUTH_SCOPES");
        expect(pinnedLaunchEnv({ name: "work" }, { value: "t", scopes: [] })).not.toHaveProperty(
            "CLAUDE_CODE_OAUTH_SCOPES"
        );
    });
});

test("a selected token clears inherited metadata from another account", async () => {
    const { env } = await import("@genesiscz/utils/env");
    await env.testing.withOverrides(
        { CLAUDE_CODE_SUBSCRIPTION_TYPE: "max", CLAUDE_CODE_OAUTH_SCOPES: "user:profile" },
        async () => {
            const profile = tokenLaunchEnv({ name: "work" }, { value: "fixture", scopes: ["user:profile"] });
            expect(profile).not.toHaveProperty("CLAUDE_CODE_SUBSCRIPTION_TYPE");
            const unknown = tokenLaunchEnv({ name: "personal" }, { value: "fixture" });
            expect(unknown).not.toHaveProperty("CLAUDE_CODE_OAUTH_SCOPES");
            expect(unknown).not.toHaveProperty("CLAUDE_CODE_SUBSCRIPTION_TYPE");
        }
    );
});
