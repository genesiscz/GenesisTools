import Foundation
import SwiftUI

/// Owned by WorkMain, outside the beside/replace branches. Selection and resizing do not discard drafts.
/// The rows of the Items pane and the inspector share it: one draft for each item and purpose.
@MainActor
public final class WorkItemInspectorDrafts: ObservableObject {
    struct Key: Hashable { var ref: String; var purpose: String }
    /// `at` is when the text last changed: a draft that comes back says since when it waits.
    private struct Draft { var text = ""; var revision = UUID(); var at = Date() }
    @Published private var values: [Key: Draft] = [:]
    @Published fileprivate var sending: Set<Key> = []
    /// The newest request to a model of each field, and the newest whose reply stands there. Here, because the panel
    /// that asked can be closed before the reply.
    var modelAsked: [Key: Int] = [:]
    var modelLanded: [Key: Int] = [:]

    public init() {}

    /// What was typed under a key; nil when nothing waits there.
    func typed(_ key: Key) -> String? { values[key]?.text }

    func forget(_ key: Key) { values[key] = nil }

    func binding(_ key: Key) -> Binding<String> {
        Binding(get: { self.values[key]?.text ?? "" }, set: {
            self.values[key] = Draft(text: $0, revision: UUID())
        })
    }

    // MARK: - Edits in place

    /// The half-typed text of one field of one item (`WorkInlineText`), kept while another item shows, the hub
    /// switches modes or the inspector closes; nil when nothing waits.
    public func inline(_ ref: String, _ field: String) -> String? {
        values[Self.inlineKey(ref, field)]?.text
    }

    /// When the half-typed text of that field last changed; nil when nothing waits.
    public func inlineSince(_ ref: String, _ field: String) -> Date? {
        values[Self.inlineKey(ref, field)]?.at
    }

    /// Keeps `text` as the field's draft. Nil, or the text the item already holds (`saved`), removes the draft: a
    /// save, Esc and typing the old value back all end it.
    public func setInline(_ text: String?, _ ref: String, _ field: String, saved: String? = nil) {
        let key = Self.inlineKey(ref, field)
        guard let text, text != saved else {
            if values[key] != nil { values[key] = nil }
            return
        }
        guard values[key]?.text != text else { return }
        values[key] = Draft(text: text, revision: UUID(), at: Date())
    }

    private static func inlineKey(_ ref: String, _ field: String) -> Key { Key(ref: ref, purpose: "inline:" + field) }

    // MARK: - The create sheet

    /// The fields of the create sheet that closed with typed words and without Add or Cancel; the next opening shows
    /// them. Not published: the sheet reads it when it opens.
    public private(set) var createDraft: WorkCreateDraft?

    /// Keeps the create sheet's fields, or forgets them (nil): after Add, on Cancel, or with no words typed.
    public func keepCreate(_ draft: WorkCreateDraft?) {
        createDraft = draft
    }

    /// Notes what the drafts hold now. The returned closure clears each one nobody has edited since.
    func holding(_ keys: [Key]) -> () -> Void {
        let sent = keys.map { (key: $0, revision: values[$0]?.revision) }
        return {
            for draft in sent where self.values[draft.key]?.revision == draft.revision {
                self.values[draft.key] = nil
            }
        }
    }

    /// Capture both text and revision at the press, before the task or a newer edit can run.
    @discardableResult
    func submit(_ key: Key, write: @escaping @MainActor (String) async -> Bool) -> Task<Bool, Never>? {
        guard let draft = values[key], !sending.contains(key) else { return nil }
        let text = draft.text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return nil }
        sending.insert(key)
        return Task {
            defer { sending.remove(key) }
            let ok = await write(text)
            if ok, values[key]?.revision == draft.revision { values[key] = nil }
            return ok
        }
    }
}

/// The content of the host's trailing inspector or replacement pane. The host owns "All items" and the title bar.
@MainActor
public struct WorkItemInspector: View {
    @ObservedObject private var model: WorkScreenModel
    @ObservedObject private var drafts: WorkItemInspectorDrafts
    @ObservedObject private var preferences: WorkOutlinePreferences
    private let projectRoot: String?
    /// "Fold long lists" of the hub's Work settings: more than five children start folded behind their count.
    private let foldsLongLists: Bool
    private let openCommit: (String) -> Void
    private let openPullRequest: (String) -> Void
    @FocusState private var commentFocused: Bool
    @State private var choosingParent = false
    @State private var childType = "task"
    /// Under `WorkInspectorMetrics.twoUpWidth` the properties stand in one column.
    @State private var narrow = true
    private let externalLink: (String, URL) -> AnyView

    public init(model: WorkScreenModel, drafts: WorkItemInspectorDrafts, projectRoot: String?,
                foldsLongLists: Bool = true,
                openCommit: @escaping (String) -> Void,
                openPullRequest: @escaping (String) -> Void,
                externalLink: @escaping (String, URL) -> AnyView) {
        self.model = model
        self.drafts = drafts
        preferences = model.outlinePreferences
        self.projectRoot = projectRoot
        self.foldsLongLists = foldsLongLists
        self.openCommit = openCommit
        self.openPullRequest = openPullRequest
        self.externalLink = externalLink
    }

    public var body: some View {
        Group {
            if model.isMultiSelection {
                ScrollView { WorkSelectionSummary(model: model).scrollOverflowContent() }
                    .scrollOverflowHints()
            } else if let ref = model.itemRef {
                if let detail = model.itemDetail {
                    ScrollView {
                        contents(detail, ref: ref)
                            .padding(16)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .scrollOverflowContent()
                    }
                    .scrollOverflowHints()
                    .id(ref)
                } else if let failure = model.failure {
                    FailureInline(.unexpected(failure, outcome: "Could not read \(ref)", action: "Read the item"),
                                  form: .pane, identifier: "work.detail.failure") { model.reload() }
                } else if let preview = model.itemPreview, preview.id == ref {
                    ScrollView {
                        previewContents(preview, ref: ref)
                            .padding(16)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .scrollOverflowContent()
                    }
                    .scrollOverflowHints()
                    .id(ref)
                } else {
                    VStack(spacing: 10) {
                        ProgressView().controlSize(.small)
                        Text("Reading the item").font(.callout).foregroundStyle(.secondary)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .accessibilityIdentifier("work.detail.loading")
                }
            } else {
                EmptyState(symbol: "sidebar.trailing", text: "Select an item",
                           detail: "Its fields, tasks, references and history show here.")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .measuredWidth("work.inspector", narrowerThan: WorkInspectorMetrics.twoUpWidth, $narrow)
        .accessibilityIdentifier("work.item-inspector")
        // The pickers and the inline fields below read the sessions and keep half-typed edits through this.
        .workEditContext(model: model, drafts: drafts)
    }

    private func contents(_ detail: WorkItemDetail, ref: String) -> some View {
        LazyVStack(alignment: .leading, spacing: 14) {
            if let parent = model.parentRef {
                Button(action: model.returnToContainer) {
                    Label(model.title(for: parent) ?? "Back to container", systemImage: "chevron.left")
                        .font(.callout).lineLimit(1)
                }
                .buttonStyle(.genHoverPlain())
                .instantTooltip("Return to the container")
                .accessibilityLabel("Return to container")
                .accessibilityIdentifier("work.detail.container-back")
                .frameProbe("work.detail.container-back")
            }
            if !detail.ancestors.isEmpty { path(detail.ancestors) }
            itemHeading(detail.item, ref: ref, editsTags: true)
            if let previous = model.movedFrom {
                VStack(alignment: .leading, spacing: 6) {
                    Label("This item is no longer in \(previous)", systemImage: "arrow.right.circle")
                        .font(.callout).fixedSize(horizontal: false, vertical: true)
                    Button("Open it", action: model.openMovedItem)
                        .buttonStyle(.genHoverPlain())
                        .accessibilityIdentifier("work.detail.open-moved")
                }
            }
            if let failure = model.failure {
                FailureInline(.unexpected(failure, outcome: "Could not refresh this item", action: "Read the item"),
                              form: .compact, identifier: "work.detail.refresh-failure") { model.reload() }
            }
            actions(detail, ref: ref)
            WorkEventEndRow(model: model, detail: detail)
            WorkAgentStartSection(model: model, drafts: drafts, item: detail.item)
            let pairings = model.pairings(for: ref)
            if !pairings.isEmpty {
                section("Connections") {
                    WorkPairingActions(ref: ref, pairings: pairings, project: detail.item.project,
                                       pending: model.pending) { action in
                        Task { await model.perform(action) }
                    }
                }
            }
            let assigns = WorkRowValue.openStates.contains(detail.item.state) || detail.item.assignee != nil
            WorkItemProperties(item: detail.item, twoUp: !narrow, projectRoot: projectRoot,
                               assignee: assigns ? WorkAssigneeBlock(item: detail.item, pending: model.pending.contains(ref),
                                                                     write: { await model.write($0, undo: $1) }) : nil,
                               world: model.labelWorld, sessions: model.sessions, settings: model.webSettings,
                               showWorker: { model.showWorker($0) })
            if let body = nonempty(detail.item.body), body != detail.item.title {
                section("Description", identifier: "work.detail.description") {
                    WorkInspectorDocument { WorkInspectorMarkdown(text: body, identifier: "work.detail.description.more") }
                }
            }
            if let acceptance = nonempty(detail.item.acceptance) {
                section("Acceptance", identifier: "work.detail.acceptance") {
                    WorkInspectorDocument { WorkInspectorMarkdown(text: acceptance, identifier: "work.detail.acceptance.more") }
                }
            }
            if !detail.item.reminders.isEmpty {
                section("Reminders") {
                    VStack(alignment: .leading, spacing: 3) {
                        ForEach(Array(detail.item.reminders.enumerated()), id: \.offset) { _, reminder in
                            Text(verbatim: [WorkWaitWords.day(reminder.at, time: true), reminder.label]
                                .compactMap { $0 }.joined(separator: " · "))
                                .textSelection(.enabled)
                        }
                    }
                    .accessibilityIdentifier("work.detail.reminders")
                }
            }
            WorkItemWaits(item: detail.item, pending: model.pending.contains(ref),
                          write: { await model.write($0, undo: $1) },
                          readTriggers: { try await model.triggers(for: ref) },
                          externalLink: externalLink, showsEmpty: preferences.showsEmptySections, drafts: drafts,
                          reminder: { wait in
                              AnyView(WorkReminderSection(model: model, drafts: drafts, item: detail.item, wait: wait,
                                                          externalLink: externalLink).id(wait.who))
                          })
            // An epic's plan children show under Children; only a handoff holds tasks of its own.
            if detail.item.type == "handoff", let members = detail.members, !members.isEmpty {
                section("Tasks", count: members.count) {
                    ForEach(members) { member in
                        WorkInspectorMember(row: member, face: workerFace(member), openWorker: { model.showWorker($0) },
                                            select: { model.selectMember(member.ref) }).equatable()
                    }
                }
            }
            tree(detail, ref: ref)
            if !detail.refs.isEmpty {
                section("References", count: detail.refs.count) { references(detail.refs) }
            }
            if !detail.pointers.isEmpty {
                section("Attachments", count: detail.pointers.count, identifier: "work.detail.attachments") {
                    ForEach(detail.pointers) { pointer in attachmentRow(pointer) }
                }
            }
            if !detail.log.isEmpty {
                // No count: how many events an item has is nothing to act on.
                section("History", identifier: "work.detail.history") {
                    WorkInspectorHistory(events: detail.history, setting: model.webSettings.historyTime,
                                         sessions: model.sessions, title: { model.title(for: $0) })
                }
            }
            comment(ref: ref)
        }
        .font(.system(size: 12))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("work.detail.\(detail.item.id)")
    }

    /// The row's own fields while the item's read runs: the heading and the fields the row carries at once, the actions,
    /// description and history as a skeleton where they will be.
    private func previewContents(_ item: WorkItemDetail.Item, ref: String) -> some View {
        VStack(alignment: .leading, spacing: 20) {
            itemHeading(item, ref: ref)
            HStack(spacing: 10) {
                SkeletonBar(width: 70, height: 14, radius: 4)
                SkeletonBar(width: 90, height: 14, radius: 4)
                SkeletonBar(width: 60, height: 14, radius: 4)
            }
            .skeletonShimmer()
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("Reading the item")
            .accessibilityIdentifier("work.detail.loading")
            WorkItemProperties<EmptyView>(item: item, twoUp: !narrow, projectRoot: projectRoot, assignee: nil,
                                          world: model.labelWorld, sessions: model.sessions, settings: model.webSettings,
                                          showWorker: { model.showWorker($0) })
            VStack(alignment: .leading, spacing: 10) {
                SkeletonBar(width: 110, height: 11)
                SkeletonLines(count: 4, seed: 2)
            }
            .skeletonShimmer()
            .accessibilityHidden(true)
        }
        .font(.system(size: 12))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("work.detail.preview.\(ref)")
    }

    private func itemHeading(_ item: WorkItemDetail.Item, ref: String, editsTags: Bool = false) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .top, spacing: 9) {
                Image(systemName: WorkStateLook.symbol(item.state))
                    .font(.system(size: 19)).foregroundStyle(WorkStateLook.color(item.state))
                    .accessibilityHidden(true)
                Text(verbatim: item.title)
                    .font(.title3.weight(.semibold)).textSelection(.enabled)
                    .lineLimit(3).clipped()
                    .instantTooltip(item.title)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            if let origin = item.origin {
                VStack(alignment: .leading, spacing: 4) {
                    if let url = origin.link.flatMap(WorkWaitWords.webAddress) {
                        HStack(spacing: 4) {
                            Image(systemName: origin.symbol).foregroundStyle(KitPalette.dim).accessibilityHidden(true)
                            externalLink(origin.words, url)
                        }
                        .font(.system(size: 11)).instantTooltip(origin.tooltip)
                    } else {
                        WorkOriginLine(origin: origin)
                    }
                    if let quote = origin.quote {
                        Text(verbatim: quote).font(.system(size: 12)).foregroundStyle(.secondary).textSelection(.enabled)
                            .padding(.leading, 10)
                            .overlay(alignment: .leading) { Rectangle().fill(KitPalette.faint).frame(width: 2) }
                    }
                }
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("work.detail.origin")
            }
            // The type, state, severity and people are properties below; the line under the title names the item.
            WrapLayout(spacing: 8, lineSpacing: 6) {
                CopyChip(label: ref, value: ref, tooltip: "Copy item reference", what: "item reference")
                    .accessibilityIdentifier("work.detail.copyRef")
                if let project = item.project {
                    WorkLabelChip(kind: .project, value: project, world: model.labelWorld)
                        .frameProbe("work.detail.label.project")
                }
                if let revision = item.rev {
                    Text("Revision \(revision)").foregroundStyle(.secondary).monospacedDigit()
                }
            }
            .font(.system(size: 11))
            if editsTags, let detail = model.itemDetail, detail.item.id == ref {
                let tags = detail.item.tags ?? []
                WorkTagField(tags: tags, derived: tags.filter(WorkTagField.stateTags.contains),
                             disabled: model.pending.contains(ref), keyCap: cap(.tags),
                             options: { [project = item.project] in try await model.tagOptions($0, project: project) },
                             change: { [project = item.project] next in
                                 await model.writeTags(ref: ref, tags: next, project: project)
                             })
                    .sharing(model.tagWrites(for: ref))
                    .accessibilityIdentifier("work.detail.tags")
            } else if let tags = item.tags, !tags.isEmpty {
                Text(verbatim: tags.joined(separator: " · ")).font(.system(size: 11))
                    .foregroundStyle(.secondary).textSelection(.enabled)
            }
        }
    }

    private func actions(_ detail: WorkItemDetail, ref: String) -> some View {
        let state = detail.item.state
        let claimed = detail.item.worker?.isEmpty == false || state == "active"
        let pending = model.pending.contains(ref)
        let handoffs = model.snapshot?.openHandoffs.filter { handoff in
            handoff.ref != ref && !handoff.members.contains { $0.ref == ref }
        } ?? []
        return VStack(alignment: .leading, spacing: 6) {
            WrapLayout(spacing: 8, lineSpacing: 6) {
                if state == "spotted" {
                    action("Accept", symbol: "checkmark.circle", id: "accept", pending: pending) {
                        await model.write(.accept(ref: ref))
                    }
                }
                action("State…", symbol: "circle.dashed", id: "state", pending: pending, key: .state) {
                    model.press(.state)
                }
                if WorkItemKey.claim.isOffered(state: state, claimed: claimed) {
                    action("Claim", symbol: "person.crop.circle.badge.checkmark", id: "claim", pending: pending,
                           key: model.webSettings.claimsAtOnce ? .assign : nil) {
                        await model.write(.claim(ref: ref))
                    }
                }
                if detail.offersRelease {
                    action("Release", symbol: "person.crop.circle.badge.minus", id: "release", pending: pending) {
                        await model.write(.release(ref: ref))
                    }
                }
                if ["open", "active", "reopened"].contains(state) {
                    reason(.finish, ref: ref, title: detail.item.title, pending: pending)
                }
                if state == "fixed" {
                    action("Confirm", symbol: "checkmark.seal.fill", id: "confirm", pending: pending) {
                        await model.write(.confirm(refs: [ref]))
                    }
                    .instantTooltip("It is done: keep the agent's proof")
                    reason(.reject, ref: ref, title: detail.item.title, pending: pending)
                }
                if ["done", "dropped"].contains(state) {
                    reason(.reopen, ref: ref, title: detail.item.title, pending: pending)
                }
                if WorkItemKey.move.isOffered(state: state, claimed: claimed) {
                    // The store adds no fixed item to a handoff.
                    if detail.item.type != "handoff", state != "fixed", model.snapshot?.project == detail.item.project,
                       !handoffs.isEmpty {
                        MenuButton(items: {
                            handoffs.map { handoff in
                                .action("\(handoff.title) (\(handoff.ref))") {
                                    Task { await model.write(.addMember(ref: ref, handoff: handoff.ref)) }
                                }
                            }
                        }) { Label("Add to handoff", systemImage: "tray.and.arrow.down") }
                            .instantTooltip("Add this item to a handoff as one of its tasks")
                            .accessibilityLabel("Add to handoff")
                            .accessibilityIdentifier("work.detail.action.add-member")
                            .disabled(pending)
                    }
                    dueButton
                    moveButton(detail, ref: ref, pending: pending)
                    if detail.planParent != nil {
                        action("Remove parent", symbol: "arrow.turn.left.up", id: "remove-parent", pending: pending) {
                            await model.write(.move(ref: ref, parent: .noParent))
                        }
                        .instantTooltip("Put this item at the top of the plan tree")
                    }
                    // A handoff is cancelled through its own action; the store refuses Drop for it.
                    if detail.item.type != "handoff" { reason(.drop, ref: ref, title: detail.item.title, pending: pending) }
                }
            }
            if pending {
                HStack(spacing: 6) {
                    ProgressView().controlSize(.mini)
                    Text("Saving this item").foregroundStyle(.secondary)
                }
                .font(.system(size: 11)).accessibilityIdentifier("work.detail.saving")
            }
            if ["open", "active", "reopened"].contains(state), detail.claimsThroughHandoff {
                Text("Claiming or releasing applies to the handoff and its tasks.")
                    .font(.system(size: 11)).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    /// The cap of an action's key, while the keys are on.
    private func cap(_ key: WorkItemKey?) -> String? { preferences.verbKeys ? key?.cap : nil }

    private func action(_ title: String, symbol: String, id: String, pending: Bool, key: WorkItemKey? = nil,
                        write: @escaping @MainActor () async -> Bool) -> some View {
        Button { Task { await write() } } label: {
            HStack(spacing: 5) {
                Label(title, systemImage: symbol)
                if let cap = cap(key) { WorkKeyCap(cap) }
            }
        }
            .buttonStyle(.genHoverPlain())
            .disabled(pending)
            .accessibilityIdentifier("work.detail.action.\(id)")
    }

    /// The same button and the same draft as the item's row: a reason typed in one place is there in the other.
    private func reason(_ kind: WorkReasonButton.Kind, ref: String, title: String, pending: Bool) -> some View {
        let key = WorkItemInspectorDrafts.Key(ref: ref, purpose: kind.purpose)
        return WorkReasonButton(kind: kind, title: title, busy: pending, plain: true,
                                identifier: "work.detail.action.\(kind.purpose)", text: drafts.binding(key)) { value in
            await model.write(kind.action(ref: ref, text: value))
        }
        .id(key)
    }

    /// The items above this one, root first. Each step opens its item, and Back returns here.
    private func path(_ ancestors: [WorkRowValue]) -> some View {
        WrapLayout(spacing: 4, lineSpacing: 4) {
            ForEach(Array(ancestors.enumerated()), id: \.element.ref) { position, step in
                HStack(spacing: 4) {
                    if position > 0 {
                        Image(systemName: "chevron.right").font(.system(size: 9, weight: .semibold))
                            .foregroundStyle(.tertiary).accessibilityHidden(true)
                    }
                    Button { model.selectMember(step.ref) } label: {
                        Text(verbatim: step.title).lineLimit(1).truncationMode(.middle)
                    }
                    .buttonStyle(.genHoverPlain())
                    .instantTooltip("Open the \(WorkWords.type(step.type).lowercased()) “\(step.title)”")
                    .accessibilityLabel("Open \(step.title)")
                    .accessibilityIdentifier("work.detail.path.\(step.ref)")
                }
            }
        }
        .font(.callout)
        .foregroundStyle(.secondary)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Path")
        .accessibilityIdentifier("work.detail.path")
    }

    /// A row's worker as a session face; nil when the row has no worker.
    private func workerFace(_ row: WorkRowValue) -> WorkSessionFace? {
        guard let worker = row.worker, !worker.isEmpty else { return nil }
        return WorkSessionFace(actor: nil, label: worker, sessions: model.sessions)
    }

    /// "In the tree": the items above this one, the item itself and the items right below it, each a row that opens
    /// its item, and the field that adds a child.
    private func tree(_ detail: WorkItemDetail, ref: String) -> some View {
        let key = WorkItemInspectorDrafts.Key(ref: ref, purpose: "child")
        let text = drafts.binding(key)
        let pending = model.pending.contains(ref) || drafts.sending.contains(key)
        let open = !["done", "dropped"].contains(detail.item.state)
        var faces: [String: WorkSessionFace] = [:]
        for row in detail.ancestors + detail.children { faces[row.ref] = workerFace(row) }
        return WorkInspectorSection("In the tree", identifier: "work.detail.tree") {
            WorkInspectorTree(ancestors: detail.ancestors, item: detail.item, children: detail.children, faces: faces,
                              foldsLongLists: foldsLongLists, open: { model.selectMember($0) },
                              openWorker: { model.showWorker($0) })
            if open {
                HStack(spacing: 6) {
                    TextField("Title of a new child", text: text)
                        .textFieldStyle(.roundedBorder)
                        .onSubmit { addChild(key) }
                        .accessibilityLabel("Title of a new child")
                        .accessibilityIdentifier("work.detail.child.title")
                    MenuButton(items: {
                        WorkWords.types.map { type in
                            .action(WorkWords.type(type), checked: type == childType) { childType = type }
                        }
                    }) {
                        HStack(spacing: 3) {
                            Text(WorkWords.type(childType))
                            Image(systemName: "chevron.up.chevron.down").font(.system(size: 9))
                        }
                    }
                    .instantTooltip("The type of the new child")
                    .accessibilityLabel("Type of the new child")
                    .accessibilityValue(WorkWords.type(childType))
                    .accessibilityIdentifier("work.detail.child.type")
                    Button { addChild(key) } label: { Label("Add", systemImage: "plus") }
                        .buttonStyle(.genHoverPlain())
                        .disabled(pending || text.wrappedValue.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                        .instantTooltip("Add the child below this item")
                        .accessibilityIdentifier("work.detail.child.add")
                }
            }
        } accessory: {
            if let rollup = detail.rollup, rollup.total > 0 {
                Text("\(rollup.open) of \(rollup.total) open below")
                    .foregroundStyle(.secondary).monospacedDigit()
                    .instantTooltip("Open on every level below this item: \(rollup.open) of \(rollup.total)")
                    .accessibilityLabel("Open on every level below: \(rollup.open) of \(rollup.total)")
                    .accessibilityIdentifier("work.detail.rollup")
            }
        }
    }

    private func addChild(_ key: WorkItemInspectorDrafts.Key) {
        guard !model.pending.contains(key.ref) else { return }
        let type = childType
        drafts.submit(key) { title in await model.write(.addChild(parent: key.ref, title: title, type: type)) }
    }

    private var dueButton: some View {
        Button { model.press(.due) } label: {
            HStack(spacing: 5) {
                Label("Due…", systemImage: "calendar")
                if let cap = cap(.due) { WorkKeyCap(cap) }
            }
        }
            .buttonStyle(.genHoverPlain())
            .accessibilityLabel("Due…")
            .accessibilityIdentifier("work.detail.action.due")
    }

    /// "Move to": a chooser of the open items of every project. It never offers the item or an item below it.
    private func moveButton(_ detail: WorkItemDetail, ref: String, pending: Bool) -> some View {
        Button { choosingParent = true } label: {
            HStack(spacing: 5) {
                Label("Move to…", systemImage: "arrow.turn.down.right")
                if let cap = cap(.move) { WorkKeyCap(cap) }
            }
        }
            .buttonStyle(.genHoverPlain())
            .accessibilityLabel("Move to…")
            .onChange(of: model.verbRequest) { _, request in
                if request?.ref == ref { choosingParent.toggle() }
            }
            .disabled(pending)
            .instantTooltip("Put this item below another item")
            .accessibilityIdentifier("work.detail.action.move")
            .popover(isPresented: $choosingParent, arrowEdge: .bottom) {
                WorkMovePicker(targets: model.moveTargets(for: ref), project: detail.item.project ?? model.project,
                               current: detail.planParent,
                               search: { try await model.searchMoveTargets(for: ref, query: $0) }) { target in
                    choosingParent = false
                    Task { await model.write(.move(ref: ref, parent: .under(target))) }
                } cancel: {
                    choosingParent = false
                }
            }
    }

    private func references(_ refs: [WorkItemDetail.Ref]) -> some View {
        let groups = Dictionary(grouping: refs, by: { WorkWords.ref(kind: $0.kind, outgoing: $0.outgoing) })
        return VStack(alignment: .leading, spacing: 12) {
            ForEach(groups.keys.sorted(), id: \.self) { kind in
                VStack(alignment: .leading, spacing: 3) {
                    Text(kind).font(.system(size: 11, weight: .medium)).foregroundStyle(.secondary)
                    ForEach(groups[kind] ?? []) { reference in
                        VStack(alignment: .leading, spacing: 3) {
                            Text(verbatim: model.title(for: reference.other) ?? reference.other)
                                .frame(maxWidth: .infinity, alignment: .leading)
                            if model.title(for: reference.other) != nil {
                                Text(verbatim: reference.other).font(.system(size: 11, design: .monospaced))
                                    .foregroundStyle(.secondary)
                            }
                            if reference.byActor != nil || reference.byTitle?.isEmpty == false {
                                HStack(spacing: 4) {
                                    Text("Linked by")
                                    WorkSessionName(face: WorkSessionFace(actor: reference.byActor, label: reference.byTitle,
                                                                          sessions: model.sessions))
                                }
                                .font(.system(size: 11)).foregroundStyle(.secondary)
                            }
                        }
                        .padding(.vertical, 4).contentShape(Rectangle())
                        .rowButton(cornerRadius: 4) { model.select(reference.other) }
                        .accessibilityIdentifier("work.detail.reference.\(reference.id)")
                        .liveRow(selected: false)
                    }
                }
            }
        }
    }

    /// One attachment: its name first (the name somebody gave it, else the file's name, else the link's host and
    /// path), which opens it; then its kind; the whole target in the tooltip, and a button that copies it.
    private func attachmentRow(_ pointer: WorkItemDetail.Pointer) -> some View {
        let name = WorkAttachmentWords.name(pointer)
        let kind = WorkWords.pointer(pointer.kind)
        return HStack(alignment: .firstTextBaseline, spacing: 8) {
            attachmentTarget(pointer, name: name)
                .lineLimit(1)
                .truncationMode(.middle)
                .layoutPriority(1)
            Text(kind).font(.system(size: 11)).foregroundStyle(.secondary).lineLimit(1).fixedSize()
            Spacer(minLength: 0)
            IconButton(systemName: "doc.on.doc", tooltip: "Copy the \(kind.lowercased()): \(pointer.target)") {
                Clipboard.copy(pointer.target, what: kind.lowercased())
            }
            .accessibilityIdentifier("work.detail.attachment.copy.\(pointer.id)")
        }
        .padding(.vertical, 1)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("work.detail.attachment.\(pointer.id)")
        .liveRow(selected: false)
    }

    @ViewBuilder private func attachmentTarget(_ pointer: WorkItemDetail.Pointer, name: String) -> some View {
        let tooltip = "\(WorkWords.pointer(pointer.kind)): \(pointer.target)"
        if pointer.kind == "commit" {
            Button { openCommit(pointer.target) } label: {
                Label(name, systemImage: "point.3.connected.trianglepath.dotted")
                    .font(.system(size: 12, design: pointer.label == nil ? .monospaced : .default))
            }
            .buttonStyle(.genHoverPlain())
            .instantTooltip("Open commit \(pointer.target)")
            .accessibilityIdentifier("work.detail.commit.\(pointer.target)")
        } else if pointer.kind == "file" {
            WorkInspectorPath(value: pointer.target, root: projectRoot, title: name)
                .instantTooltip(tooltip)
        } else if ["pr", "url"].contains(pointer.kind), let url = URL(string: pointer.target),
                  ["https", "http"].contains(url.scheme?.lowercased() ?? ""), url.host != nil {
            externalLink(name, url)
                .instantTooltip(tooltip)
                .accessibilityIdentifier("work.detail.link.\(pointer.id)")
        } else if pointer.kind == "pr",
                  pointer.target.range(of: #"^[^\s#!]+/[^\s/#!]+[#!][1-9][0-9]*$"#,
                                       options: .regularExpression) != nil {
            Button { openPullRequest(pointer.target) } label: {
                Label(name, systemImage: "arrow.triangle.pull")
            }
            .buttonStyle(.genHoverPlain())
            .instantTooltip("Open pull request \(pointer.target)")
            .accessibilityIdentifier("work.detail.pr.\(pointer.target)")
        } else {
            Text(verbatim: name).textSelection(.enabled).instantTooltip(tooltip)
        }
    }

    private func comment(ref: String) -> some View {
        let key = WorkItemInspectorDrafts.Key(ref: ref, purpose: "comment")
        let text = drafts.binding(key)
        let pending = model.pending.contains(ref) || drafts.sending.contains(key)
        return section("Comment") {
            TextField("Add a comment", text: text, axis: .vertical)
                .focused($commentFocused)
                .textFieldStyle(.roundedBorder).lineLimit(2...6)
                .accessibilityLabel("Comment")
                .accessibilityIdentifier("work.detail.comment")
            HStack(spacing: 8) {
                Text("Return adds a line. ⌘Return sends.").font(.system(size: 11)).foregroundStyle(.secondary)
                Spacer(minLength: 0)
                Button { sendComment(key) } label: { Label("Comment", systemImage: "paperplane") }
                    .buttonStyle(.genHoverPlain())
                    .keyboardShortcut(commentFocused ? KeyboardShortcut(.return, modifiers: .command) : nil)
                    .instantTooltip("Add comment (⌘Return)")
                    .disabled(pending || text.wrappedValue.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    .accessibilityIdentifier("work.detail.comment.send")
            }
        }
    }

    private func sendComment(_ key: WorkItemInspectorDrafts.Key) {
        guard !model.pending.contains(key.ref) else { return }
        drafts.submit(key) { text in await model.write(.comment(ref: key.ref, text: text)) }
    }

    private func section<Content: View>(_ title: String, count: Int = 0, identifier: String? = nil,
                                        @ViewBuilder content: () -> Content) -> some View {
        WorkInspectorSection(title, count: count, identifier: identifier, content: content)
    }

    private func nonempty(_ value: String?) -> String? {
        value.flatMap { $0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : $0 }
    }
}

/// The chooser of "Move to": the open items read on screen at once, and the open items of every project through the
/// service once the typing pauses. Up and Down move the highlight, Return picks it, Esc closes.
struct WorkMovePicker: View {
    var heading = "Move below"
    /// The line under the list; nil for none.
    var note: String? = "The item and the items below it are not in the list."
    let targets: [WorkMoveTarget]
    /// The item's own project: its rows come first, and a row of another project names its project.
    let project: String?
    let current: String?
    let search: @MainActor (String) async throws -> [WorkMoveTarget]
    let pick: (String) -> Void
    let cancel: () -> Void
    @State private var query = ""
    @State private var highlighted: String?
    @State private var found: Found?
    @State private var searching = false
    @State private var searchFailure: String?
    @State private var attempt = 0
    @FocusState private var focused: Bool

    /// What the service found for one query.
    private struct Found {
        let query: String
        let rows: [WorkMoveTarget]
    }

    private var text: String { query.trimmingCharacters(in: .whitespacesAndNewlines) }

    private var shown: [WorkMoveTarget] {
        let filter = WorkFilter(text: query, states: [])
        let matches = { (target: WorkMoveTarget) in
            filter.matches(.init(ref: target.ref, title: target.title, type: target.type, state: target.state,
                                 text: target.path))
        }
        // Rows found for an older query stay while they still match, until the answer for the new one replaces them.
        let remote = found.map { $0.query == text ? $0.rows : $0.rows.filter(matches) } ?? []
        return WorkMoveTarget.merged(targets.filter(matches), remote, project: project)
    }

    var body: some View {
        let rows = shown
        VStack(alignment: .leading, spacing: 8) {
            Text(heading).font(.system(size: 12, weight: .semibold)).accessibilityAddTraits(.isHeader)
            TextField("Find an item", text: $query)
                .textFieldStyle(.roundedBorder)
                .focused($focused)
                .onSubmit { submit() }
                .onKeyPress(.upArrow, phases: [.down, .repeat]) { _ in step(-1, in: rows) }
                .onKeyPress(.downArrow, phases: [.down, .repeat]) { _ in step(1, in: rows) }
                .onKeyPress(.escape) {
                    cancel()
                    return .handled
                }
                .accessibilityLabel("Find an item to move below")
                .accessibilityIdentifier("work.move.find")
            if rows.isEmpty {
                Text(emptyText).font(.system(size: 12)).foregroundStyle(.secondary)
            } else {
                ScrollViewReader { proxy in
                    FittedScroll(maxHeight: 320) {
                        LazyVStack(alignment: .leading, spacing: 2) {
                            ForEach(rows) { row($0) }
                        }
                    }
                    .onChange(of: highlighted) { _, ref in
                        guard let ref else { return }
                        proxy.scrollTo(ref)
                        // The keyboard stays in the search field, so VoiceOver hears of the row Return will pick.
                        if let target = rows.first(where: { $0.ref == ref }) {
                            AccessibilityNotification.Announcement(target.title).post()
                        }
                    }
                }
            }
            searchState
            if let note {
                Text(note).font(.system(size: 11)).foregroundStyle(.secondary)
            }
        }
        .padding(12)
        .frame(width: 340)
        .onAppear { focused = true }
        .onChange(of: query) { highlighted = nil }
        .task(id: "\(attempt):\(text)") { await runSearch() }
        .accessibilityIdentifier("work.move.picker")
    }

    private var emptyText: String {
        if text.isEmpty { return "No other open item is read yet." }
        return searching || searchFailure != nil ? "No item read so far matches." : "No open item matches in any project."
    }

    /// The search of every project: its progress, its failure with Retry, or the hint to type.
    @ViewBuilder private var searchState: some View {
        if searching {
            HStack(spacing: 6) {
                ProgressView().controlSize(.small)
                Text("Searching every project…")
            }
            .font(.system(size: 11)).foregroundStyle(.secondary)
            .accessibilityElement(children: .combine)
        } else if let searchFailure {
            FailureInline(.unexpected(searchFailure, outcome: "Could not search every project",
                                      action: "Search every project", area: "work"),
                          form: .compact, identifier: "work.move.search-failure") { attempt += 1 }
        } else if text.isEmpty {
            Text("Type to search every project.").font(.system(size: 11)).foregroundStyle(.secondary)
        }
    }

    /// Searches every project once the typing pauses for a quarter second; a new keystroke cancels the older search.
    private func runSearch() async {
        let text = self.text
        searchFailure = nil
        guard !text.isEmpty else {
            found = nil
            searching = false
            return
        }
        searching = true
        do {
            try await Task.sleep(for: .milliseconds(250))
            let rows = try await search(text)
            guard !Task.isCancelled else { return }
            found = Found(query: text, rows: rows)
        } catch {
            guard !Task.isCancelled else { return }
            searchFailure = error.localizedDescription
        }
        searching = false
    }

    private func row(_ target: WorkMoveTarget) -> some View {
        let isCurrent = target.ref == current
        let type = WorkWords.type(target.type)
        let path = target.path.joined(separator: " › ")
        let elsewhere = target.project.flatMap { $0 == project ? nil : $0 }
        return HStack(spacing: 8) {
            Image(systemName: WorkStateLook.symbol(target.state)).foregroundStyle(WorkStateLook.color(target.state))
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: target.title).lineLimit(1)
                Text(verbatim: [type, elsewhere, path.isEmpty ? nil : "in \(path)"].compactMap { $0 }
                    .joined(separator: " · "))
                    .font(.system(size: 11)).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
            }
            Spacer(minLength: 0)
            if isCurrent {
                Text("Parent now").font(.system(size: 11)).foregroundStyle(.secondary)
            }
        }
        .padding(.vertical, 3).padding(.horizontal, 6)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: 5, style: .continuous)
            .fill(highlighted == target.ref ? Color.accentColor.opacity(0.15) : Color.clear))
        .contentShape(Rectangle())
        .rowButton(cornerRadius: 5) { choose(target.ref) }
        .accessibilityLabel(target.title)
        .accessibilityValue([isCurrent ? "Parent now" : type, elsewhere.map { "project \($0)" }].compactMap { $0 }
            .joined(separator: ", "))
        .accessibilityAddTraits(highlighted == target.ref ? .isSelected : [])
        .accessibilityIdentifier("work.move.target.\(target.ref)")
        .id(target.ref)
    }

    /// Return picks the highlighted row, else the first. A highlight the newer results dropped picks nothing.
    private func submit() {
        // Read at the key press: the field can hold the closure of an older body, with the rows of that body.
        let rows = shown
        if let highlighted, !rows.contains(where: { $0.ref == highlighted }) {
            self.highlighted = nil
            return
        }
        choose(Self.returnTarget(highlighted: highlighted, in: rows))
    }

    static func returnTarget(highlighted: String?, in rows: [WorkMoveTarget]) -> String? {
        guard let highlighted else { return rows.first?.ref }
        return rows.contains { $0.ref == highlighted } ? highlighted : nil
    }

    private func choose(_ ref: String?) {
        guard let ref else { return }
        if ref == current { cancel() } else { pick(ref) }
    }

    private func step(_ delta: Int, in rows: [WorkMoveTarget]) -> KeyPress.Result {
        guard !rows.isEmpty else { return .ignored }
        let index = highlighted.flatMap { ref in rows.firstIndex { $0.ref == ref } }
        let next = index.map { min(max(0, $0 + delta), rows.count - 1) } ?? (delta > 0 ? 0 : rows.count - 1)
        highlighted = rows[next].ref
        return .handled
    }
}

/// A row of an item the inspector names (a task, a child, an item above): its state, title, ref and state words, a
/// level of indent in the tree, and its worker by name beside it. The row opens the item; the worker's name, outside
/// the row's own button, shows the list filtered to that worker.
private struct WorkInspectorMember: View, Equatable {
    let row: WorkRowValue
    var depth = 0
    var face: WorkSessionFace?
    var openWorker: ((String) -> Void)?
    let select: () -> Void
    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.row == rhs.row && lhs.depth == rhs.depth && lhs.face == rhs.face
            && (lhs.openWorker == nil) == (rhs.openWorker == nil)
    }

    var body: some View {
        HStack(alignment: .top, spacing: 6) {
            HStack(alignment: .top, spacing: 8) {
                Image(systemName: WorkStateLook.symbol(row.state)).foregroundStyle(WorkStateLook.color(row.state))
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 3) {
                    Text(verbatim: row.title).fixedSize(horizontal: false, vertical: true)
                    Text(verbatim: [row.slot ?? row.ref, WorkWords.state(row.state)].joined(separator: " · "))
                        .font(.system(size: 11)).foregroundStyle(.secondary)
                }
                Spacer(minLength: 0)
            }
            .frame(maxWidth: .infinity, minHeight: 28, alignment: .leading)
            .padding(.vertical, 4).contentShape(Rectangle())
            .rowButton(cornerRadius: 4, select)
            .accessibilityLabel(row.title)
            .accessibilityValue(WorkWords.state(row.state))
            .accessibilityIdentifier("work.detail.member.\(row.ref)")
            .frameProbe("work.detail.member.\(row.ref)")
            if let face {
                WorkSessionName(face: face, onOpen: openWorker.map { show in { show(face.sessionId ?? face.label) } })
                    .font(.system(size: 11))
                    .foregroundStyle(.secondary)
                    .frame(maxWidth: 150, alignment: .trailing)
                    .padding(.top, 5)
                    .accessibilityIdentifier("work.detail.member.worker.\(row.ref)")
            }
        }
        .padding(.leading, WorkInspectorTree.indent(depth))
        .liveRow(selected: false)
    }
}

/// The item's place in the plan tree: the items above it, root first, each a level deeper; the item itself, marked;
/// and the items right below it, a level deeper still. With "Fold long lists" on, more than five children start
/// folded behind their count. A child is listed here once: there is no second list of children.
struct WorkInspectorTree: View {
    let ancestors: [WorkRowValue]
    let item: WorkItemDetail.Item
    let children: [WorkRowValue]
    /// Each row's worker by its ref.
    let faces: [String: WorkSessionFace]
    let foldsLongLists: Bool
    let open: (String) -> Void
    let openWorker: (String) -> Void
    @State private var childrenShown = false

    /// More children than this fold behind their count.
    static let foldAbove = 5

    static func folds(_ count: Int, preference: Bool) -> Bool { preference && count > foldAbove }

    /// A level of the tree is 14 pt; past six levels the rows stop moving right.
    static func indent(_ depth: Int) -> CGFloat { CGFloat(min(max(depth, 0), 6)) * 14 }

    var body: some View {
        let depth = ancestors.count
        VStack(alignment: .leading, spacing: 2) {
            ForEach(Array(ancestors.enumerated()), id: \.element.ref) { level, row in
                member(row, depth: level)
            }
            if !ancestors.isEmpty || !children.isEmpty {
                current.padding(.leading, Self.indent(depth))
            }
            if children.isEmpty {
                Text("No item is planned below this one.").font(.system(size: 11)).foregroundStyle(.secondary)
                    .padding(.leading, Self.indent(ancestors.isEmpty ? 0 : depth + 1))
            } else if Self.folds(children.count, preference: foldsLongLists) {
                GenDisclosure(isExpanded: $childrenShown, identifier: "work.detail.children.more",
                              accessibilityTitle: "Children") {
                    VStack(alignment: .leading, spacing: 2) {
                        ForEach(children) { member($0, depth: 0) }
                    }
                } label: {
                    Text(Plural.count(children.count, "child", "children")).font(.callout)
                }
                .padding(.leading, Self.indent(depth + 1))
            } else {
                ForEach(children) { member($0, depth: depth + 1) }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("work.detail.tree.rows")
    }

    private func member(_ row: WorkRowValue, depth: Int) -> some View {
        WorkInspectorMember(row: row, depth: depth, face: faces[row.ref], openWorker: openWorker,
                            select: { open(row.ref) }).equatable()
    }

    /// The item itself: drawn as the row it is, marked, and not a button.
    private var current: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Image(systemName: WorkStateLook.symbol(item.state)).foregroundStyle(WorkStateLook.color(item.state))
                .accessibilityHidden(true)
            Text(verbatim: item.title).fontWeight(.semibold).lineLimit(2)
            Text("This item").font(.system(size: 11)).foregroundStyle(.secondary).fixedSize()
            Spacer(minLength: 0)
        }
        .frame(minHeight: 28)
        .background(RoundedRectangle(cornerRadius: 4, style: .continuous).fill(Color.primary.opacity(0.06))
            .padding(.horizontal, -4))
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("work.detail.tree.self")
    }
}

/// What an attachment row calls its thing.
enum WorkAttachmentWords {
    /// The name somebody gave it, else the file's name, else a link's host and path, else a commit's short hash.
    static func name(_ pointer: WorkItemDetail.Pointer) -> String {
        if let label = pointer.label?.trimmingCharacters(in: .whitespacesAndNewlines), !label.isEmpty { return label }
        if let file = pointer.meta["filename"]?.trimmingCharacters(in: .whitespacesAndNewlines), !file.isEmpty {
            return file
        }
        let target = pointer.target.trimmingCharacters(in: .whitespacesAndNewlines)
        switch pointer.kind {
        case "file":
            let name = target.split(separator: "/").last.map(String.init) ?? target
            return name.isEmpty ? target : name
        case "url", "pr":
            guard let url = URL(string: target), let host = url.host, !host.isEmpty else { return target }
            let path = url.path == "/" ? "" : url.path
            return host.replacingOccurrences(of: "www.", with: "", options: .anchored) + path
        case "commit":
            return String(target.prefix(10))
        default:
            return target
        }
    }
}

/// One local day of an item's history, its events newest first.
struct WorkHistoryDay: Identifiable, Equatable {
    /// The day's local midnight.
    let day: Date
    var events: [WorkItemDetail.Event]
    var id: Date { day }

    /// Events already newest first, cut into local days in that order.
    static func group(_ events: [WorkItemDetail.Event], calendar: Calendar) -> [WorkHistoryDay] {
        var days: [WorkHistoryDay] = []
        for event in events {
            let day = calendar.startOfDay(for: event.ts)
            if days.last?.day == day {
                days[days.count - 1].events.append(event)
            } else {
                days.append(WorkHistoryDay(day: day, events: [event]))
            }
        }
        return days
    }

    /// The exact moment of an event and how long ago it was: "Wednesday 9 December 2026, 17:48 (5 min ago)". Past two
    /// weeks the day says it all.
    /// `withAge` false leaves the age out: a tooltip that is drawn again only at midnight would keep "5 min ago" all day.
    static func exact(_ date: Date, now: Date, calendar: Calendar, withAge: Bool = true) -> String {
        let parts = calendar.dateComponents([.weekday, .day, .month, .year], from: date)
        let day = "\(WorkDateWords.weekdays[(parts.weekday ?? 1) - 1]) \(parts.day ?? 0) "
            + "\(WorkDateWords.monthNames[(parts.month ?? 1) - 1]) \(parts.year ?? 0)"
        let moment = "\(day), \(WorkDateWords.clock(date, calendar: calendar))"
        guard withAge, WorkDateWords.distance(date, isDay: false, now: now, calendar: calendar) != nil else { return moment }
        return "\(moment) (\(WorkDateWords.relative(date, isDay: false, now: now, calendar: calendar)))"
    }
}

/// An item's history, newest first, under one heading per local day ("Wednesday 9 December (9. 12.)"); a row's time
/// follows the web's activity time setting (the day and the clock, the clock, or how long ago), with the exact moment
/// in its tooltip. Thirty rows show; the rest wait behind "Show all history".
private struct WorkInspectorHistory: View {
    let events: [WorkItemDetail.Event]
    let setting: WorkHistoryTime
    let sessions: [WorkSessionValue]
    /// An item's title by its ref, for the other item of a link.
    let title: (String) -> String?
    @State private var expanded = false

    static let shownRows = 30

    var body: some View {
        let sorted = events.sorted { $0.ts == $1.ts ? $0.seq > $1.seq : $0.ts > $1.ts }
        let shown = Array(sorted.prefix(Self.shownRows))
        let rest = Array(sorted.dropFirst(Self.shownRows))
        VStack(alignment: .leading, spacing: 14) {
            days(WorkHistoryDay.group(shown, calendar: .work), continuing: nil)
            if !rest.isEmpty {
                GenDisclosure(isExpanded: $expanded, identifier: "work.detail.history.more", accessibilityTitle: "All history") {
                    VStack(alignment: .leading, spacing: 14) {
                        days(WorkHistoryDay.group(rest, calendar: .work), continuing: shown.last?.ts)
                    }
                } label: { Text(expanded ? "Show less" : "Show all history (\(events.count))").font(.callout) }
            }
        }
    }

    /// The days of one part of the history. A day that goes on from the part above keeps the heading it has there.
    private func days(_ groups: [WorkHistoryDay], continuing: Date?) -> some View {
        ForEach(groups) { group in
            VStack(alignment: .leading, spacing: 10) {
                if continuing.map({ Calendar.work.isDate($0, inSameDayAs: group.day) }) != true {
                    WorkHistoryHeading(day: group.day)
                }
                ForEach(group.events) { event in
                    WorkInspectorEvent(event: event,
                                       face: WorkSessionFace(actor: event.byActor, label: event.actor, sessions: sessions),
                                       subject: event.subject.map { title($0).map { "“\($0)”" } ?? $0 },
                                       setting: setting)
                        .equatable()
                }
            }
        }
    }
}

/// A day's heading in the history; it reads "Today" and "Yesterday" by the clock of the moment, and changes at midnight.
private struct WorkHistoryHeading: View {
    let day: Date

    var body: some View {
        TimelineView(WorkTimeSchedule(minutely: false)) { context in
            Text(verbatim: WorkDateWords.dayHeading(day, now: context.date, calendar: .work))
        }
        .font(.system(size: 11, weight: .semibold))
        .foregroundStyle(.secondary)
        .accessibilityAddTraits(.isHeader)
        .accessibilityIdentifier("work.detail.history.day")
        .frameProbe("work.detail.history.day.\(Int(day.timeIntervalSince1970))")
    }
}

private struct WorkInspectorEvent: View, Equatable {
    let event: WorkItemDetail.Event
    let face: WorkSessionFace
    /// The other item of a link, by its title when the screen knows it, else by its ref.
    let subject: String?
    let setting: WorkHistoryTime

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                // The name and what it did on one line when they fit, else what it did wraps under the name.
                ViewThatFits(in: .horizontal) {
                    HStack(alignment: .firstTextBaseline, spacing: 4) {
                        name
                        sentence.lineLimit(1)
                    }
                    VStack(alignment: .leading, spacing: 2) {
                        name
                        sentence.fixedSize(horizontal: false, vertical: true)
                    }
                }
                Spacer(minLength: 8)
                WorkHistoryClock(date: event.ts, setting: setting)
            }
            if let summary = event.summary, !summary.isEmpty {
                words(summary).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
            }
        }
        .accessibilityElement(children: .combine)
        .liveRow(selected: false)
    }

    private func words(_ summary: String) -> Text {
        event.summaryIsProof
            ? Text(MarkdownContentView.inline(summary, codeBackground: Color.primary.opacity(0.08)))
            : Text(verbatim: summary)
    }

    private var name: some View {
        WorkSessionName(face: face).fontWeight(.medium)
    }

    private var sentence: some View {
        Text(verbatim: [event.action, subject].compactMap { $0 }.joined(separator: " ")).textSelection(.enabled)
    }
}

/// A history row's time by the setting; every row sits under its day's heading. It keeps its own clock: each minute
/// while it counts minutes, else at midnight.
private struct WorkHistoryClock: View {
    let date: Date
    let setting: WorkHistoryTime

    var body: some View {
        let minutely = setting == .relative && Calendar.work.isDateInToday(date)
        TimelineView(WorkTimeSchedule(minutely: minutely)) { context in
            Text(verbatim: WorkDateWords.historyTime(date, setting: setting, underHeading: true, now: context.date,
                                                     calendar: .work))
                .monospacedDigit()
                .lineLimit(1)
                .fixedSize()
                // An age in minutes or hours is right only while the clock counts minutes; an age in days holds until
                // midnight, when the clock draws again.
                .instantTooltip(WorkHistoryDay.exact(date, now: context.date, calendar: .work,
                                                     withAge: minutely || !Calendar.work.isDate(date, inSameDayAs: context.date)))
        }
        .font(.system(size: 11))
        .foregroundStyle(.secondary)
    }
}

/// An item's own markdown at the inspector's document size (`TranscriptMarkdownStyle.workDocument`): twenty-odd lines,
/// then "Show all".
private struct WorkInspectorMarkdown: View {
    let text: String
    /// The identifier of its "Show all".
    let identifier: String
    @State private var expanded = false
    @State private var height: CGFloat = 0
    private let previewHeight: CGFloat = 340 // Twenty 14 pt lines with 3 pt leading.

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if !expanded {
                markdown.fixedSize(horizontal: false, vertical: true)
                    .background(GeometryReader { proxy in
                        Color.clear.preference(key: WorkInspectorMarkdownHeight.self, value: proxy.size.height)
                    })
                    .frame(maxHeight: previewHeight, alignment: .top).clipped()
            }
            if height > previewHeight || expanded {
                GenDisclosure(isExpanded: $expanded, identifier: identifier,
                              accessibilityTitle: "All of the text") {
                    markdown
                } label: { Text(expanded ? "Show less" : "Show all").font(.callout) }
            }
        }
        .onPreferenceChange(WorkInspectorMarkdownHeight.self) { if $0 > 0 { height = $0 } }
    }

    @ViewBuilder private var markdown: some View {
        if let rendered = GenesisKit.host?.transcriptMarkdown(text, style: .workDocument) {
            rendered
        } else {
            // A host with no renderer: the kit's blocks, so a heading never shows its "##".
            KitMarkdownBlocksView(blocks: KitMarkdown.blocks(text), headingSizes: [12.5, 12, 12])
        }
    }
}

private struct WorkInspectorMarkdownHeight: PreferenceKey {
    static var defaultValue: CGFloat = 0
    static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) { value = max(value, nextValue()) }
}

/// File existence and symlink resolution happen in a task, never during a view-body read.
struct WorkInspectorPath: View {
    let value: String
    let root: String?
    /// The words it shows; nil shows the path as it is.
    var title: String?
    @State private var resolved: WorkInspectorResolvedPath?
    private var request: String { (root ?? "") + "\n" + value }

    var body: some View {
        Group {
            if let resolved, resolved.request == request {
                PathLabel(path: resolved.path, showIcons: false, line: resolved.line, title: title ?? value)
                    .accessibilityIdentifier("work.detail.path.\(value)")
            } else {
                Text(verbatim: title ?? value).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
            }
        }
        .task(id: request) {
            let value = value, root = root, request = request
            let result = await Task.detached(priority: .utility) {
                WorkInspectorResolvedPath.resolve(value, root: root, request: request)
            }.value
            guard !Task.isCancelled else { return }
            resolved = result
        }
    }
}

private struct WorkInspectorResolvedPath: Sendable {
    var request: String
    var path: String
    var line: Int?

    static func resolve(_ raw: String, root: String?, request: String) -> Self? {
        guard let root, !root.isEmpty, !raw.contains("\n") else { return nil }
        var value = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        var line: Int?
        if let colon = value.lastIndex(of: ":"), let number = Int(value[value.index(after: colon)...]), number > 0 {
            line = number
            value = String(value[..<colon])
            // path:line:column is accepted, and PathLabel opens its line.
            if let second = value.lastIndex(of: ":"), let number = Int(value[value.index(after: second)...]), number > 0 {
                line = number
                value = String(value[..<second])
            }
        }
        let base = URL(fileURLWithPath: root, isDirectory: true).standardizedFileURL.resolvingSymlinksInPath()
        let file = value.hasPrefix("/") ? URL(fileURLWithPath: value) : base.appendingPathComponent(value)
        let canonical = file.standardizedFileURL.resolvingSymlinksInPath()
        let prefix = base.path == "/" ? "/" : base.path + "/"
        guard canonical.path == base.path || canonical.path.hasPrefix(prefix),
              FileManager.default.fileExists(atPath: canonical.path) else { return nil }
        return Self(request: request, path: canonical.path, line: line)
    }
}
