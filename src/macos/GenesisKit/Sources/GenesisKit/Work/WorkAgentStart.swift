import GenesisKitBase
import SwiftUI

/// "Do it with an agent": the owner picks Claude, Codex or Grok and its account, reads what the agent gets, adds a
/// word and starts it. The store decides everything: who has budget, the folder, the first prompt and whether a second
/// start is allowed. Nothing starts without this click.
struct WorkAgentStartSection: View {
    let model: WorkScreenModel
    @ObservedObject var drafts: WorkItemInspectorDrafts
    let item: WorkItemDetail.Item
    /// A picture test draws the open form without a click.
    var startsOpen = false

    @State private var open = false
    @State private var choices: WorkAgentChoices?
    @State private var reading = false
    @State private var readFailure: String?
    @State private var agentPick: String?
    @State private var accountPick: String?
    @State private var showsBrief = false
    @State private var starting = false
    @State private var startFailure: String?
    @State private var startedNote: String?

    static func offered(_ state: String) -> Bool { ["open", "reopened", "active"].contains(state) }

    private var noteKey: WorkItemInspectorDrafts.Key { .init(ref: item.id, purpose: "agent-note") }
    private var folderKey: WorkItemInspectorDrafts.Key { .init(ref: item.id, purpose: "agent-folder") }

    var body: some View {
        section.task {
            guard startsOpen, !open else { return }
            open = true
            await read()
        }
    }

    @ViewBuilder private var section: some View {
        if Self.offered(item.state) {
            if open {
                WorkInspectorSection("Do it with an agent", identifier: "work.detail.agent") { form }
            } else {
                KitButton("Do it with an agent", symbol: "play.circle", kind: .ghost, size: .small,
                          tooltip: "Pick an agent and an account and start it on this item",
                          identifier: "work.detail.agent.open") {
                    open = true
                    Task { await read() }
                }
            }
        }
    }

    @ViewBuilder private var form: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let readFailure {
                FailureInline(.unexpected(readFailure, outcome: "Could not read who can start", action: "Read the agents",
                                          area: "work"),
                              form: .compact, identifier: "work.detail.agent.read-failure") {
                    Task { await read() }
                }
            } else if let choices, let choice = choices.choice(agent: agentPick, account: accountPick) {
                picks(choices, choice)
                folderRow(choices)
                briefRow(choices.brief)
                noteRow
                last(choices)
                if let startFailure {
                    Text(verbatim: startFailure).font(.system(size: 11)).foregroundStyle(.red)
                        .fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
                        .accessibilityIdentifier("work.detail.agent.error")
                }
                buttons(choices, choice)
            } else if choices != nil {
                WorkHint("No agent is set up on this Mac. Sign one in with tools claude login, then try again.")
                closeButton
            } else {
                HStack(spacing: 6) {
                    ProgressView().controlSize(.mini)
                    Text("Looking who has budget").foregroundStyle(.secondary)
                }
                .font(.system(size: 11)).accessibilityIdentifier("work.detail.agent.loading")
            }
            if let startedNote {
                Text(verbatim: startedNote).font(.system(size: 11)).foregroundStyle(.secondary)
                    .accessibilityIdentifier("work.detail.agent.started")
            }
        }
    }

    private func picks(_ choices: WorkAgentChoices, _ choice: (agent: WorkAgentChoices.Agent,
                                                             account: WorkAgentChoices.Account?)) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 8) {
                MenuButton(items: {
                    choices.agents.map { agent in
                        .action(agent.title, checked: agent.id == choice.agent.id,
                                identifier: "work.detail.agent.pick.\(agent.id)") {
                            agentPick = agent.id
                            accountPick = nil
                        }
                    }
                }) { menuLabel(choice.agent.title) }
                    .instantTooltip("Which agent starts")
                    .accessibilityLabel("Agent")
                    .accessibilityValue(choice.agent.title)
                    .accessibilityIdentifier("work.detail.agent.agent")
                MenuButton(items: {
                    choice.agent.accounts.map { account in
                        .action(account.ready ? account.name : "\(account.name) (not ready)",
                                checked: account.name == choice.account?.name,
                                identifier: "work.detail.agent.account.\(account.name)") {
                            agentPick = choice.agent.id
                            accountPick = account.name
                        }
                    }
                }) { menuLabel(choice.account?.name ?? "No account") }
                    .instantTooltip("Which account pays")
                    .accessibilityLabel("Account")
                    .accessibilityValue(choice.account?.name ?? "No account")
                    .accessibilityIdentifier("work.detail.agent.account")
            }
            .disabled(starting)
            if choice.account?.why != "" { WorkHint(choice.account?.why ?? "No account of this agent is set up.") }
        }
    }

    private func menuLabel(_ text: String) -> some View {
        HStack(spacing: 3) {
            Text(verbatim: text).lineLimit(1)
            Image(systemName: "chevron.up.chevron.down").font(.system(size: 9)).accessibilityHidden(true)
        }
    }

    private func folderRow(_ choices: WorkAgentChoices) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            TextField(choices.folder ?? "A project name or a path", text: drafts.binding(folderKey))
                .textFieldStyle(.roundedBorder).disabled(starting)
                .accessibilityLabel("Folder").accessibilityIdentifier("work.detail.agent.folder")
            WorkHint(choices.folder == nil
                ? "No checkout of this project is known on this Mac. Write its folder or a project name."
                : "It works in this folder, in a workspace in the background. Empty keeps it.")
        }
    }

    private func briefRow(_ brief: String) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Button {
                GenMotion.perform(expanding: !showsBrief, reduceMotion: NativeSettingsAppearance.shared.reduceMotion) {
                    showsBrief.toggle()
                }
            } label: {
                Label("What the agent gets", systemImage: showsBrief ? "chevron.down" : "chevron.right")
            }
            .buttonStyle(.genHoverPlain())
            .accessibilityValue(showsBrief ? "Shown" : "Hidden")
            .accessibilityIdentifier("work.detail.agent.brief-toggle")
            if showsBrief {
                ScrollView {
                    Text(verbatim: brief).font(.system(size: 11, design: .monospaced))
                        .textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .scrollOverflowContent()
                }
                .scrollOverflowHints()
                .frame(maxHeight: 180)
                .accessibilityIdentifier("work.detail.agent.brief")
                .transition(.genReveal)
            }
        }
        .clipped()
    }

    private var noteRow: some View {
        TextField("A note for the agent (optional)", text: drafts.binding(noteKey), axis: .vertical)
            .textFieldStyle(.roundedBorder).lineLimit(2...5).disabled(starting)
            .accessibilityLabel("A note for the agent").accessibilityIdentifier("work.detail.agent.note")
    }

    @ViewBuilder private func last(_ choices: WorkAgentChoices) -> some View {
        if let start = choices.starts.first {
            let name = start.agent.prefix(1).uppercased() + start.agent.dropFirst()
            let when = WorkWaitWords.day(start.ts, time: true)
            WorkHint(start.error.map { "A start of \(name) at \(when) ended with an error, and its session may run: \($0)" }
                ?? "\(name) started on it\(start.name.map { " as \($0)" } ?? ""), \(when).")
                .accessibilityIdentifier("work.detail.agent.last")
        }
    }

    private func buttons(_ choices: WorkAgentChoices, _ choice: (agent: WorkAgentChoices.Agent,
                                                               account: WorkAgentChoices.Account?)) -> some View {
        // The server refuses a second start on an item that somebody works on; the button says it before the click.
        let again = item.state == "active" || !choices.starts.isEmpty
        let folder = drafts.typed(folderKey)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let hasFolder = choices.folder != nil || folder?.isEmpty == false
        return HStack(spacing: 8) {
            KitButton(starting ? "Starting" : "\(again ? "Start one more" : "Start") \(choice.agent.title)",
                      symbol: "play.fill", kind: .primary, size: .small,
                      tooltip: hasFolder ? "Start it now on this item" : "Write the folder first",
                      identifier: "work.detail.agent.start") {
                Task { await start(choice, again: again, folder: folder) }
            }
            .disabled(starting || choice.account == nil || !hasFolder)
            if starting { ProgressView().controlSize(.mini) }
            closeButton
        }
    }

    private var closeButton: some View {
        KitButton("Close", kind: .ghost, size: .small, identifier: "work.detail.agent.close") {
            open = false
            startFailure = nil
        }
        .disabled(starting)
    }

    private func read() async {
        guard !reading else { return }
        reading = true
        defer { reading = false }
        do {
            choices = try await model.source.agents(ref: item.id, project: item.project)
            readFailure = nil
        } catch {
            readFailure = error.localizedDescription
        }
    }

    func start(_ choice: (agent: WorkAgentChoices.Agent, account: WorkAgentChoices.Account?),
                       again: Bool, folder: String?) async {
        guard !starting else { return }
        starting = true
        defer { starting = false }
        startFailure = nil
        startedNote = nil
        let note = drafts.typed(noteKey)
        let clearSent = drafts.holding([noteKey])
        let request = WorkAgentRequest(
            ref: item.id, agent: choice.agent.id, account: choice.account?.name,
            note: note.flatMap { $0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : $0 },
            folder: folder?.isEmpty == false ? folder : nil, again: again)
        do {
            try await model.source.startAgent(request, project: item.project)
            // A word typed while the start ran stays.
            clearSent()
            startedNote = "\(choice.agent.title) is starting on it."
        } catch {
            startFailure = error.localizedDescription
        }
        await read()
        model.reload()
    }
}
