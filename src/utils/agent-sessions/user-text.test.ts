import { expect, test } from "bun:test";
import { cleanSessionTitle, isHarnessDeliveryText, isWrapperUserText, ownSessionText } from "./user-text";

test("a harness delivery is an Esc marker, a peer's message or a task result, never a typed prompt", () => {
    expect(isHarnessDeliveryText("[Request interrupted by user]")).toBe(true);
    expect(isHarnessDeliveryText("[Request interrupted by user for tool use]")).toBe(true);
    expect(
        isHarnessDeliveryText(
            'Another Claude session sent a message:\n<teammate-message teammate_id="p">x</teammate-message>'
        )
    ).toBe(true);
    expect(
        isHarnessDeliveryText("[SYSTEM NOTIFICATION - NOT USER INPUT]\n<task-notification>x</task-notification>")
    ).toBe(true);
    // T3 Code's pull-request watch wakes a Claude or Codex thread with a notice delivered as a user message.
    expect(
        isHarnessDeliveryText(
            "Update on pull request #42 (https://github.com/example/shop/pull/42), which T3 Code is watching for you:\n- 1 new comment"
        )
    ).toBe(true);
    expect(
        isHarnessDeliveryText(
            "T3 Code stopped watching pull request #42 (https://github.com/example/shop/pull/42) because it failed to read it"
        )
    ).toBe(true);
    expect(isHarnessDeliveryText("Background command completed (exit 0): /bin/zsh -lc 'bun run test'")).toBe(true);
    expect(
        isHarnessDeliveryText(
            "Delegated task node:delegated-task:command%3Amcp%3Aa1 (review) in child thread [completed]:"
        )
    ).toBe(true);
    // A slash command and a real prompt are the user's own.
    expect(isHarnessDeliveryText("/compact")).toBe(false);
    expect(isHarnessDeliveryText("fix the interrupted build")).toBe(false);
    expect(isHarnessDeliveryText("update on pull request 42: rename the export")).toBe(false);
    // A typed prompt that opens like a T3 notice is the user's own: only the notice's whole header counts.
    expect(isHarnessDeliveryText("Update on pull request #42: rename the export")).toBe(false);
    expect(isHarnessDeliveryText("T3 Code stopped watching pull request #42, check why")).toBe(false);
    expect(isHarnessDeliveryText("Background command completed but the tests failed")).toBe(false);
    expect(isHarnessDeliveryText("Background command completed: bun run test")).toBe(true);
});

test("a task delegated through T3 is the session's own text without T3's label; a delegated notice is none", () => {
    const label = "[T3 Code: this message came through T3 Code's tools, not from the user typing in this chat.]";
    expect(ownSessionText(`${label}\n\nupgrade the invoice library\nand open a pull request`)).toBe(
        "upgrade the invoice library\nand open a pull request"
    );
    expect(
        ownSessionText(
            `${label}\n\nUpdate on pull request #42 (https://github.com/example/shop/pull/42), which T3 Code is watching for you:`
        )
    ).toBeNull();
    expect(ownSessionText(label)).toBeNull();
    expect(ownSessionText("<environment_context>\n  <cwd>/projects/shop</cwd>\n</environment_context>")).toBeNull();
    // Only a label that opens the text goes; the user's own words are kept as typed.
    expect(ownSessionText("fix the [T3 Code: x] badge")).toBe("fix the [T3 Code: x] badge");
    expect(ownSessionText("fix the badge")).toBe("fix the badge");
});

test("a session title drops harness tags and image marks but keeps the words", () => {
    expect(cleanSessionTitle('<pasted_content id="b643"> 3) Restock · Add all')).toBe("3) Restock · Add all");
    expect(cleanSessionTitle("<system-reminder>hidden</system-reminder> fix the [Image #2] badge")).toBe(
        "fix the badge"
    );
    expect(cleanSessionTitle("<command-name>/clear</command-name>")).toBeNull();
    expect(cleanSessionTitle(null)).toBeNull();
    expect(cleanSessionTitle("plain title")).toBe("plain title");
});

test("machine-generated wrappers are not mistaken for the user's own words", () => {
    // Measured on this machine before the shared filter existed: of 111 Codex sessions, 60 opened
    // with `# AGENTS.md`, 30 with `<environment_context>` and 18 with `<user_instructions>`. Only
    // the first was filtered, so 48 sessions listed a machine blob as their first prompt.
    for (const wrapper of [
        "# AGENTS.md instructions for /Users/me/project",
        "<user_info>\nOS Version: macos\n</user_info>",
        "<user_instructions>\n# Frontend\n</user_instructions>",
        "<environment_context>\n  <cwd>/Users/me/project</cwd>\n</environment_context>",
        "<git_status>\nbranch main\n</git_status>",
        "<turn_aborted>The user interrupted the turn</turn_aborted>",
        "   <environment_context>leading whitespace still counts</environment_context>",
        'Another Claude session sent a message:\n<teammate-message teammate_id="peer">done</teammate-message>',
        "<task-notification>\n<task-id>b1</task-id>\n</task-notification>",
        "[SYSTEM NOTIFICATION - NOT USER INPUT]\nA background task finished.",
        "[Request interrupted by user for tool use]",
        "Update on pull request #42 (https://github.com/example/shop/pull/42), which T3 Code is watching for you:",
    ]) {
        expect(isWrapperUserText(wrapper)).toBe(true);
    }

    for (const prompt of [
        "hello",
        "Update on pull request #42: rename the export",
        "please rebase this branch",
        "explain <environment_context> to me",
        "# AGENTS is a file I want to discuss",
        "",
    ]) {
        expect(isWrapperUserText(prompt)).toBe(false);
    }
});

test("Claude Code plumbing is filtered but a slash command still names itself", () => {
    // 253 of 1,588 indexed Claude sessions opened with a tag or heading; these four cover 147.
    for (const wrapper of [
        "<local-command-caveat>Caveat: The messages below were generated by the user",
        '<teammate-message teammate_id="team-lead"> Review the diff',
        "<system-reminder>\nThe user named this session\n</system-reminder>",
        "## Context Usage\n**Model:** claude-opus",
    ]) {
        expect(isWrapperUserText(wrapper)).toBe(true);
    }

    // The user did invoke this, and the command name is more use in a listing than what follows.
    expect(isWrapperUserText("<command-message>research</command-message>")).toBe(false);
    expect(isWrapperUserText("<command-name>/rename</command-name><command-args>board-polish</command-args>")).toBe(
        false
    );
    expect(isWrapperUserText("<command-name>/clear</command-name><command-args></command-args>")).toBe(true);
    expect(isWrapperUserText("<command-name>/compact</command-name>")).toBe(true);
    expect(isWrapperUserText("## Context for the refactor I want")).toBe(false);
});
