import AppKit
import SwiftUI

/// Hosts the shared session screen (GenesisKit Sessions/Detail/SessionDetailScreen.swift) for a
/// hub session. Modeled on Genesis's `SessionDetailsPane.swift` (branch
/// feat/2026-09-24-genesis-session-redesign): same paging, same off-main document build, same
/// liveness rules, with the hub's data (MonitorSessionRow) and ToolsBridge instead of MonitorModel.
/// `HubSessionDetailHost` as a pane that renders again only when what it shows changes. Its callbacks are
/// closures, which SwiftUI cannot compare, so every update of the view around it re-ran the whole transcript
/// screen: in the Agents mode each list refresh with new counts re-ran the open lead's transcript list
/// (`hub.agents.refresh.render`, 124 ms of main thread on average, 2026-10-10). The callbacks act on the hub
/// model and on this session, so comparing the session and the options is enough.
struct HubTranscriptPane: View, Equatable {
    let session: HubSession
    var onShowChange: ((String, Int?) -> Void)?
    var onOpenSubagent: ((SessionSubagent) -> Void)?
    var showsSidebar = true
    var transcriptQuery: String?
    var agentChild = false

    /// The closures are left out, so a pane that compares equal keeps the closures it was first given. A caller may
    /// therefore capture only references that never change (the hub model) and values compared here (`session`):
    /// a closure that captured anything else, such as the selected tab, would act on its first value without a sign.
    static func == (left: HubTranscriptPane, right: HubTranscriptPane) -> Bool {
        left.session == right.session && left.showsSidebar == right.showsSidebar
            && left.transcriptQuery == right.transcriptQuery && left.agentChild == right.agentChild
    }

    var body: some View {
        HubSessionDetailHost(session: session, onShowChange: onShowChange, onOpenSubagent: onOpenSubagent,
                             showsSidebar: showsSidebar, transcriptQuery: transcriptQuery, agentChild: agentChild)
    }
}

struct HubSessionDetailHost: View {
    let session: HubSession
    /// A tool row's "Open diff": absolute path and line of the change.
    var onShowChange: ((String, Int?) -> Void)?
    /// A sidebar sub-agent row: the hub opens it in the Agents mode.
    var onOpenSubagent: ((SessionSubagent) -> Void)?
    /// False in a multi-pane layout: the screen's own sidebar starts folded to leave room.
    var showsSidebar = true
    /// Opens with this transcript search applied (`--transcript-query`, snapshots and links).
    var transcriptQuery: String?
    /// A sub-agent or worker opened from the Agents mode (Hub/HubAgents.swift): `session.sessionId` is the
    /// transcript's query for `tools ai sessions tail` (its file or worker name), not a session of its own,
    /// so the per-session extras (spend, sub-agent list, terminal, insights, resume) stay off.
    var agentChild = false
    /// Paging (GenesisKit `TranscriptPaging`): 150 turns per earlier page, a first page of 12 (viewport
    /// first). `GENESIS_HUB_FIRST_PAGE=150` restores the old one-shot window, for A/B measurements.
    static let pageSize = TranscriptPaging.pageSize
    static let firstPage = TranscriptPaging.firstPage
    /// With `GENESIS_HUB_FILL=1` only: the rest of the window arrives in chunks of this many turns while
    /// the reader is idle. Off by default: each prepend made the List measure every row again, 1 to 3.6 s
    /// of main thread per step on a big session (6 steps, app-perf.log 2026-10-01 01:10), which read as
    /// "lags hard every few seconds" and a scroll jump under "Loading earlier turns…". Earlier turns
    /// now come only from the reader's "Load earlier turns".
    static let fillChunk = 24
    static let autoFill = ProcessInfo.processInfo.environment["GENESIS_HUB_FILL"] == "1"
    /// Posted when a window's first page has loaded or failed: a `--snapshot` or `--bench` run starts then.
    static let firstPageDone = Notification.Name("hub.transcript.firstPageDone")

    @State private var nativeLog: SessionNativeLog?
    @State private var nativeSummary: SessionNativeSummary?
    @State private var builder = TranscriptBuildQueue()
    @State private var earlierSearchTurns: [TranscriptTurn] = []
    @State private var services = TranscriptServices.none
    @State private var changeSource: ToolChangeSource?
    @State private var spend: HubSpend.Estimate?
    @State private var branch: String?
    /// The branch web page arrives from `tools hub repo` after the first draw.
    @ObservedObject private var repos = RepoFactsStore.shared
    /// The stuck-agent verdict for the header's alert line (Hub/HubStuck.swift).
    @ObservedObject private var stuck = HubStuckStore.shared

    @State private var envelope: TranscriptEnvelope?
    @State private var turns: [TranscriptTurn] = []
    @State private var windowStart = 0
    /// The reader is at the latest turn (the list's anchor says so): only then may the follow trim the oldest turns.
    @State private var readerAtEnd = true
    /// A live window grows by every followed turn. Past this, while the reader is at the end, the oldest turns go
    /// (back to `pageSize`; "Load earlier turns" brings them back). A 336-turn window made one scroll re-measure all
    /// of its rows: a 5.7 s main-thread stall, 41% in AppKit keeping the top row stable (2026-10-07).
    static let liveWindowLimit = TranscriptPaging.pageSize * 2
    @State private var document = TranscriptDocument.empty
    @State private var digest = SessionActivityDigest.empty
    @State private var loadState: TranscriptLoadState = .loading
    @State private var loadingEarlier = false
    @State private var banner: String?
    /// Where the session lives (a cmux pane, a T3 Code thread), from GenesisTools' host table
    /// (`tools ai session-host describe`, a hub server door). nil until it answers: the journal's cmux place stands in.
    @State private var hostAnswer: SessionHostAnswer?
    /// The banner's report of a host lookup that failed, so the next lookup that answers clears exactly that notice.
    @State private var hostLookupFailure: FailureReport?
    /// Host lookups overlap (the journal's new pane, Reload, Try again, the read after an action): only the newest
    /// sets the answer or the failure.
    @State private var hostLookups = HostLookups()
    /// The banner's failure (a refresh or an earlier page that did not load) with its Try again, set and cleared as one.
    @State private var bannerFailure: (report: FailureReport, retry: @MainActor () -> Void)?
    /// The report of an earlier-page failure the banner shows, so a retry that loads the page clears that notice and
    /// never a newer failure of another load.
    @State private var earlierFailure: FailureReport?
    @State private var loadID = 0
    /// Between onAppear and onDisappear. A page load that finishes after the detail left must not start a follow.
    @State private var onScreen = false
    /// The latest `rebuild()`; an older one that finishes later is dropped.
    @State private var buildID = 0
    /// ⌘F over the whole session: the window plus the earlier turns that match, while a query is on.
    @State private var searchDocument: TranscriptDocument?
    @State private var searchNote: String?
    @State private var searchID = 0
    /// Live tail: one `tools ai sessions tail --live` process per open detail sends each new or changed
    /// turn (GenesisKit `TranscriptLiveTail`). Stopped while the window is hidden or minimized.
    @State private var tail: TranscriptLiveTail?
    /// What the agent does now, from the follow's activity line: the transcript's last row. A transcript gets
    /// nothing while the model thinks or a tool runs; this says so. A reference the host does not observe: only
    /// the row observes it, so the changes of one turn redraw that row and not this screen.
    @State private var activityFeed = TranscriptActivityFeed()
    /// Whether the row shows: flips once when a turn starts and once when it ends.
    @State private var activityShown = false
    /// The header's share of the activity (working, waiting, idle), which changes about as rarely.
    @State private var liveHeader: TranscriptLiveActivity.HeaderState?
    /// The session this detail last told `HubLiveActivityStore` about, so a session change or a close clears it.
    @State private var publishedActivityFor: String?
    /// The window this detail is in, for the hide and minimize pauses.
    @State private var host = HostWindow()
    /// Every sub-agent of the session from `tools ai sessions subagents` (its `subagents/` directory),
    /// with the state each one's own transcript shows. nil until the first read, or for a provider
    /// without one: the digest's rows from the loaded turns stand then.
    @State private var subagents: [SessionSubagent]?
    @State private var subagentsReadAt = Date.distantPast

    var body: some View {
        let _ = RenderProbe.hit("session.host.body")
        SessionDetailScreen(
            info: info,
            digest: shownDigest,
            document: searchDocument ?? document,
            loadState: loadState,
            hasEarlier: windowStart > 0 && searchDocument == nil,
            loadingEarlier: loadingEarlier,
            windowNote: searchNote ?? (windowStart > 0 ? envelope.map { "Turns \(windowStart + 1)–\($0.nextOffset)" } : nil),
            banner: banner,
            bannerFailure: bannerFailure?.report,
            onRetryBanner: bannerFailure?.retry,
            onRetry: { Task { await retryFirstPage() } },
            onLoadEarlier: { Task { await loadEarlier() } },
            onDismissBanner: {
                banner = nil
                bannerFailure = nil
            },
            onReaderAtEnd: { readerAtEnd = $0 },
            preset: TranscriptPreset(query: transcriptQuery ?? ""),
            leadingInset: 16,
            services: services,
            // A search view shows hits only; the running turn belongs to the window's end.
            activity: activityShown && searchDocument == nil ? activityFeed : nil,
            // `--set hub.session.sidebarFolded=true`: a snapshot of the folded sidebar in a single pane.
            showsSidebar: showsSidebar && !HubDefaults.store.bool(forKey: "hub.session.sidebarFolded"),
            // Cost per prompt and tool analytics sit under the usage grid, above a long sub-agent list.
            sidebarExtraFirst: true,
            actions: actions
        ) {
            if !agentChild {
                SessionTerminalSection(session: session)
                // Cost per prompt, tool analytics, handoff composer (Hub/HubSessionInsights.swift).
                SessionInsightsSection(session: session, turnCount: envelope?.nextOffset ?? 0)
            }
        }
        // A click in the transcript keeps ⌘F on its own search (Hub/HubPanelFind.swift).
        .panelFindNative("transcript")
        // In the hub, Command on the keys right of P is Back and Forward. Command-R reloads this transcript.
        // The review process has no hub menu, so the session there keeps those keys.
        .environment(\.sessionHostOwnsCommandKeys, AppMainMenu.installedWithHub)
        .background(HostWindowReader(host: host))
        // While this header is on screen its reload is the session view's only one (`ReviewModel.headerReloads`).
        .task(id: agentChild ? "" : session.sessionId) {
            guard !agentChild else { return }
            let id = session.sessionId
            ReviewModel.sessionHeader(id, onScreen: true)
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(3600))
            }
            ReviewModel.sessionHeader(id, onScreen: false)
        }
        // The follow process lives exactly as long as the detail is on screen.
        .onAppear {
            onScreen = true
            resumeTail()
        }
        .onDisappear {
            onScreen = false
            buildID += 1
            builder.cancel()
            pauseTail()
        }
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didHideNotification)) { _ in pauseTail() }
        .onReceive(NotificationCenter.default.publisher(for: NSWindow.didMiniaturizeNotification)) { note in
            if note.object as? NSWindow === host.window { pauseTail() }
        }
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didUnhideNotification)) { _ in resumeTail() }
        .onReceive(NotificationCenter.default.publisher(for: NSWindow.didDeminiaturizeNotification)) { note in
            if note.object as? NSWindow === host.window { resumeTail() }
        }
        // The sidebar asks for a turn: load the window holding it when it is earlier, then reveal it.
        .onReceive(NotificationCenter.default.publisher(for: TranscriptBus.request)) { note in
            if case .jump(let index, let rowId)? = TranscriptBus.message(note, for: TranscriptBus.request, sessionId: session.sessionId) {
                Task { await jump(toTurn: index, rowId: rowId) }
            }
        }
        // Read again when the journal records a new pane for the session (a resume, a moved tab) or the session's activity
        // moves, not only on open.
        .task(id: agentChild ? "" : hostKey) {
            if agentChild || hostAnswer?.sessionId != session.sessionId {
                hostAnswer = nil
            }
            guard !agentChild else { return }
            await loadHost()
        }
        .task(id: session.id) {
            tail?.stop()
            tail = nil
            activityFeed.receive(nil, finishedTools: 0)
            activityShown = false
            liveHeader = nil
            publishActivity(nil)
            // A failed host lookup belongs to the session it asked about; the next session opens without its notice.
            if let failed = hostLookupFailure {
                if bannerFailure?.report == failed { bannerFailure = nil }
                hostLookupFailure = nil
            }
            envelope = nil
            turns = []
            windowStart = 0
            readerAtEnd = true
            document = .empty
            digest = .empty
            nativeLog = nil
            nativeSummary = nil
            earlierSearchTurns = []
            services = .none
            subagents = nil
            subagentsReadAt = .distantPast
            // The last session's whole-session search: its result must not stay on screen, and one
            // still running must not land here.
            searchID += 1
            searchDocument = nil
            searchNote = nil
            spend = HubSpend.cached(session)
            branch = Self.branch(of: session)
            loadState = .loading
            await load(offset: nil, limit: Self.firstPage)
            await refreshSubagents()
            if Self.autoFill {
                await fillWindow()
            }
            guard !agentChild, !Task.isCancelled else { return }
            let row = session
            let fresh = await Task.detached(priority: .utility) { HubSpend.fetch(row) }.value
            if !Task.isCancelled, row.id == session.id {
                spend = fresh
            }
            // A working sub-agent writes its own file, not the session's: nothing else wakes the view.
            while !Task.isCancelled, subagents?.contains(where: { $0.state == .running }) == true {
                try? await Task.sleep(for: .seconds(20))
                // Behind other windows the list waits: one `tools` read per 20 s for nobody (Hub/HubVisibility.swift).
                await HubVisibility.shared.untilVisible()
                await refreshSubagents()
            }
        }
    }

    /// The digest with the session's full sub-agent list, when there is one.
    private var shownDigest: SessionActivityDigest {
        guard let subagents, !subagents.isEmpty else { return digest }
        var merged = digest
        // A failed Agent call in the loaded turns is the one thing the directory cannot tell.
        let failed = Set(digest.subagents.filter { $0.state == .failed }.map(\.id))
        merged.subagents = subagents.map { agent in
            failed.contains(agent.id) ? SessionSubagent(id: agent.id, kind: agent.kind, summary: agent.summary, state: .failed, startedAt: agent.startedAt) : agent
        }
        return merged
    }

    /// Off the main thread; at most once per 5 s (the live tail calls it on every append). Only a harness that writes
    /// its sub-agents beside the session (`Harness.subagentsOnDisk`) has any to list.
    private func refreshSubagents() async {
        guard !agentChild, Harness(rawValue: session.provider)?.subagentsOnDisk == true, Date().timeIntervalSince(subagentsReadAt) >= 5 else { return }
        subagentsReadAt = Date()
        let id = session.id
        let sessionId = session.sessionId
        let listed = await Task.detached(priority: .utility) { HubSubagents.list(sessionId: sessionId) }.value
        guard id == session.id, let listed else { return }
        subagents = listed
    }

    // MARK: info

    private var info: SessionDetailInfo {
        let lastActivity = [session.lastActivity, document.lastAt].compactMap { $0 }.max()
        let pendingTool: Bool = {
            guard case .tool(let line)? = document.sections.last?.rows.last?.kind else { return false }
            return line.status == .pending
        }()
        let cacheCold = session.cacheStatus.map { $0 == .COLD }
        let inPane = session.cmux != nil
        // The host's answer once it came (a live pane, a running T3 turn; false when no host holds it), else the journal.
        let held = hostAnswer.map { answer in answer.host.map { $0.live ?? false } ?? false } ?? inPane
        let guessed = SessionLiveness.resolve(
            lastActivity: lastActivity,
            terminated: envelope?.terminated,
            pendingTool: pendingTool,
            cacheCold: cacheCold,
            inPane: held
        )
        // The follow's activity outranks the guess from the last write's age: a long think writes nothing for minutes.
        let status = liveHeader.map { TranscriptLiveActivity.status($0, over: guessed) }
        let liveness = status?.liveness ?? guessed

        var info = SessionDetailInfo(sessionId: session.sessionId, title: session.displayTitle, provider: AIProviders.meta(for: session.provider))
        info.account = session.account
        info.model = session.model
        info.modelSwitched = session.modelSwitched
        if !session.cwd.isEmpty {
            info.cwd = session.cwd
            info.cwdExists = FileManager.default.fileExists(atPath: session.cwd)
            info.branch = branch
        }
        info.liveness = liveness
        info.livenessLabel = status?.label
        info.livenessNote = status?.note ?? {
            switch liveness {
            case .running: return pendingTool ? "A tool call is waiting for its result" : "Activity in the last 2 minutes"
            case .idle: return hostAnswer?.host?.note ?? (inPane ? "Waiting in a cmux pane" : "Prompt cache is warm, no activity")
            case .ended: return envelope?.terminated == "error" ? "The transcript ended with an error" : "No recent activity"
            }
        }()
        if let status = session.cacheStatus {
            info.cacheCold = status == .COLD
            info.cacheNote = status == .COLD ? "Prompt cache is cold" : "\(SessionStatusFormat.ttlPhrase(session.cacheTtlSec ?? 0)) of prompt cache left"
        }
        info.inPane = inPane
        info.host = hostAnswer?.host
        info.hostMissing = hostAnswer?.host == nil ? hostAnswer?.reason : nil
        info.startedAt = windowStart == 0 ? document.firstAt : nil
        info.lastActivityAt = lastActivity
        info.contextTokens = session.displayContextTokens
        info.compacted = session.compacted ?? false
        var usage = nativeSummary.map(\.total).flatMap { $0.isEmpty ? nil : $0 } ?? SessionUsage(envelope?.totals)
        if let spend, usage?.costUsd == nil {
            var priced = usage ?? SessionUsage()
            priced.costUsd = spend.usd
            priced.costNote = spend.note
            usage = priced
        }
        info.usage = usage
        info.filePath = session.filePath
        info.turnCount = envelope.map(\.nextOffset) ?? document.turnCount
        info.toolCount = document.toolCount
        info.errorCount = document.errorCount
        if let verdict = stuck.verdicts[session.sessionId] {
            info.alert = verdict.line
            info.alertIsSevere = verdict.isLoop
        }
        return info
    }

    static func branch(of cwd: String) -> String? {
        SessionGitBranch.read(cwd: cwd)
    }

    /// The branch the session ran on: the folder's branch while it runs there now, else the branch its
    /// transcript recorded (`gitBranch` from `tools ai usage sessions`). An old session no longer
    /// shows whatever the folder has checked out today, nor that branch's PR.
    static func branch(of session: HubSession) -> String? {
        let recorded = session.gitBranch.flatMap { $0.isEmpty ? nil : $0 }
        guard !session.cwd.isEmpty else { return recorded }
        if session.isLive || recorded == nil {
            return branch(of: session.cwd)
        }

        return recorded
    }

    /// The web page of `branch` in the session folder's repository, which need not be the branch
    /// checked out there now.
    static func branchURL(_ branch: String, facts: RepoFacts?) -> URL? {
        guard let facts else { return nil }
        if facts.branch == branch {
            return facts.branchURL
        }

        return facts.forge?.branch(branch)
    }

    // MARK: actions

    private var actions: SessionDetailActions {
        var actions = SessionDetailActions()
        actions.refresh = {
            // The one reload of the session view: the Changes pane beside it reloads too, and shows no reload of its
            // own while this header is on screen (`ReviewModel.headerReloads`).
            if !agentChild {
                NotificationCenter.default.post(name: ReviewModel.sessionReload, object: session.sessionId)
            }
            // An established window keeps its start, 0 included: a nil offset asks for the latest turns, which
            // drops the earlier ones on screen once more turns arrived than the limit leaves room for.
            // The reload asks where the session lives again: a pane opened or cmux came back since the last answer.
            if !agentChild {
                Task { await loadHost() }
            }
            Task {
                let row = session
                await load(offset: turns.isEmpty ? nil : windowStart, limit: TranscriptPaging.refreshLimit(loaded: turns.count), throughEnd: true)
                guard !agentChild, !Task.isCancelled, row.id == session.id else { return }
                let fresh = await Task.detached(priority: .utility) { HubSpend.fetch(row, force: true) }.value
                if !Task.isCancelled, row.id == session.id { spend = fresh }
            }
        }
        if !agentChild {
            actions.refreshTooltip = "Reload the session, its transcript and its changes"
        }
        actions.copy = { text in PathOpener.copy(text) }
        actions.openSubagent = agentChild ? nil : onOpenSubagent
        // The header's "Copy the resume command" copied an empty string (it cleared the clipboard):
        // nothing set the command. It runs in the session's folder, where the agent finds the session.
        if !agentChild, let command = AgentLauncher.resumeCommand(for: session) {
            let line = command.map(ShellWords.word).joined(separator: " ")
            actions.resumeCommand = session.cwd.isEmpty ? line : "cd \(ShellWords.quoted(session.cwd)) && \(line)"
        }
        if !session.cwd.isEmpty {
            let cwd = session.cwd
            // Finder by name: `NSWorkspace.open` on the folder handed it to QuickTime (Hub/HubPathActions.swift).
            actions.openInFinder = { PathOpener.finder(cwd) }
            actions.openInCursor = { PathOpener.cursor(cwd) }
        }
        if !agentChild, let hostAnswer {
            // The host table decides each button and acts there; a disabled one shows its reason (GenesisKit).
            let states = hostAnswer.host?.actions
            if states?.focus.enabled == true { actions.focus = { act(.focus) } }
            if states?.wake.enabled == true { actions.wake = { act(.wake) } }
            if states?.keepalive.enabled == true { actions.keepalive = { act(.keepalive) } }
            actions.openTerminal = actions.focus
        } else if session.cmux != nil, Harness(rawValue: session.provider) != nil {
            let id = session.sessionId
            let provider = session.provider
            // Off the main thread: it spawns `tools`, and a wait in a button action still spins the run loop.
            // A failure shows in the banner in words: a closed tab says the pane is gone, never cmux's RPC error.
            actions.focus = {
                Task {
                    let error = await Task.detached(priority: .userInitiated) { TerminalHosts.current.focus(sessionId: id, provider: provider) }.value
                    if let error {
                        HubPerf.log("session.focus \(id.prefix(8)) failed: \(error)")
                        banner = error
                    }
                }
            }
            actions.openTerminal = actions.focus
            // The same lines Genesis types (MonitorSessionActions), through `tools claude cmux send`.
            actions.wake = { poke(id, text: "Just poking, say \"OK\"", what: "Wake") }
            actions.keepalive = { poke(id, text: "/keepalive", what: "Keepalive") }
        }
        if let branch, let url = Self.branchURL(branch, facts: RepoFactsStore.shared.facts(for: session.cwd)) {
            actions.openBranch = { ExternalOpener.open(url) }
        }
        if let verdict = stuck.verdicts[session.sessionId] {
            actions.alertAction = { Task { await jump(toTurn: verdict.turnIndex, rowId: "t-\(verdict.toolId)") } }
        }
        return actions
    }

    /// Shows one turn's row: a turn before the loaded window loads a window from it to the current end
    /// (as the refresh does, so the newest turns stay), then the list reveals the row.
    private func jump(toTurn index: Int, rowId: String) async {
        HubPerf.log("transcript.jump turn=\(index) row=\(rowId.prefix(12)) window=\(windowStart)")
        if index < windowStart {
            let offset = max(0, index - 2)
            let end = envelope?.nextOffset ?? windowStart + turns.count
            await load(offset: offset, limit: max(Self.pageSize, end - offset))
        }
        // The list knows its session by the transcript's own id (`services.sessionId`).
        TranscriptBus.post(TranscriptBus.list, sessionId: services.sessionId, .reveal(rowId: rowId))
    }

    /// What the host lookup follows besides the session: the journal's record of its pane, which a resume rewrites, and
    /// the session's activity (a new prompt, the cache state, the transcript's minute), so a turn that starts or ends
    /// outside the hub, or a pane that closes, does not leave the run state and actions frozen. The snapshot already
    /// carries these, and `.task(id:)` stops with the view, so nothing polls while the detail is closed; an active
    /// session costs one lookup a minute at most.
    private var hostKey: String {
        let activity = "\(session.lastUserAt ?? 0)|\(session.cacheStatus.map { "\($0)" } ?? "")|\(Int(session.mtime / 60_000))"
        return "\(session.sessionId)|\(session.cmux?.surfaceId ?? "")|\(session.cmux?.at ?? 0)|\(activity)"
    }

    /// Asks GenesisTools where the session lives. A failure keeps the last answer and shows in the banner with its
    /// Try again; an older `tools` without `ai session-host` is no failure: the journal's cmux place stays in charge.
    private func loadHost() async {
        let id = session.sessionId
        let ticket = hostLookups.start()
        let ledger = ToolsCallLedger()
        do {
            let answers = try await ledger.record { try await SessionHostClient(bridge: HubSource.bridge).describe([id]) }
            guard !Task.isCancelled, id == session.sessionId, hostLookups.isLatest(ticket) else { return }
            hostAnswer = answers.first
            if let failed = hostLookupFailure {
                if bannerFailure?.report == failed { bannerFailure = nil }
                hostLookupFailure = nil
            }
        } catch SessionHostClientError.unsupported {
            HubPerf.log("session.host \(id.prefix(8)): this tools has no ai session-host, the journal's pane stands")
        } catch {
            guard !Task.isCancelled, id == session.sessionId, hostLookups.isLatest(ticket) else { return }
            HubPerf.log("session.host \(id.prefix(8)) failed: \(error.localizedDescription)")
            let report = FailureReport.toolsCall(error, outcome: "Where the session runs did not load", action: "Find the session's cmux pane or T3 Code thread",
                                                 call: ledger.failed, title: "Session host did not load", area: "hub",
                                                 expected: "The header shows where the session runs, with its Focus, Wake and Keepalive.")
            showHostFailure(report, lookup: true, retry: { Task { await loadHost() } })
        }
    }

    /// Focus, Wake or Keepalive through the session's host, then the host is read again (a Wake that started a T3 turn
    /// shows it). A refusal is the host's own sentence and shows as it is; a call that failed shows its report.
    private func act(_ action: SessionHostAction) {
        let id = session.sessionId
        let name = action.rawValue.capitalized
        HubPerf.log("session.\(action.rawValue) \(id.prefix(8))")
        Task {
            let ledger = ToolsCallLedger()
            do {
                let result = try await ledger.record { try await SessionHostClient(bridge: HubSource.bridge).act(action, sessionId: id) }
                if !result.ok, id == session.sessionId {
                    banner = "\(name) failed: \(result.reason ?? "no reason given")"
                }
            } catch {
                if id == session.sessionId {
                    // A timeout or a lost reply does not prove the host did nothing: Wake may have poked the thread or typed
                    // into the pane already. Only Focus is safe to run twice; the others read where the session runs again.
                    let repeatable = action == .focus
                    let report = FailureReport.toolsCall(error, outcome: repeatable ? "\(name) did not run" : "\(name) may or may not have run; check the session before sending it again",
                                                         action: "\(name) the session where it runs", call: ledger.failed,
                                                         title: "\(name) failed", area: "hub")
                    let retry: @MainActor () -> Void
                    if repeatable {
                        retry = { act(action) }
                    } else {
                        retry = { Task { await loadHost() } }
                    }
                    showHostFailure(report, lookup: false, retry: retry)
                }
            }
            await loadHost()
        }
    }

    /// A failed host call in the banner with its Try again; the details' log (app-perf.log lines) follows off the main
    /// thread. A lookup's report is kept, so the next lookup that answers clears it; an action's stays until dismissed.
    private func showHostFailure(_ report: FailureReport, lookup: Bool, retry: @escaping @MainActor () -> Void) {
        let id = session.sessionId
        showFailure(report, first: false, retry: retry)
        if lookup { hostLookupFailure = report }
        Task {
            let full = await report.addingCallLog()
            guard id == session.sessionId, bannerFailure?.report == report else { return }
            showFailure(full, first: false, retry: retry)
            if lookup { hostLookupFailure = full }
        }
    }

    /// Types one line into the session's cmux pane, off the main thread; a failure shows in the banner.
    private func poke(_ sessionId: String, text: String, what: String) {
        let provider = session.provider
        HubPerf.log("session.\(what.lowercased()) \(sessionId.prefix(8))")
        Task {
            let error = await Task.detached(priority: .userInitiated) { TerminalHosts.current.send(sessionId: sessionId, provider: provider, text: text) }.value
            if let error {
                banner = "\(what) failed: \(error)"
            }
        }
    }

    // MARK: loading

    /// `throughEnd`: the window must reach the latest turn (a refresh that keeps the earlier pages),
    /// unlike a jump's window around one turn.
    private func load(offset: Int?, limit: Int, throughEnd: Bool = false) async {
        loadID += 1
        searchID += 1
        earlierSearchTurns = []
        searchDocument = nil
        searchNote = nil
        let id = loadID
        // A new window (another session, a refresh): an earlier page or a tail still on its way
        // belongs to the old one and is dropped on arrival, so its flags must not stop this one.
        loadingEarlier = false
        let span = HubPerf.begin("transcript.page", "limit=\(limit) offset=\(offset.map(String.init) ?? "-")", awaits: true)
        defer { span.end("\(turns.count) turns") }
        let ledger = ToolsCallLedger()
        do {
            // A window that stopped short of the latest turn (more turns arrived than the limit left
            // room for) is fetched again from the same offset (GenesisKit `TranscriptPaging.fetchWindow`).
            let wanted = session.sessionId
            let fetched = try await ledger.record {
                try await TranscriptPaging.fetchWindow(
                    using: HubSource.bridge,
                    sessionId: wanted,
                    offset: offset,
                    limit: limit,
                    throughEnd: throughEnd,
                    isCurrent: { id == loadID }
                )
            }
            guard id == loadID else { return }
            // A new window replaces whatever an older load or page reported. A failed host lookup is no part of the
            // window: its notice stays until a lookup answers.
            if bannerFailure?.report != hostLookupFailure {
                bannerFailure = nil
            }
            earlierFailure = nil
            envelope = fetched
            turns = fetched.turns
            windowStart = fetched.windowStart
            await rebuild()
            // A newer load started while this one rebuilt: it owns the state, the notice and the tail.
            guard id == loadID else { return }
            if offset == nil, limit == Self.firstPage {
                // A session opened: every open is logged with what its rows hold, until the main thread
                // settles, so the cost of the rows can be read per session from app-perf.log. Keyed by the
                // session: a second session opened before the first settles gets its own line.
                let shape = Self.shape(document, session: session.sessionId)
                HubMainBusy.measureUntilSettled("transcript.open \(session.sessionId.prefix(8))") { shape }
            } else {
                HubMainBusy.measure("transcript.page.render")
            }
            loadState = .loaded
            NotificationCenter.default.post(name: Self.firstPageDone, object: session.id)
            // This window's own follow, from its last turn (which may still grow).
            startTail()
            // Second pass: the session file adds per-call usage, models and full tool inputs.
            let path = fetched.filePath
            let scan = HubPerf.begin("transcript.nativeScan", awaits: true)
            let log = await Task.detached(priority: .utility) { SessionNativeLogStore.shared.load(path: path) }.value
            scan.end()
            guard id == loadID else { return }
            nativeLog = log
            if changeSource == nil {
                // `GENESIS_HUB_TOOL_CHANGES=per-row` brings back one process per row, for A/B measurements.
                changeSource = ProcessInfo.processInfo.environment["GENESIS_HUB_TOOL_CHANGES"] == "per-row"
                    ? CLIToolChangeSource(toolsBinary: HubSource.bridge.binaryPath)
                    : BatchedToolChangeSource(toolsBinary: HubSource.bridge.binaryPath, server: HubSource.server, trace: { calls in
                        let span = HubPerf.begin("toolChanges.batch", "\(calls) calls", awaits: true)
                        return { note in span.end(note) }
                    })
            }
            let fresh = TranscriptServices(
                sessionId: fetched.sessionId,
                cwd: session.cwd.isEmpty ? nil : session.cwd,
                nativeLog: log,
                changes: changeSource,
                showChange: onShowChange
            )
            let sessionId = fetched.sessionId
            fresh.onQuery = { query in
                Task { @MainActor in await searchWholeSession(query, sessionId: sessionId) }
            }
            services = fresh
            await rebuild()
        } catch {
            guard id == loadID else { return }
            let report = FailureReport.toolsCall(error, outcome: "The transcript did not load", action: "Open the session's transcript",
                                                 call: ledger.failed, title: "Transcript did not load", area: "hub",
                                                 expected: "The session's latest turns show in the transcript.")
            let first = document.sections.isEmpty
            // A failed refresh keeps its earlier pages: it asks for the same window again. Only a failure with nothing
            // on screen starts over with the first page.
            let retry: @MainActor () -> Void = {
                Task {
                    if first {
                        await retryFirstPage()
                    } else {
                        await load(offset: offset, limit: limit, throughEnd: throughEnd)
                    }
                }
            }
            showFailure(report, first: first, retry: retry)
            NotificationCenter.default.post(name: Self.firstPageDone, object: session.id)
            // The details' log (this call's lines in app-perf.log and the calls of the minute before) is read off the
            // main thread; the failure shows at once and takes it when it arrives.
            let full = await report.addingCallLog()
            guard id == loadID else { return }
            // A banner the reader dismissed while the log loaded stays dismissed.
            guard first || bannerFailure?.report == report else { return }
            showFailure(full, first: first, retry: retry)
        }
    }

    /// A failure of this detail's loads: the pane's placeholder while nothing is on screen, else the banner.
    private func showFailure(_ report: FailureReport, first: Bool, retry: @escaping @MainActor () -> Void) {
        if first {
            loadState = .failed(report)
        } else {
            banner = nil
            bannerFailure = (report, retry)
        }
    }

    /// Try again under a failed first page: the same load, with the loading state back.
    private func retryFirstPage() async {
        if document.sections.isEmpty {
            loadState = .loading
        }
        await load(offset: nil, limit: Self.firstPage)
    }

    /// Prepends earlier turns in `fillChunk` steps until the window holds `pageSize` turns, one step per
    /// idle moment: each step inserts only its own rows above the viewport, so no step stalls the way
    /// one full-window layout did. Stops when the session changes or the start is reached.
    private func fillWindow() async {
        let id = session.id
        let span = HubPerf.begin("transcript.fill", session.sessionId.prefix(8).description, awaits: true)
        var steps = 0
        while windowStart > 0, turns.count < Self.pageSize, id == session.id, !Task.isCancelled {
            try? await Task.sleep(for: .milliseconds(250))
            guard id == session.id, !Task.isCancelled else { break }
            // A failed step would fail the same way every 250 ms: stop, the banner says why.
            guard await loadEarlier(count: min(Self.fillChunk, Self.pageSize - turns.count)) else { break }
            steps += 1
        }
        span.end("\(steps) steps, \(turns.count) turns")
    }

    /// True when a page came in.
    @discardableResult
    private func loadEarlier(count: Int = HubSessionDetailHost.pageSize) async -> Bool {
        guard windowStart > 0, !loadingEarlier else { return false }
        let owner = session.id
        let generation = loadID
        loadingEarlier = true
        defer {
            // After a newer load the flags are that load's; this page only ends itself.
            if generation == loadID {
                loadingEarlier = false
            }
        }
        let start = max(0, windowStart - count)
        let span = HubPerf.begin("transcript.earlier", "offset=\(start)", awaits: true)
        defer { span.end() }
        let ledger = ToolsCallLedger()
        let sessionId = session.sessionId
        let windowEnd = windowStart
        do {
            let page = try await ledger.record {
                try await SessionTranscriptClient.fetch(using: HubSource.bridge, sessionId: sessionId, limit: windowEnd - start, offset: start)
            }
            // Another session or a refresh while it loaded: these turns are not this window's.
            guard owner == session.id, generation == loadID else { return false }
            let known = Set(turns.map(\.id))
            turns = page.turns.filter { !known.contains($0.id) } + turns
            windowStart = page.windowStart
            await rebuild()
            // The list inserting the earlier rows above the viewport (GenesisKit `TranscriptScrollAnchor`).
            HubMainBusy.measure("transcript.earlier.render")
            if let failed = earlierFailure {
                if bannerFailure?.report == failed { bannerFailure = nil }
                earlierFailure = nil
            }
            return true
        } catch {
            guard owner == session.id, generation == loadID else { return false }
            let report = FailureReport.toolsCall(error, outcome: "Earlier turns did not load", action: "Load earlier turns",
                                                 call: ledger.failed, title: "Earlier turns did not load", area: "hub")
            let retry: @MainActor () -> Void = { Task { await loadEarlier(count: count) } }
            showFailure(report, first: false, retry: retry)
            earlierFailure = report
            Task {
                let full = await report.addingCallLog()
                if owner == session.id, generation == loadID, bannerFailure?.report == report {
                    showFailure(full, first: false, retry: retry)
                    earlierFailure = full
                }
            }
            return false
        }
    }

    /// Starts this window's follow from its last turn (which may still grow), replacing any other one:
    /// never more than one process per open detail.
    private func startTail() {
        tail?.stop()
        tail = nil
        guard onScreen, let current = envelope, loadState == .loaded, !isPaused else { return }
        let owner = session.id
        tail = TranscriptLiveTail(
            query: session.sessionId,
            offset: max(windowStart, current.nextOffset - 1),
            bridge: HubSource.bridge,
            server: HubSource.server,
            log: { HubPerf.log($0) }
        ) { batch in
            guard owner == session.id else { return }
            applyTail(batch)
        }
    }

    private func stopTail() {
        tail?.stop()
        tail = nil
    }

    /// Closed, hidden or minimized: no follow keeps the list's dot current any more, so what this detail told the list
    /// is withdrawn and the list goes back to its own session data until a follow runs again.
    private func pauseTail() {
        stopTail()
        publishActivity(nil)
    }

    /// Tells the session list whether this session's agent works or waits; nil clears what this detail said.
    /// A sub-agent's file is not a session of the list.
    private func publishActivity(_ live: TranscriptLiveActivity?) {
        let store = HubLiveActivityStore.shared
        if let previous = publishedActivityFor, previous != session.sessionId || live == nil {
            store.set(nil, for: previous)
            publishedActivityFor = nil
        }
        guard let live, !agentChild else { return }
        store.set(live, for: session.sessionId)
        publishedActivityFor = session.sessionId
    }

    /// Back from hidden or minimized: the new follow sends everything from the last known turn on.
    private func resumeTail() {
        guard tail == nil, !isPaused else { return }
        startTail()
    }

    private var isPaused: Bool {
        NSApp.isHidden || host.window?.isMiniaturized == true
    }

    /// One chunk of the follow: a turn at a known index replaces that row (a streaming reply, a tool
    /// result), the next index appends. Only those rows change, at the bottom, so existing rows keep
    /// their frames (a moved focusable frame rebuilds the key view loop over every row).
    private func applyTail(_ batch: TranscriptLiveTail.Batch) {
        guard var current = envelope, loadState == .loaded else { return }
        let before = turns.count
        var replaced = 0
        var searchReplaced = false
        var skipped = 0
        for var turn in batch.turns {
            guard let index = turn.index else { continue }
            // The window's rows carry no index (a sparse search view numbers its own copies).
            turn.index = nil
            let position = index - windowStart
            if position >= 0, position < turns.count {
                if turns[position] != turn {
                    turns[position] = turn
                    replaced += 1
                }
            } else if position == turns.count {
                turns.append(turn)
            } else if let hit = earlierSearchTurns.firstIndex(where: { $0.index == index }) {
                turn.index = index
                if earlierSearchTurns[hit] != turn {
                    earlierSearchTurns[hit] = turn
                    searchReplaced = true
                }
            } else {
                skipped += 1
            }
        }
        let appended = turns.count - before
        var trimmed = 0
        if appended > 0, readerAtEnd, searchDocument == nil, turns.count > Self.liveWindowLimit {
            trimmed = turns.count - Self.pageSize
            turns.removeFirst(trimmed)
            windowStart += trimmed
        }
        let changed = appended > 0 || replaced > 0 || searchReplaced
        current.turns = turns
        current.nextOffset = windowStart + turns.count
        if let totals = batch.totals {
            current.totals = totals.transcriptTotals
            current.terminated = totals.terminated
            current.turnCount = totals.turnCount
        }
        // The activity row redraws on its own; this screen only when the row comes or goes or the header changes.
        let activityChanged = batch.activity.map { activityFeed.receive($0, finishedTools: document.finishedToolsInLastSection) } ?? false
        if activityChanged, let live = batch.activity {
            if liveHeader != live.headerState {
                liveHeader = live.headerState
            }
            if activityShown != (activityFeed.row != nil) {
                activityShown = activityFeed.row != nil
            }
        }
        // After a pause the list holds nothing from this detail, so the first activity is told again even unchanged.
        if let live = batch.activity, activityChanged || publishedActivityFor == nil {
            publishActivity(live)
        }
        guard changed || current != envelope else {
            if activityChanged {
                HubPerf.log("transcript.follow activity \(batch.activity?.phase.rawValue ?? "-")")
                HubMainBusy.measure("transcript.activity.render")
            }
            return
        }
        envelope = current
        HubPerf.log("transcript.follow +\(appended) turns, \(replaced) replaced\(skipped > 0 ? ", \(skipped) outside the window" : "")\(trimmed > 0 ? ", \(trimmed) oldest trimmed" : ""), \(turns.count) in window")
        Task {
            await rebuild()
            await refreshSubagents()
            // The renderer's side of an append: the List inserting the new rows and laying them out.
            HubMainBusy.measure("transcript.tail.render")
        }
    }

    /// ⌘F over the whole session: `tools ai sessions grep` names every matching turn; the ones before
    /// the loaded window come in with `tail --turns` and join the window in session order, so the list's
    /// own filter finds them. An empty query, or hits all inside the window, puts the window back.
    private func searchWholeSession(_ query: String, sessionId: String) async {
        searchID += 1
        let id = searchID
        let text = query.trimmingCharacters(in: .whitespaces)
        earlierSearchTurns = []
        searchDocument = nil
        guard text.count >= 2 else {
            searchDocument = nil
            searchNote = nil
            await rebuild()
            return
        }
        let start = windowStart

        let span = HubPerf.begin("transcript.search", "\(text.count) chars", awaits: true)
        let result = await Task.detached(priority: .userInitiated) { () -> Result<([TranscriptTurn], String), Error> in
            Result {
                let hits = try HubSessionSearch.grep(sessionId: sessionId, query: text)
                let earlier = hits.turns.filter { $0 < start }
                guard !earlier.isEmpty else {
                    return ([], hits.total == 0 ? "No turn in this session matches" : "All \(hits.total) matching turns are in this window")
                }
                let fetched = try HubSessionSearch.turns(sessionId: sessionId, indices: Array(earlier.suffix(HubSessionSearch.maxEarlier)))

                let more = earlier.count > HubSessionSearch.maxEarlier ? " (the latest \(HubSessionSearch.maxEarlier) of them)" : ""
                return (fetched, "Whole session: \(hits.total)\(hits.truncated ? "+" : "") matching turns, \(earlier.count) before this window\(more)")
            }
        }.value
        guard id == searchID else {
            span.end("superseded")
            return
        }
        switch result {
        case .success(let (fetched, note)):
            span.end(note)
            earlierSearchTurns = fetched
            searchNote = note
            await rebuild()
        case .failure(let error):
            span.end("failed")
            searchDocument = nil
            searchNote = "Whole-session search failed: \(error.localizedDescription)"
        }
    }

    /// Tickets for host lookups that can overlap: each lookup takes one when it starts, and only the newest ticket's
    /// result is applied, so an older lookup that finishes last never replaces a newer answer or failure.
    struct HostLookups: Equatable {
        private(set) var latest = 0

        mutating func start() -> Int {
            latest += 1
            return latest
        }

        func isLatest(_ ticket: Int) -> Bool { ticket == latest }
    }

    static func searchTurns(earlier: [TranscriptTurn], window: [TranscriptTurn], start: Int) -> [TranscriptTurn] {
        earlier.filter { ($0.index ?? Int.max) < start } + window.enumerated().map { offset, turn in
            var copy = turn
            copy.index = start + offset
            return copy
        }
    }

    /// What a transcript.open line names: the session and the rows by kind, with the text a row lays out.
    static func shape(_ document: TranscriptDocument, session: String) -> String {
        var counts: [String: Int] = [:]
        var chars = 0
        var rows = 0
        for section in document.sections {
            for row in section.rows {
                rows += 1
                switch row.kind {
                case .prompt(let text, _):
                    counts["prompt", default: 0] += 1
                    chars += text.count
                case .reply(let text, _, _):
                    counts["reply", default: 0] += 1
                    chars += text.count
                case .thinking(let text):
                    counts["thinking", default: 0] += 1
                    chars += text.count
                case .tool(let line):
                    counts["tool.\(TranscriptToolKind.of(line.name))", default: 0] += 1
                case .toolGroup:
                    counts["toolGroup", default: 0] += 1
                case .notice:
                    counts["notice", default: 0] += 1
                case .activity:
                    counts["activity", default: 0] += 1
                }
            }
        }
        let kinds = counts.sorted { $0.value > $1.value }.map { "\($0.key)=\($0.value)" }.joined(separator: " ")
        return "\(session.prefix(8)) \(document.sections.count) turns \(rows) rows \(chars) chars [\(kinds)]"
    }

    /// Off the main thread: a long session is thousands of rows with regex work per prompt. Builds
    /// overlap (a fetch, the native scan, an earlier page, the live tail), and only the latest may
    /// land: an older one would drop turns added after it started.
    private func rebuild() async {
        buildID += 1
        let id = buildID
        await builder.submit {
            let snapshot = turns
            let offset = windowStart
            let log = nativeLog
            let earlier = earlierSearchTurns
            let search = searchID
            let owner = loadID
            let built = await Task.detached(priority: .userInitiated) {
                let native = log?.refreshSummarySnapshot()
                return HubPerf.measure("transcript.document", "\(snapshot.count) turns") {
                    (
                        TranscriptDocument.build(snapshot, turnOffset: offset, native: native),
                        SessionActivityDigest.build(snapshot),
                        native,
                        earlier.isEmpty ? nil : TranscriptDocument.build(Self.searchTurns(earlier: earlier, window: snapshot, start: offset), native: native)
                    )
                }
            }.value
            guard id == buildID, owner == loadID, search == searchID, !Task.isCancelled else { return }
            document = built.0
            activityFeed.refresh(finishedTools: built.0.finishedToolsInLastSection)
            digest = built.1
            nativeSummary = built.2
            searchDocument = built.3
        }
    }
}

/// Whether the agent of each followed transcript works or waits, for the session list's dot. Only an open
/// transcript has a follow, so most sessions have no entry and keep the list's own live rule. Published only
/// when a session's coarse state flips (a turn starts or ends), not on every tool call.
@MainActor
final class HubLiveActivityStore: ObservableObject {
    enum Work: Equatable {
        case working, waiting
    }

    static let shared = HubLiveActivityStore()
    @Published private(set) var work: [String: Work] = [:]

    func set(_ activity: TranscriptLiveActivity?, for sessionId: String) {
        // A stalled think is not work: the row keeps the list's own live rule.
        let next: Work? = if activity?.isWorking == true {
            .working
        } else if activity?.phase == .waiting {
            .waiting
        } else {
            nil
        }
        guard work[sessionId] != next else { return }
        work[sessionId] = next
    }
}

/// `tools ai sessions subagents --json`: every sub-agent of a Claude session and whether it still works.
enum HubSubagents {
    private struct Envelope: Decodable {
        struct Agent: Decodable {
            let id: String
            let name: String?
            let description: String?
            let agentType: String?
            let toolUseId: String?
            let startedAt: String?
            let lastAt: String
            let state: String
        }

        let subagents: [Agent]
    }

    /// Blocking: call off the main thread. nil when the read failed (the digest's rows stay).
    static func list(sessionId: String) -> [SessionSubagent]? {
        do {
            let rows = try decode(HubSource.bridge.json(["ai", "sessions", "subagents", sessionId, "--json"]))
            let running = rows.filter { $0.state == .running }.count
            HubPerf.log("subagents \(sessionId.prefix(8)): \(rows.count), \(running) running")
            return rows
        } catch {
            HubPerf.log("subagents failed for \(sessionId.prefix(8)): \(error)")
            return nil
        }
    }

    /// The command's stdout as rows (src/utils/ai/transcripts/subagents.ts).
    static func decode(_ data: Data) throws -> [SessionSubagent] {
        try JSONDecoder().decode(Envelope.self, from: data).subagents.map(row)
    }

    private static func row(_ agent: Envelope.Agent) -> SessionSubagent {
        let title = agent.description ?? agent.agentType ?? agent.id
        let summary = agent.name.map { "\($0): \(title)" } ?? title
        // "stopped": its transcript stopped growing before it reported back.
        let state: SessionSubagent.State = switch agent.state {
        case "running": .running
        case "stopped": .idle
        default: .done
        }
        return SessionSubagent(
            id: agent.toolUseId ?? agent.id,
            kind: agent.agentType ?? "Agent",
            summary: summary,
            state: state,
            // No start is no start: the last write would sort an old agent as a new one.
            startedAt: HubFormat.date(agent.startedAt)
        )
    }
}

/// The `tools ai sessions grep` / `tail --turns` doors behind the transcript's whole-session ⌘F.
enum HubSessionSearch {
    /// Earlier turns merged into one search view at most (the latest ones win).
    static let maxEarlier = 150

    struct Hits: Decodable {
        let total: Int
        let turns: [Int]
        let truncated: Bool
    }

    /// Blocking: call off the main thread.
    static func grep(sessionId: String, query: String) throws -> Hits {
        // `--` first: a query such as "-v" is the text to find, not an option (commander refuses it).
        let data = try HubSource.bridge.json(["ai", "sessions", "grep", "--json", "--limit", "500", "--", sessionId, query])
        return try JSONDecoder().decode(Hits.self, from: data)
    }

    /// Blocking: call off the main thread. The turns carry their session-wide `index`.
    static func turns(sessionId: String, indices: [Int]) throws -> [TranscriptTurn] {
        guard !indices.isEmpty else { return [] }
        let list = indices.map(String.init).joined(separator: ",")
        let data = try HubSource.bridge.output(["ai", "sessions", "tail", sessionId, "--json", "--turns", list])
        return try SessionTranscriptClient.decode(data).turns
    }
}
