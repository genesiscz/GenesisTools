import SwiftUI

/// One outside blocker of an item (`fields.blockers`): an MR, a PR or an ADO work item that blocks it. Its triggers
/// clear it when the MR or PR merges or closes; a target no trigger kind reads stays until it is removed.
public struct WorkBlocker: Equatable, Sendable, Decodable, Identifiable {
    public var id: String
    /// The trigger kind that reads the target (`gitlab-mr`, `github-pr`, `ado-item`), if one does.
    public var kind: String?
    public var target: String
    /// The store's short name of the target, like `acme/shop!7`.
    public var label: String
    public var note: String?
    /// The triggers it armed, by id.
    public var triggers: [String]
    public var addedTs: String?

    public init(id: String, kind: String? = nil, target: String, label: String, note: String? = nil,
                triggers: [String] = [], addedTs: String? = nil) {
        self.id = id; self.kind = kind; self.target = target; self.label = label; self.note = note
        self.triggers = triggers; self.addedTs = addedTs
    }

    private enum CodingKeys: String, CodingKey { case id, kind, target, label, note, triggers, addedTs }

    public init(from decoder: Decoder) throws {
        let box = try decoder.container(keyedBy: CodingKeys.self)
        id = try box.decode(String.self, forKey: .id)
        kind = try box.decodeIfPresent(String.self, forKey: .kind)
        target = try box.decode(String.self, forKey: .target)
        label = try box.decodeIfPresent(String.self, forKey: .label) ?? target
        note = try box.decodeIfPresent(String.self, forKey: .note)
        triggers = try box.decodeIfPresent([String].self, forKey: .triggers) ?? []
        addedTs = try box.decodeIfPresent(String.self, forKey: .addedTs)
    }

    /// What the target is, in words; nil for a target no kind reads.
    public var kindWords: String? {
        switch kind {
        case "gitlab-mr": return "GitLab MR"
        case "github-pr": return "GitHub PR"
        case "ado-item": return "ADO work item"
        case nil: return nil
        case let other?: return WorkWords.fallback(other)
        }
    }
}

/// The outside blockers of the open item, with Add blocker and Remove. Each write goes through the screen model with
/// the write that takes it back, so its notice offers Undo.
struct WorkBlockersBlock: View {
    let item: WorkItemDetail.Item
    let pending: Bool
    /// The add form is open; the section's heading row opens it.
    @Binding var adding: Bool
    /// A write and the write that takes it back (the Undo of its notice), if there is one.
    let write: @MainActor (WorkScreenAction, WorkScreenAction?) async -> Bool
    let externalLink: (String, URL) -> AnyView

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if item.blockers.isEmpty {
                WorkHint("Nothing outside blocks it. Add the MR, PR or ADO work item it needs first; its merge or close clears the blocker.")
            } else {
                ForEach(item.blockers) { blocker in
                    WorkBlockerRow(blocker: blocker, pending: pending, externalLink: externalLink) {
                        // Its Undo records the same blocker again, with new triggers that check it from the start.
                        let again = WorkScreenAction.block(ref: item.id, target: blocker.target, kind: blocker.kind,
                                                           note: blocker.note)
                        Task { await write(.unblock(ref: item.id, blocker: blocker.id), again) }
                    }
                    .workRowDivider(blocker.id != item.blockers.first?.id)
                }
            }
            if adding {
                WorkBlockerAddForm(ref: item.id, pending: pending, write: write) { adding = false }
            }
        }
    }
}

private struct WorkBlockerRow: View {
    let blocker: WorkBlocker
    let pending: Bool
    let externalLink: (String, URL) -> AnyView
    let remove: () -> Void

    var body: some View {
        HStack(alignment: .top, spacing: 8) {
            VStack(alignment: .leading, spacing: 3) {
                Text(verbatim: [blocker.kindWords, blocker.label].compactMap { $0 }.joined(separator: " · "))
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
                if let url = WorkWaitWords.webAddress(blocker.target) {
                    externalLink(url.absoluteString, url).font(.system(size: 11))
                } else if blocker.target != blocker.label {
                    Text(verbatim: blocker.target).font(.system(size: 11)).foregroundStyle(.secondary)
                        .textSelection(.enabled)
                }
                if let note = blocker.note, !note.isEmpty {
                    Text(verbatim: note).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                        .accessibilityIdentifier("work.detail.blocker.\(blocker.id).note")
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            IconButton(systemName: "xmark", tooltip: "Remove the blocker \(blocker.label)", action: remove)
                .disabled(pending)
                .accessibilityIdentifier("work.detail.blocker.\(blocker.id).remove")
        }
        .padding(.vertical, 2)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("work.detail.blocker.\(blocker.id)")
        // At rest the remove control draws without its responder, as every row's controls do.
        .liveRow()
    }
}

struct WorkBlockerAddForm: View {
    let ref: String
    let pending: Bool
    let write: @MainActor (WorkScreenAction, WorkScreenAction?) async -> Bool
    let done: () -> Void
    @State private var target = ""
    @State private var note = ""
    @State private var problem: String?
    @State private var saving = false
    @FocusState private var typing: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            TextField("An MR or PR address, or an ADO work item", text: $target)
                .textFieldStyle(.roundedBorder)
                .focused($typing)
                // The reader pressed "Add blocker" to type what blocks the item.
                .onAppear { typing = true }
                .onSubmit(submit)
                .onExitCommand(perform: done)
                // What is typed while the blocker is saved would go with the form.
                .disabled(saving)
                .accessibilityLabel("What blocks it")
                .accessibilityIdentifier("work.detail.blocker-add.target")
            TextField("Why it blocks, if it helps", text: $note)
                .textFieldStyle(.roundedBorder)
                .onSubmit(submit)
                .onExitCommand(perform: done)
                .disabled(saving)
                .accessibilityLabel("Why it blocks")
                .accessibilityIdentifier("work.detail.blocker-add.note")
            if let problem {
                Text(verbatim: problem).font(.system(size: 11)).foregroundStyle(KitPalette.removed)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("work.detail.blocker-add.problem")
            }
            HStack(spacing: 10) {
                Button(saving ? "Adding…" : "Add the blocker", action: submit)
                    .buttonStyle(.genHoverPlain())
                    .disabled(saving || pending)
                    .accessibilityIdentifier("work.detail.blocker-add.save")
                Button("Cancel", action: done)
                    .buttonStyle(.genHoverPlain())
                    .accessibilityIdentifier("work.detail.blocker-add.cancel")
            }
        }
        .padding(8)
        .overlay(RoundedRectangle(cornerRadius: 6).strokeBorder(KitPalette.hairline))
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Add a blocker")
        .accessibilityIdentifier("work.detail.blocker-add")
    }

    private func submit() {
        guard !saving, !pending else { return }
        let target = target.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !target.isEmpty else {
            problem = "Write what blocks it: an MR or PR address, or an ADO work item."
            return
        }
        let note = note.trimmingCharacters(in: .whitespacesAndNewlines)
        problem = nil
        saving = true
        Task { @MainActor in
            // Its Undo removes it again by its address, which the store takes as well as the id.
            let saved = await write(.block(ref: ref, target: target, note: note.isEmpty ? nil : note),
                                    .unblock(ref: ref, blocker: target))
            saving = false
            // A refused blocker keeps the form and what was typed; the notice says why.
            if saved { done() } else { typing = true }
        }
    }
}

/// Who should do the item, known before anyone claims it (`fields.assignee`). `me` names the one who saves it, and
/// the owner's own name reads as the owner. The value reads by its name through `WorkSessionName`, and the pencil opens
/// the session picker: a picked session is stored by its whole id, as the web's picker stores an assignee.
struct WorkAssigneeBlock: View {
    let item: WorkItemDetail.Item
    let pending: Bool
    let write: @MainActor (WorkScreenAction, WorkScreenAction?) async -> Bool

    /// How the store spells the owner as an assignee.
    static let owner = "owner"

    var body: some View {
        let mine = item.assignee.map { WorkSessionFace(actor: nil, label: $0, sessions: []).kind == .owner } ?? false
        VStack(alignment: .leading, spacing: 4) {
            WorkPersonField(value: item.assignee, empty: "Nobody assigned", label: "Who should do it",
                            identifier: "work.detail.assignee", stores: .sessionId, nobody: true,
                            disabled: pending) { who in
                await save(Self.assignee(who))
            }
            HStack(spacing: 12) {
                if !mine {
                    Button("Assign to me") { Task { await save(.set("me")) } }
                        .buttonStyle(.genHoverPlain())
                        .disabled(pending)
                        .instantTooltip("You should do it")
                        .accessibilityIdentifier("work.detail.assignee.me")
                }
                if item.assignee != nil {
                    Button("Clear") { Task { await save(.clear) } }
                        .buttonStyle(.genHoverPlain())
                        .disabled(pending)
                        .instantTooltip("Nobody is assigned")
                        .accessibilityIdentifier("work.detail.assignee.clear")
                }
            }
        }
    }

    /// What a pick of the picker writes: the picked value, or nothing for Nobody.
    static func assignee(_ picked: String?) -> WorkItemEdit.Text {
        picked.map(WorkItemEdit.Text.of) ?? .clear
    }

    private func save(_ assignee: WorkItemEdit.Text) async -> Bool {
        let edit = WorkItemEdit(assignee: assignee)
        return await write(.edit(ref: item.id, edit: edit), .edit(ref: item.id, edit: edit.undoing(item)))
    }
}
