import SwiftUI

struct WidgetActivityIndicator: View {
    let status: AgentWidgetStatus
    let animate: Bool

    var body: some View {
        if status == .working {
            SpinningArc(color: status.color, lineWidth: 1.7, period: 1.65, spinning: animate)
                .frame(width: 9, height: 9)
        } else {
            Circle().fill(status.color).frame(width: 6, height: 6)
                .shadow(color: status == .waiting ? status.color.opacity(0.35) : .clear, radius: 4)
        }
    }
}

private struct WidgetActivityRingLayout: Layout {
    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let text = subviews.first?.sizeThatFits(.unspecified) ?? .zero
        let diameter = max(28, max(text.width, text.height) + 10)
        return CGSize(width: diameter, height: diameter)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        subviews.first?.place(at: CGPoint(x: bounds.midX, y: bounds.midY), anchor: .center, proposal: .unspecified)
    }
}

struct WidgetSessionActivity: View {
    let status: AgentWidgetStatus
    let count: Int
    let needsAnswer: Bool
    let animate: Bool
    var complete = true
    /// Grows with each arrival in this session; the count bumps once per arrival.
    var pulse = 0

    var body: some View {
        Group {
            if count > 0, status == .working {
                WidgetActivityRingLayout {
                    Text(verbatim: count > 99 ? "99+" : String(count) + (complete ? "" : "+"))
                        .font(.system(size: 11, weight: .semibold, design: .rounded))
                        .monospacedDigit().foregroundStyle(needsAnswer ? Color.orange : status.color)
                }.overlay {
                    SpinningArc(color: status.color, lineWidth: 1.7, spinning: animate)
                        .allowsHitTesting(false)
                }
            } else if count > 0 {
                WidgetInboxCount(count: count, needsAnswer: needsAnswer, pulse: pulse, reduceMotion: !animate,
                    complete: complete)
            } else if status == .working {
                SpinningArc(color: status.color, lineWidth: 1.7, spinning: animate)
                    .frame(width: 14, height: 14).padding(5)
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(status.label + ", " + Plural.count(max(0, count), "inbox item"))
    }
}

struct AgentWidgetPreview: View {
    @ObservedObject var model: WidgetModel
    let surface: WidgetSurfaceID
    /// The session whose cmux panel was opened from the row's accessibility action (the button itself exists only on the hovered row).
    @State private var cmuxPanelKey: String?
    @GenReduceMotion private var reduceMotion

    private var showsItems: Bool { model.previewView == "items" }

    var body: some View {
        let _ = RenderProbe.hit("widget.preview")
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Image(systemName: "tray").font(.system(size: 12, weight: .medium))
                    .foregroundStyle(.white.opacity(0.65))
                Text("Inbox").font(.system(size: 12, weight: .semibold))
                Spacer()
                if model.inbox.needsAnswer > 0 {
                    Button { model.toggleInboxOverview(on: surface, filter: "needs") } label: {
                        HStack(spacing: 4) {
                            WidgetInboxCount(count: model.inbox.needsAnswer, needsAnswer: true,
                                pulse: model.waitingPulse, reduceMotion: model.effectiveReduceMotion, complete: model.inbox.complete)
                            Text("waiting").font(.system(size: 10))
                        }
                    }.buttonStyle(.genHoverPlain()).instantTooltip("Every inbox item that waits for your answer")
                }
                if model.inbox.unread > 0 {
                    Button { model.toggleInboxOverview(on: surface, filter: "unread") } label: {
                        HStack(spacing: 4) {
                            WidgetInboxCount(count: model.inbox.unread, needsAnswer: false,
                                pulse: model.inboxPulse, reduceMotion: model.effectiveReduceMotion, complete: model.inbox.complete)
                            Text("unread").font(.system(size: 10))
                        }
                    }.buttonStyle(.genHoverPlain()).instantTooltip("Every unread inbox item, from all sessions")
                }
                if model.inboxCount == 0 {
                    Text(model.snapshot == nil ? "Loading inbox" : model.inbox.complete ? "All caught up" : "Inbox status unavailable")
                        .font(.system(size: 10)).foregroundStyle(.secondary)
                } else {
                    WidgetMarkAllReadButton(model: model)
                }
            }.padding(.horizontal, 5)

            let toolbar = model.agentsPreviewWidth >= 300
                ? AnyLayout(HStackLayout(spacing: 6))
                : AnyLayout(VStackLayout(alignment: .trailing, spacing: 4))
            toolbar {
                GenSegmentedTabs(
                    "Show", items: WidgetPreviewChoices.filters.map { .init($0.value, $0.title) } + [.init("items", "Items")],
                    selection: Binding(get: { model.previewSegment }, set: model.choosePreviewSegment),
                    identifier: "widget.preview.filter", fillsWidth: true, size: .small)
                HStack(spacing: 6) {
                    if !showsItems { previewOrderButton }
                    IconButton(systemName: "slider.horizontal.3", tooltip: "Choose what this list shows and its order",
                               size: 10.5) {
                        model.showSettingsPage?("widgets.sessions#inbox-preview")
                    }.accessibilityLabel("Inbox preview settings")
                }.fixedSize()
            }
            .padding(.horizontal, 5).padding(.bottom, 3)
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("widget.preview.view")

            if model.snapshot == nil {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text(showsItems ? "Loading inbox items" : "Loading sessions").font(.system(size: 11)).foregroundStyle(.secondary)
                }.frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 5).padding(.vertical, 6)
                    .accessibilityElement(children: .combine)
            } else if showsItems {
                itemsView
            } else if model.previewList.isEmpty {
                WidgetEmptyState(size: .compact,
                                 text: model.previewFilter == "active" ? "Nothing is running." : "Nothing needs you.",
                                 detail: "New questions and finished work appear here.")
            } else {
                FittedScroll(maxHeight: 360, initialHeight: model.previewListHeight,
                             measured: { if $0 > 0 { model.previewListHeight = $0 } }) {
                    LazyVStack(spacing: 6) {
                        let stagedCounts = model.stagedCountsBySession
                        ForEach(model.previewList) { session in row(session, staged: stagedCounts[session.key, default: 0]) }
                    }
                }
            }
            Button {
                model.section = "Sessions"
                model.inboxOverview = false
                model.openModule("agents", on: surface)
            } label: {
                HStack {
                    Image(systemName: "rectangle.stack").font(.system(size: 10))
                    Text("Projects & sessions").font(.system(size: 11, weight: .medium))
                    Spacer()
                    if let sessions = model.snapshot?.sessions {
                        Text(Plural.count(sessions.count, "session")).font(.system(size: 11)).monospacedDigit()
                    }
                    Image(systemName: "chevron.right").font(.system(size: 8, weight: .semibold)).accessibilityHidden(true)
                }
                .foregroundStyle(.white.opacity(0.6)).padding(.horizontal, 5).padding(.vertical, 5)
                .contentShape(Rectangle())
            }.buttonStyle(.genHoverPlain())
                .instantTooltip("Browse every project and session")
                .accessibilityLabel("Browse all projects and sessions")
        }
        .padding(.horizontal, 13).padding(.vertical, 14)
        // Laid out at its own height and pinned to the top: the window is sized from this measurement, and while a
        // new size is on its way an overflow may hide the footer, never the header.
        .fixedSize(horizontal: false, vertical: true)
        .onGeometryChange(for: CGFloat.self, of: \.size.height) { model.reportPreviewFit($0) }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        // Like the row button's own popover: while it is open the edge panel must not collapse.
        .onChange(of: cmuxPanelKey) { _, key in model.cmuxPopoverOpen = key != nil }
        .onDisappear {
            if cmuxPanelKey != nil { cmuxPanelKey = nil; model.cmuxPopoverOpen = false }
            model.closePreviewEntry()
            model.releaseKeptPreviewItems()
            model.resetPreviewWidth()
        }
        .onChange(of: showsItems) { _, items in
            if items {
                cmuxPanelKey = nil
            } else {
                model.closePreviewEntry()
                model.releaseKeptPreviewItems()
            }
        }
        .onChange(of: model.inboxGeneration) { _, _ in
            if let id = model.previewOpenItemID, model.previewItem(id: id) == nil {
                model.closePreviewEntry()
            }
        }
        // A row that leaves the list takes its popover along; its key must not hold the panel open.
        .onChange(of: model.previewList.map(\.key)) { _, keys in
            if let key = cmuxPanelKey, !keys.contains(key) { cmuxPanelKey = nil }
        }
    }

    @ViewBuilder private var itemsView: some View {
        if model.inboxFeeds.all.isEmpty && model.inboxFeeds.read.isEmpty {
            if model.inbox.complete {
                WidgetEmptyState(size: .compact, text: "Nothing new in the inbox.",
                                 detail: "Questions, answers and finished work from every session land here.")
            } else {
                WidgetInboxStatusFailure(error: model.error) { model.retryInbox() }.padding(.horizontal, 5)
            }
        } else {
            FittedScroll(maxHeight: model.previewListMaxHeight, initialHeight: model.previewListHeight,
                         measured: { if $0 > 0 { model.previewListHeight = $0 } }) {
                LazyVStack(alignment: .leading, spacing: 6) {
                    if model.inboxFeeds.all.isEmpty {
                        if model.inbox.complete {
                            Text("Nothing new in the inbox.")
                                .font(.system(size: 11)).foregroundStyle(.secondary)
                                .padding(.horizontal, 5).padding(.vertical, 4)
                        } else {
                            WidgetInboxStatusFailure(error: model.error) { model.retryInbox() }.padding(.horizontal, 5)
                        }
                    }
                    WidgetFeedRows(runs: model.inboxFeeds.all, model: model, surface: surface) { item, context in
                        itemEntry(item, context)
                    }
                    if !model.inboxFeeds.read.isEmpty {
                        WidgetReadItemsHeader(hours: model.preferences.previewReadHours,
                                              count: model.inboxFeeds.read.reduce(0) { $0 + $1.items.count })
                            .padding(.top, model.inboxFeeds.all.isEmpty ? 0 : 6)
                        WidgetFeedRows(runs: model.inboxFeeds.read, model: model, surface: surface) { item, context in
                            itemEntry(item, context)
                        }
                    }
                }
            }
        }
    }

    private func itemEntry(_ item: WidgetInboxItem, _ context: WidgetInboxRowContext) -> some View {
        let open = model.previewOpenItemID == item.id
        return WidgetInboxEntry(model: model, item: item, open: open, focused: false,
                                context: context, compact: true, surface: surface) {
            if !open {
                var still = Transaction(animation: nil)
                still.disablesAnimations = true
                withTransaction(still) { model.widenPreview() }
            }
            GenMotion.perform(expanding: !open, reduceMotion: reduceMotion) {
                model.togglePreviewEntry(item)
            }
        }
    }

    private var previewOrderButton: some View {
        Button {
            let sorts = WidgetPreviewChoices.sorts.map(\.value)
            let index = sorts.firstIndex(of: model.previewSort) ?? 0
            model.setPreview(sort: sorts[(index + 1) % sorts.count])
        } label: {
            HStack(spacing: 3) {
                Image(systemName: "arrow.up.arrow.down")
                if model.agentsPreviewWidth >= 300 {
                    Text(WidgetPreviewChoices.shortTitle(sort: model.previewSort))
                }
            }
            .font(.system(size: 11)).foregroundStyle(.secondary)
            .padding(.horizontal, 5).frame(minHeight: 22)
            .contentShape(Rectangle())
        }
        .buttonStyle(.genHoverPlain())
        .instantTooltip(sortTooltip)
        .accessibilityLabel("Order: " + WidgetPreviewChoices.title(sort: model.previewSort))
        .accessibilityHint("Click for the next order")
    }

    private var sortTooltip: String {
        let sorts = WidgetPreviewChoices.sorts
        let index = sorts.firstIndex { $0.value == model.previewSort } ?? 0
        return "Order: \(sorts[index].title). Click for \(sorts[(index + 1) % sorts.count].title)."
    }

    static func pendingQuestion(_ item: WidgetInboxItem?, enabled: Bool) -> String? {
        guard enabled, let item, let title = item.title, !title.isEmpty else { return nil }
        return WidgetAlerts.kicker(item) + " · " + title
    }

    static func rowAccessibilityLabel(_ session: WidgetSession, question: String?) -> String {
        let label = "Open " + session.title + ", " + session.visualStatus.label
        return question.map { label + ", " + $0 } ?? label
    }

    private func row(_ session: WidgetSession, staged: Int) -> some View {
        let inbox = model.inboxFor(session.key)
        let question = Self.pendingQuestion(inbox?.pendingItem,
            enabled: model.preferences.previewQuestion)
        return WidgetPreviewRosterRow(
            session: session, inbox: inbox, question: question, pulse: model.inboxPulseFor(session.key),
            reduceMotion: model.effectiveReduceMotion, complete: model.inbox.complete,
            panelOpen: cmuxPanelKey == session.key, model: model, density: .preview,
            staged: staged,
            open: { model.openInboxNotification(on: surface, key: session.key) },
            openPanel: { cmuxPanelKey = session.key }, closePanel: { cmuxPanelKey = nil })
            .equatable()
            .attentionPulse(trigger: model.attentionTrigger(session.key), style: rowAttention,
                            since: model.attentionStart(session.key))
    }

    private var rowAttention: AttentionPulseStyle {
        var style = model.attentionStyle
        style.cornerRadius = 10
        return style
    }
}

/// One session of the peek roster, from values. The row is a button (open its inbox) only while live (`liveRow`:
/// hovered, or its cmux popover open). At rest it draws the same labels with no control, and the popover its
/// accessibility action opens is not attached, so a model publish re-renders only the rows whose values changed and an
/// accessibility client walks no buttons of the rows at rest (swift skill, "Dense lists and accessibility clients").
/// VoiceOver still presses it (`rowButton`). The attention pulse stays with `AgentWidgetPreview.row`.
struct WidgetPreviewRosterRow: View, Equatable {
    let session: WidgetSession
    let inbox: WidgetInboxSession?
    /// The waiting question shown under the row (`AgentWidgetPreview.pendingQuestion`).
    let question: String?
    let pulse: Int
    let reduceMotion: Bool
    /// The inbox snapshot holds every item; else the count reads "n+".
    let complete: Bool
    /// The row's own cmux popover (its accessibility action) is open.
    let panelOpen: Bool
    /// Not observed by the row: the cmux button and the cmux panel use it.
    let model: WidgetModel
    /// The hover list's row, or the expanded view's "Sessions with inbox items" (a smaller glyph, other padding).
    let density: WidgetSessionRowDensity
    /// The session's decisions staged here and not sent yet.
    let staged: Int
    let open: () -> Void
    let openPanel: () -> Void
    let closePanel: () -> Void

    static func == (a: WidgetPreviewRosterRow, b: WidgetPreviewRosterRow) -> Bool {
        a.session == b.session && a.inbox == b.inbox && a.question == b.question && a.pulse == b.pulse
            && a.reduceMotion == b.reduceMotion && a.complete == b.complete && a.panelOpen == b.panelOpen
            && a.density == b.density && a.staged == b.staged
    }

    var body: some View {
        let _ = RenderProbe.hit("widget.peek.row.body")
        HStack(spacing: 4) {
            labels
                .rowButton(cornerRadius: 10) { open() }
                .accessibilityLabel(AgentWidgetPreview.rowAccessibilityLabel(session, question: question))
            WidgetCmuxButton(model: model, session: session)
        }
        .padding(.trailing, 4)
        .accessibilityAction(named: "Open cmux for " + session.title) { openPanel() }
        .background {
            WidgetRowPopoverAnchor(open: panelOpen, close: closePanel) {
                WidgetCmuxPanel(model: model, session: session).padding(14).frame(width: 380)
            }
        }
        .background(
            inbox.map { $0.needsAnswer > 0 } == true || session.status == "waiting"
                ? Color.orange.opacity(0.065) : .white.opacity(0.025),
            in: RoundedRectangle(cornerRadius: 10))
        .liveRow(selected: panelOpen)
    }

    private var labels: some View {
        HStack(spacing: 9) {
            AIProviderGlyph(meta: AIProviders.meta(for: session.target.provider), size: density == .preview ? 21 : 18)
            VStack(alignment: .leading, spacing: 3) {
                Text(session.title).font(.system(size: 11.5, weight: .medium)).lineLimit(1)
                HStack(spacing: 5) {
                    Text(session.project.isEmpty ? session.target.provider.capitalized : session.project)
                        .lineLimit(1)
                    Text("·")
                    Text(session.visualStatus.label).lineLimit(1)
                }.font(.system(size: 11)).foregroundStyle(.white.opacity(0.6))
                WidgetSessionTimes(session: session, inbox: inbox)
                // The waiting question itself, so an alert that folded can be found again here (Martin,
                // 2026-10-25: "I can't seem to find that same stuff anywhere").
                if let question {
                    Text(question)
                        .font(.system(size: 11)).foregroundStyle(Color.orange.opacity(0.9)).lineLimit(1)
                }
                // The hub's session row says it the same way.
                if staged > 0 {
                    Text(verbatim: "\(staged) staged")
                        .font(.system(size: 10.5, weight: .semibold))
                        .foregroundColor(SessionPalette.blue)
                        .instantTooltip("\(Plural.count(staged, "decision")) staged here and not sent yet")
                }
            }
            Spacer(minLength: 2)
            let count = inbox.map { $0.unread + $0.needsAnswer } ?? 0
            if count > 0 || session.visualStatus == .working {
                // The rail's badge: a working session's count sits in its turning ring, or the ring alone, so the list
                // says which of its sessions work as the rail does (Martin, 2026-11-05: "make sure their numbers (or no
                // number in the Active too) are also circling").
                WidgetSessionActivity(status: session.visualStatus, count: count,
                    needsAnswer: (inbox?.needsAnswer ?? 0) > 0, animate: !reduceMotion, complete: complete,
                    pulse: pulse)
            } else {
                WidgetActivityIndicator(status: session.visualStatus, animate: !reduceMotion)
                    .frame(width: 12, height: 12)
            }
        }
        .padding(.horizontal, density == .preview ? 9 : 10).padding(.vertical, density == .preview ? 9 : 8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
    }
}

/// Where a widget session row stands: the hover list (`preview`) or the expanded view's list (`expanded`).
enum WidgetSessionRowDensity {
    case preview, expanded
}

/// A row's popover, attached only while the row is live (`rowLive`; an open popover keeps its row live through
/// `liveRow(selected:)`), so a resting row carries no presentation host. Its content stays live (`.rowLive(true)`).
private struct WidgetRowPopoverAnchor<Content: View>: View {
    let open: Bool
    let close: () -> Void
    @ViewBuilder let content: () -> Content
    @Environment(\.rowLive) private var live

    var body: some View {
        if live {
            Color.clear.popover(isPresented: Binding(get: { open }, set: { if !$0 { close() } }), arrowEdge: .trailing) {
                content().rowLive(true)
            }
        }
    }
}

/// When a session was last active and when its newest question or answer arrived: "working now · asked 3m ago",
/// "active 12m ago · answered 1h ago". Both live, so a row left open keeps counting.
struct WidgetSessionTimes: View {
    let session: WidgetSession
    let inbox: WidgetInboxSession?

    var body: some View {
        HStack(spacing: 5) {
            if session.visualStatus == .working {
                Text("working now")
            } else if session.activityAt > 0 {
                LiveAgo(date: Date(timeIntervalSince1970: session.activityAt / 1000), style: .spelled) { "active " + $0 }
            }
            if let entry = Self.latest(inbox) {
                Text("·")
                LiveAgo(date: Date(timeIntervalSince1970: entry.at / 1000), style: .spelled) { entry.verb + " " + $0 }
                    .foregroundStyle(entry.waiting ? Color.orange.opacity(0.8) : .white.opacity(0.6))
            }
        }
        .font(.system(size: 11)).foregroundStyle(.white.opacity(0.6)).lineLimit(1)
    }

    /// The newest entry: a question still waiting wins, since that is what the row is about.
    static func latest(_ inbox: WidgetInboxSession?) -> (verb: String, at: Double, waiting: Bool)? {
        if let item = inbox?.pendingItem, item.at.isFinite, item.at > 0 {
            return (item.kind == "decision" ? "decision asked" : "asked", item.at, true)
        }
        guard let item = inbox?.unreadItem ?? inbox?.latest, item.at.isFinite, item.at > 0 else { return nil }
        switch item.kind {
        case "answer": return ("answered", item.at, false)
        case "result": return ("finished", item.at, false)
        default: return ("new item", item.at, false)
        }
    }
}

/// The header line under a session's title: agent, project and model, then whether it works now or how long it
/// has been idle, and its context size (Martin, 2026-10-23: "the header probably can have way more info").
struct WidgetSessionFacts: View {
    let session: WidgetSession
    let contextTokens: Int?
    let animate: Bool

    var body: some View {
        HStack(spacing: 5) {
            Text(Self.origin(session)).lineLimit(1).truncationMode(.middle)
            Text("·")
            if session.visualStatus == .working {
                WidgetActivityIndicator(status: .working, animate: animate)
                Text("working").foregroundStyle(session.visualStatus.color)
            } else if session.activityAt > 0 {
                LiveAgo(date: Date(timeIntervalSince1970: session.activityAt / 1000), style: .spelled) { "idle " + $0 }
            } else {
                Text(session.visualStatus.label)
            }
            if let contextTokens {
                Text("·")
                // The header is the session chooser's button, whose tooltip covers this line; VoiceOver says it.
                Text("ctx " + SessionFormat.tokens(contextTokens)).monospacedDigit()
                    .accessibilityLabel("Context size of the last model call, \(contextTokens) tokens")
            }
        }
        .font(.system(size: 10)).foregroundStyle(.secondary).lineLimit(1)
    }

    /// "Claude · my-project · opus-5-5": the agent, the project, and the model without its vendor prefix.
    static func origin(_ session: WidgetSession) -> String {
        let model = session.model.map { $0.replacingOccurrences(of: "claude-", with: "") }
        return [AIProviders.meta(for: session.target.provider).displayName, session.project, model]
            .compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
    }
}
