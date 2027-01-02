import Combine
import GenesisKitTestSupport
import SwiftUI
import Vision
import GenesisKitTestHooks
import XCTest
@testable import GenesisKit

@MainActor
private final class FakeWorkSource: WorkSource {
    var snapshotValue: WorkSnapshotValue
    var notifyRows: [WorkNotifyRow] = []
    var performed: [WorkScreenAction] = []
    var writeResult: WorkActionOutcome?
    var notifyCall: [String?] = []
    var reads = 0
    var holdNextRead = false
    var resumeRead: CheckedContinuation<Void, Never>?
    var holdWrite = false
    var resumeWrite: CheckedContinuation<Void, Never>?
    var subscriptions = 0
    var serviceDown = false
    var readsToFail = 0
    var projectNames = ["App", "Other"]
    private var continuation: AsyncStream<WorkSourceEvent>.Continuation?

    init(_ snapshot: WorkSnapshotValue) { snapshotValue = snapshot }

    func projects() async throws -> [String] { projectNames }
    var detailValue: WorkItemDetail?
    var details: [String: WorkItemDetail] = [:]
    func detail(ref: String) async throws -> WorkItemDetail {
        if let detailValue, detailValue.item.id == ref { return detailValue }
        guard let detail = details[ref] else { throw WorkSourceError("No fixture item \(ref)") }
        return detail
    }
    func snapshot(project: String) async throws -> WorkSnapshotValue {
        reads += 1
        if readsToFail > 0 {
            readsToFail -= 1
            throw WorkSourceError("Fixture read failed")
        }
        let confirmed = snapshotValue
        if holdNextRead {
            holdNextRead = false
            await withCheckedContinuation { resumeRead = $0 }
            resumeRead = nil
        }
        return confirmed
    }
    func notify(project: String) async throws -> [WorkNotifyRow] { notifyRows }
    var outlineValue = WorkOutlineValue(nodes: [])
    var outlineError: String?
    func outline(project: String, root: String?) async throws -> WorkOutlineValue {
        if let outlineError { throw WorkSourceError(outlineError) }
        return outlineValue
    }
    var found: [WorkRowValue] = []
    var findQueries: [String] = []
    var belowRefs: [String] = []
    func findOpen(query: String, limit: Int) async throws -> [WorkRowValue] {
        findQueries.append(query)
        return found
    }
    func below(ref: String) async throws -> [String] { belowRefs }
    var awaiting: [WorkRowValue] = []
    var awaitingProjects: [String?] = []
    func awaitingConfirm(project: String?) async throws -> [WorkRowValue] {
        awaitingProjects.append(project)
        let rows = awaiting
        if let project, project == holdAwaitingProject { await withCheckedContinuation { resumeAwaiting = $0 } }
        return rows
    }
    var holdAwaitingProject: String?
    var resumeAwaiting: CheckedContinuation<Void, Never>?
    func setNotify(project: String?, scope: WorkNotifyScope, type: String, action: String, level: String?) async throws -> WorkActionOutcome {
        notifyCall = [project, scope.rawValue, type, action, level]
        return WorkActionOutcome(ok: true, message: "Updated")
    }
    func perform(_ action: WorkScreenAction, project: String) async throws -> WorkActionOutcome {
        performed.append(action)
        if holdWrite { await withCheckedContinuation { resumeWrite = $0 }; resumeWrite = nil }
        if let writeResult { return writeResult }
        if case let .confirm(refs) = action { awaiting.removeAll { refs.contains($0.ref) } }
        return WorkActionOutcome(ok: true, message: "\(action.done): \(action.ref)")
    }
    func changes() -> AsyncStream<WorkSourceEvent> {
        subscriptions += 1
        return AsyncStream {
            continuation = $0
            if serviceDown { $0.finish() }
        }
    }
    var sessionRows: [WorkSessionValue] = []
    var sessionsToFail = 0
    var sessionProjects: [String?] = []
    func sessions(project: String?, query: String?) async throws -> [WorkSessionValue] {
        sessionProjects.append(project)
        if sessionsToFail > 0 {
            sessionsToFail -= 1
            throw WorkSourceError("Fixture sessions read failed")
        }
        return sessionRows
    }
    var documents: [String: Data] = [:]
    var documentsToFail = 0
    var documentReads: [[String]] = []
    func uiState(keys: [String]) async throws -> [String: Data] {
        documentReads.append(keys)
        if documentsToFail > 0 {
            documentsToFail -= 1
            throw WorkSourceError("Fixture documents read failed")
        }
        return documents.filter { keys.contains($0.key) }
    }
    /// The project index; nil reads as a source without one.
    var listRows: [WorkRowValue]?
    func list(project: String) async throws -> [WorkRowValue] {
        guard let listRows else { throw WorkSourceError("This source cannot read the project index.") }
        return listRows
    }
    func tick() { continuation?.yield(.serviceChange) }
    func end() { continuation?.finish() }
}

@MainActor
final class WorkScreenTests: XCTestCase {
    func testLiveSourceKeepsFileChangesAfterTheSubscribedSocketCloses() async throws {
        let peer = FakeRPCPeer()
        try peer.start()
        var peerStopped = false
        defer { if !peerStopped { peer.stop() } }
        let rpc = GenesisToolsRPC(path: peer.path)
        let directory = URL(fileURLWithPath: peer.path + "-store", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let wal = directory.appendingPathComponent("work.db-wal")
        let source = LiveWorkSource(rpc: rpc, walPath: wal.path)
        let stream = source.changes()
        let subscribed = expectation(description: "Work received a service change")
        let disconnected = expectation(description: "Work observed the socket closing")
        let fileChanged = expectation(description: "Work received a WAL change after disconnect")
        let listener = Task {
            for await event in stream {
                switch event {
                case .serviceChange: subscribed.fulfill()
                case .serviceDisconnected: disconnected.fulfill()
                case .localChange: fileChanged.fulfill(); return
                }
            }
        }
        defer { listener.cancel(); rpc.close() }
        try await Task.detached {
            for method in ["hello", "subscribe"] {
                let request = try peer.line { $0["method"] as? String == method }
                let id = try XCTUnwrap(request["id"])
                peer.send(["jsonrpc": "2.0", "id": id, "result": [:]])
            }
            peer.send(["jsonrpc": "2.0", "method": "work.changed",
                       "params": ["payload": ["method": "edit", "items": ["w_fixture01"]],
                                  "at": "2026-11-19T06:00:00Z"]])
        }.value
        // Each wait ends at its event, so only a missing one waits this long. The socket events came within 3 ms; on
        // a Mac with three Swift builds running, FSEvents delivered the WAL change after 3.1 s in one run and 14.6 s
        // in the next, so that wait has the most room.
        await fulfillment(of: [subscribed], timeout: 30)
        peer.stop()
        peerStopped = true
        await fulfillment(of: [disconnected], timeout: 30)
        try Data("fixture WAL".utf8).write(to: wal)
        await fulfillment(of: [fileChanged], timeout: 60)
    }

    func testAReaderThatOpensAndClosesTheStoreIsNoChangeOfIt() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("work-stamp-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let store = directory.appendingPathComponent("work.db"), wal = directory.appendingPathComponent("work.db-wal")
        let config = directory.appendingPathComponent("config.json")
        func stamp() -> WorkStoreStamp { WorkStoreStamp(walPath: wal.path, configPath: config.path) }
        try Data("rows".utf8).write(to: store)
        let before = stamp()
        try Data().write(to: wal)
        XCTAssertEqual(stamp(), before, "a reader makes an empty WAL")
        try FileManager.default.removeItem(at: wal)
        XCTAssertEqual(stamp(), before, "and removes it")

        try Data("a write".utf8).write(to: wal)
        let written = stamp()
        XCTAssertNotEqual(written, before)
        try FileManager.default.setAttributes([.modificationDate: Date(timeIntervalSinceNow: 60)], ofItemAtPath: wal.path)
        XCTAssertNotEqual(stamp(), written, "a WAL written again from its start keeps its size")
        try FileManager.default.removeItem(at: wal)
        try Data("more rows".utf8).write(to: store)
        XCTAssertNotEqual(stamp(), before, "a checkpoint moved the write into the store")
        let checkpointed = stamp()
        try Data("{}".utf8).write(to: config)
        XCTAssertNotEqual(stamp(), checkpointed)
    }

    func testNotifyUsesTheTypedSourceAndEncodesInheritanceAsNull() async throws {
        let fake = FakeWorkSource(fixture())
        let source: WorkSource = fake
        let result = try await source.setNotify(project: "Orchard", scope: .project, type: "bug", action: "spotted", level: "inbox")
        XCTAssertTrue(result.ok)
        XCTAssertEqual(fake.notifyCall, ["Orchard", "project", "bug", "spotted", "inbox"])
        let bytes = Data(#"{"scope":"project","project":"Orchard","notify":{"type":"*","action":"finished","level":null}}"#.utf8)
        let params = try JSONDecoder().decode(WorkConfigSetParams.self, from: bytes)
        let encoded = try JSONSerialization.jsonObject(with: JSONEncoder().encode(params)) as? [String: Any]
        let notify = try XCTUnwrap(encoded?["notify"] as? [String: Any])
        XCTAssertTrue(notify["level"] is NSNull)
    }
    private func fixture() -> WorkSnapshotValue {
        WorkSnapshotValue(
            project: "App",
            containers: [
                WorkContainerValue(ref: "h_build001", type: "handoff", state: "active", title: "Build the work items", open: 2,
                                   total: 3, members: [
                                       WorkRowValue(ref: "h_build001:t1", state: "done", type: "task", worker: "claude ae3ac312",
                                                    title: "The store and the journal", slot: "t1"),
                                       WorkRowValue(ref: "h_build001:t2", state: "active", type: "task", worker: "claude ae3ac312",
                                                    title: "The hub's Work screen", slot: "t2"),
                                       WorkRowValue(ref: "w_tracker01", state: "open", type: "task", title: "Pull from the tracker", slot: "t3",
                                                    pairings: [.init(connector: "tracker", displayName: "Issue desk", remoteKey: "TASK-42",
                                                                     state: .drift, driftDirection: .remote)]),
                                   ], pairings: [.init(connector: "tracker", displayName: "Issue desk", remoteKey: "PLAN-12", state: .synced)]),
            ],
            triage: [
                WorkTriageValue(ref: "w_spot0001", group: "spotted", type: "bug", state: "spotted",
                                title: "The widget counts lag a write", where: "src/hub/lib/widget/tasks.ts:120",
                                why: "the cache key misses a pairing change", severity: "high",
                                pairings: [.init(connector: "tracker", displayName: "Issue desk", remoteKey: "BUG-17",
                                                 state: .drift, driftDirection: .local),
                                           .init(connector: "mirror", remoteKey: "COPY-18", state: .held)]),
                WorkTriageValue(ref: "w_spot0002", group: "spotted", type: "idea", state: "spotted",
                                title: "Group spotted items by file"),
                WorkTriageValue(ref: "w_reop0001", group: "reopened-no-worker", type: "task", state: "reopened",
                                title: "Parity test misses the dismissed scope"),
            ]
        )
    }

    private func settle(file: StaticString = #filePath, line: UInt = #line, _ condition: () -> Bool) async {
        let deadline = ContinuousClock.now + .seconds(3)
        while !condition() && ContinuousClock.now < deadline {
            try? await Task.sleep(for: .milliseconds(10))
        }
        XCTAssertTrue(condition(), "Work model did not settle", file: file, line: line)
    }

    private func awaitSnapshot(_ model: WorkScreenModel, trigger: () -> Void) async {
        let received = expectation(description: "Work snapshot published")
        let watch = model.$snapshot.dropFirst().compactMap { $0 }.first().sink { _ in received.fulfill() }
        trigger()
        await fulfillment(of: [received], timeout: 3)
        watch.cancel()
    }

    // MARK: - Sessions, label looks, the web's settings and the worker facet

    private static let titledSession = "a1b2c3d4-1111-4222-8333-444455556666"
    private static let otherSession = "e5f6a7b8-9999-4aaa-8bbb-ccccdddd0001"
    private static let savedLooks = Data(#"{"v":1,"kinds":{"severity":{"high":{"color":"chart-3","icon":"zap","fill":"solid"}}}}"#.utf8)
    private static let savedSettings = Data(#"""
        {"global":{"labels":{"fill":"outline"},"activityTime":"relative"},"projects":{"Other":{"labels":{"fill":"solid"}}}}
        """#.utf8)

    private func session(_ id: String, title: String?, project: String = "App") -> WorkSessionValue {
        WorkSessionValue(sessionId: id, harness: "claude-code", harnessLabel: "Claude Code", title: title, project: project,
                         items: 1, projects: [project])
    }

    /// The index rows of the worker facet: one per kind of worker label, and one nobody claimed.
    private let workerRows = [
        WorkRowValue(ref: "w_alpha001", state: "open", type: "task", worker: "claude-code a1b2c3d4", title: "Made by the titled session"),
        WorkRowValue(ref: "w_alpha002", state: "active", type: "bug", worker: "codex e5f6a7b8", title: "Made by another session"),
        WorkRowValue(ref: "w_alpha003", state: "open", type: "task", worker: "Owner · web", title: "Claimed by the owner"),
        WorkRowValue(ref: "w_alpha004", state: "open", type: "task", title: "Nobody claimed it"),
    ]

    func testTheModelPublishesTheSessionsAndAWorldWithTheSavedLooksWhenAProjectOpens() async throws {
        let source = FakeWorkSource(fixture())
        source.sessionRows = [session(Self.titledSession, title: "Tidy the parser")]
        source.documents = ["web.labels": Self.savedLooks, "web.settings": Self.savedSettings]
        let model = WorkScreenModel(source: source, reloadInterval: 0.2, settle: 0.05)
        var worlds = 0
        let watch = model.$labelWorld.dropFirst().sink { _ in worlds += 1 }
        defer { watch.cancel() }
        await awaitSnapshot(model) { model.activate() }
        await model.looksRead?.value
        XCTAssertEqual(source.sessionProjects, ["App"], "a project that opens reads its own sessions once")
        XCTAssertEqual(source.documentReads, [["web.labels", "web.settings"]])
        XCTAssertEqual(model.sessions.map(\.sessionId), [Self.titledSession])
        XCTAssertEqual(WorkSessionFace(actor: nil, label: "claude-code a1b2c3d4", sessions: model.sessions).name,
                       "Tidy the parser", "a row's worker label reads by the session's title")
        XCTAssertEqual(model.webSettings.labelFill, .outline)
        XCTAssertEqual(model.webSettings.historyTime, .relative)
        XCTAssertEqual(model.labelWorld.look(.severity, "high"), WorkLabelLook(color: "chart-3", icon: "zap", fill: .solid),
                       "a saved look wins")
        XCTAssertEqual(model.labelWorld.paint(.severity, "high"), "chart-3", "a saved colour is the one drawn")
        XCTAssertEqual(WorkLabelWorld.empty.paint(.severity, "critical"), "danger", "critical is red, not its calm look")
        XCTAssertEqual(WorkLabelWorld.empty.paint(.type, "bug"), WorkLabelWorld.empty.look(.type, "bug").color)
        let calm = Data(#"{"global":{"labels":{"severityColors":"calm"}}}"#.utf8)
        XCTAssertEqual(WorkLabelWorld(doc: .empty, projects: [], fill: .soft,
                                      severityColors: WorkWebSettings(jsonData: calm).severityColors)
                           .paint(.severity, "critical"), "chart-4", "the calm colouring draws the generated look")
        XCTAssertEqual(model.labelWorld.look(.type, "bug").fill, .outline, "a value with no saved look takes the web's fill")
        XCTAssertEqual(model.labelWorld, WorkLabelWorld(doc: WorkLabelsDoc(jsonData: Self.savedLooks),
                                                        projects: ["App", "Other"], fill: .outline))

        // A change of the store reads the list again, not the sessions or the looks.
        await awaitSnapshot(model) {
            source.snapshotValue.triage.removeLast()
            source.tick()
        }
        XCTAssertEqual(source.sessionProjects, ["App"])

        // The screen shows again after time away: one more read, and equal documents build no new world.
        let built = worlds
        model.setVisible(false)
        model.setVisible(true)
        await model.looksRead?.value
        XCTAssertEqual(source.sessionProjects, ["App", "App"])
        XCTAssertEqual(worlds, built, "equal documents and project names keep the world")

        // Another project takes its own settings at once and reads its own sessions.
        source.sessionRows = []
        model.project = "Other"
        XCTAssertEqual(model.webSettings.labelFill, .solid, "a project's own value wins over the global one")
        XCTAssertEqual(model.labelWorld.look(.type, "bug").fill, .solid)
        await model.looksRead?.value
        XCTAssertEqual(source.sessionProjects.last, "Other")
        XCTAssertEqual(model.sessions, [])
        model.deactivate()
    }

    func testAWorkerFilterKeepsThatWorkersRowsByIdLabelOrNameAndClears() async throws {
        let empty = WorkSnapshotValue(project: "App", containers: [], triage: [
            WorkTriageValue(ref: "w_spot0101", group: "spotted", type: "bug", state: "spotted", title: "Seen by the session",
                            worker: "claude-code a1b2c3d4"),
            WorkTriageValue(ref: "w_spot0102", group: "spotted", type: "bug", state: "spotted", title: "Seen by another",
                            worker: "codex e5f6a7b8"),
        ])
        func shown(_ worker: String?) -> [String] {
            var filter = WorkFilter.default
            filter.worker = worker
            let found = WorkItemsProjection(snapshot: empty, filter: filter, index: workerRows)
            return found.spotted.map(\.ref) + found.other.map(\.ref)
        }
        XCTAssertEqual(shown(Self.titledSession), ["w_spot0101", "w_alpha001"], "a whole id finds the rows of its short id")
        XCTAssertEqual(shown("claude-code a1b2c3d4"), ["w_spot0101", "w_alpha001"])
        XCTAssertEqual(shown(Self.otherSession.uppercased()), ["w_spot0102", "w_alpha002"])
        XCTAssertEqual(shown("owner · WEB"), ["w_alpha003"], "a name matches by its words")
        XCTAssertEqual(shown("dana"), [])

        let source = FakeWorkSource(fixture())
        source.listRows = workerRows
        let model = WorkScreenModel(source: source, reloadInterval: 0.2, settle: 0.05)
        await awaitSnapshot(model) { model.activate() }
        model.showWorker("  \(Self.titledSession) ")
        XCTAssertEqual(model.filter.worker, Self.titledSession)
        XCTAssertTrue(model.filter.isActive)
        XCTAssertTrue(model.filter.requiresIndex, "a container's own worker is in the index")
        await settle { model.results?.other.map(\.ref) == ["w_alpha001"] && model.results?.containers.isEmpty == true }
        model.showWorker("claude ae3ac312")
        await settle { model.results?.containers.first?.members.map(\.ref) == ["h_build001:t2"] }
        XCTAssertEqual(model.results?.other, [])
        model.showWorker(" ")
        XCTAssertNil(model.filter.worker, "blank words clear the facet")
        model.showWorker("dana")
        model.showWorker(nil)
        XCTAssertEqual(model.filter, .default)
        model.pane = .notify
        model.showWorker("dana")
        XCTAssertEqual(model.pane, .items, "the facet shows in the item list")
        model.deactivate()
    }

    func testAFailedSessionsReadKeepsTheListTheLastSessionsAndTheLooks() async throws {
        let source = FakeWorkSource(fixture())
        source.sessionRows = [session(Self.titledSession, title: "Tidy the parser")]
        source.documents = ["web.labels": Self.savedLooks, "web.settings": Self.savedSettings]
        let model = WorkScreenModel(source: source, reloadInterval: 0.2, settle: 0.05)
        await awaitSnapshot(model) { model.activate() }
        await model.looksRead?.value
        let sessions = model.sessions, world = model.labelWorld, settings = model.webSettings
        XCTAssertFalse(sessions.isEmpty)

        source.sessionsToFail = 1
        source.documentsToFail = 1
        model.setVisible(false)
        model.setVisible(true)
        await model.looksRead?.value
        XCTAssertEqual(source.sessionProjects.count, 2)
        XCTAssertEqual(model.sessions, sessions, "a failed read keeps the last sessions of the project")
        XCTAssertEqual(model.labelWorld, world)
        XCTAssertEqual(model.webSettings, settings)
        XCTAssertNil(model.failure, "the list sets no failure for the names")
        XCTAssertNil(model.listFailure)
        await settle { model.snapshot != nil && !model.isLoading }
        XCTAssertNil(model.failure)

        // Retry reads them again while the last read failed; a reload with nothing failed does not.
        model.reload()
        await model.looksRead?.value
        XCTAssertEqual(source.sessionProjects.count, 3)
        model.reload()
        await model.looksRead?.value
        XCTAssertEqual(source.sessionProjects.count, 3)

        // A project whose first read fails names nobody: the sessions of App are not those of Other.
        source.sessionsToFail = 1
        model.project = "Other"
        await model.looksRead?.value
        XCTAssertEqual(model.sessions, [])
        XCTAssertEqual(model.labelWorld.look(.severity, "high").color, "chart-3", "the looks are the store's, not a project's")
        XCTAssertNil(model.failure)
        model.deactivate()
    }

    func testTheModelLoadsTheFirstProjectReloadsOnAChangeAndRunsAWrite() async throws {
        let source = FakeWorkSource(fixture())
        let model = WorkScreenModel(source: source, reloadInterval: 0.2, settle: 0.05)
        await awaitSnapshot(model) { model.activate() }
        XCTAssertEqual(model.project, "App")
        XCTAssertEqual(model.snapshot?.spotted.count, 2)
        XCTAssertEqual(model.snapshot?.reopened.count, 1)

        let before = source.reads
        source.snapshotValue.triage.removeAll { $0.group == "reopened-no-worker" }
        await awaitSnapshot(model) { source.tick() }
        XCTAssertGreaterThan(source.reads, before, "a change of the store reloads the screen")

        await model.perform(.drop(ref: "w_spot0002", why: "not worth it"))
        XCTAssertEqual(source.performed, [.drop(ref: "w_spot0002", why: "not worth it")])
        XCTAssertEqual(model.notice, WorkActionOutcome(ok: true, message: "Dropped: Group spotted items by file"))
        XCTAssertTrue(model.pending.isEmpty)
        model.deactivate()
    }

    /// A select shows the row's own fields at once (the inspector's first frame) and says how it came, so the list
    /// knows whether to scroll.
    func testASelectShowsTheRowsOwnFieldsAtOnceAndKnowsHowItCame() async throws {
        let source = FakeWorkSource(fixture())
        let model = WorkScreenModel(source: source, reloadInterval: 0.2, settle: 0.05)
        await awaitSnapshot(model) { model.activate() }
        defer { model.deactivate() }
        let row = try XCTUnwrap(model.snapshot?.spotted.first)
        model.select(row.ref, origin: .click)
        XCTAssertEqual(model.itemPreview?.id, row.ref)
        XCTAssertEqual(model.itemPreview?.title, row.title)
        XCTAssertEqual(model.itemPreview?.fields?["where"], row.where)
        XCTAssertEqual(model.selectionOrigin, .click)
        model.moveSelection(1)
        XCTAssertEqual(model.selectionOrigin, .keyboard)
        XCTAssertEqual(model.itemPreview?.id, model.itemRef)
        model.openItem(row.ref)
        XCTAssertEqual(model.selectionOrigin, .route)
        model.closeItem()
        XCTAssertNil(model.itemPreview)
    }

    /// The triage reply carries who spotted an item, in which harness and when; the row shows them at its end.
    func testATriageRowCarriesItsMakerHarnessAndAge() throws {
        let json = #"{"ref":"w_spot0009","group":"spotted","type":"bug","state":"spotted","title":"Row jumps","#
            + #""spottedBy":"review agent","spottedHarness":"codex","createdTs":"2026-12-09T10:15:00.123Z","next":[]}"#
        let value = try JSONDecoder().decode(WorkTriageValue.self, from: Data(json.utf8))
        XCTAssertEqual(value.spottedHarness, "codex")
        XCTAssertEqual(value.createdTs, "2026-12-09T10:15:00.123Z")
        let spotter = try XCTUnwrap(value.spotter)
        XCTAssertTrue(spotter.tooltip.hasPrefix("Spotted by review agent in Codex, "), spotter.tooltip)
        XCTAssertNil(WorkTriageValue(ref: "w_x", group: "spotted", type: "bug", state: "spotted", title: "x").spotter)
    }

    /// What an integration filed says where it came from, in the words of `originText`, and names no spotter.
    func testARowSaysWhichIntegrationFoundItAndWhere() throws {
        let origin = #""origin":{"label":"Teams","glyph":"chat","who":{"name":"Bob Example","self":false},"#
            + #""place":"Pier group","link":null,"at":"2026-12-31T10:00:00.000Z"}"#
        let json = #"{"ref":"w_spot0010","group":"spotted","type":"task","state":"spotted","title":"Check the invoice","#
            + #""spottedBy":"intake:teams","createdTs":"2026-12-31T12:00:00Z","next":[],\#(origin)}"#
        let value = try JSONDecoder().decode(WorkTriageValue.self, from: Data(json.utf8))
        XCTAssertEqual(value.origin?.words, "from Bob Example in Teams · Pier group")
        XCTAssertNil(value.spotter?.by)

        let meeting = WorkOriginValue(label: "Meetings", glyph: "meeting", place: "Harbor sync", at: "2026-12-31T10:00:00Z")
        XCTAssertEqual(meeting.words, "Meetings · Harbor sync")
        let own = WorkOriginValue(label: "Teams", glyph: "chat", who: .init(name: "Alice Example", isSelf: true),
                                  place: "Crew chat", at: "2026-12-31T10:00:00Z")
        XCTAssertEqual(own.words, "you said it in Crew chat")

        let snapshot = WorkSnapshotValue(project: "App", containers: [], triage: [value])
        let suite = "genesiskit-tests-work-source-\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let preferences = WorkOutlinePreferences(store: defaults)
        preferences.dragToMove = false
        for oneLine in [false, true] {
            preferences.oneLineRows = oneLine
            let list = WorkItemsView(snapshot: snapshot, projection: WorkItemsProjection(snapshot: snapshot),
                                     filter: .default, selection: nil, pending: [],
                                     outlinePreferences: preferences, select: { _ in },
                                     toggleExpansion: { _, _ in }, showMore: {}, clearFilters: {}, retryIndex: {},
                                     perform: { _ in true })
            let drawn = try render(list.frame(width: 900, alignment: .topLeading), name: "work-row-source-\(oneLine)")
            XCTAssertTrue(drawn.contains("Pier group"), "one line \(oneLine):\n\(drawn)")
            XCTAssertFalse(drawn.contains("intake"), "the stamp never shows:\n\(drawn)")
        }
    }

    /// The create sheet's fields become one `work.add`; the new item opens, and a refusal keeps the store's words.
    func testACreateIsOneAddThatOpensTheNewItemAndKeepsARefusalsWords() async throws {
        var item = WorkNewItem(type: "bug", title: "  Row jumps on a click  ", project: "App", parent: "w_feat0001",
                               severity: "high", tags: ["ui", "perf"], for: "", start: "2026-12-10", due: nil, estimate: 1.5,
                               body: "Steps")
        let params = try LiveWorkSource.addParams(item)
        XCTAssertEqual(params.title, "Row jumps on a click")
        XCTAssertEqual(params.type?.rawValue, "bug")
        XCTAssertEqual(params.severity?.rawValue, "high")
        XCTAssertEqual(params.tags, ["ui", "perf"])
        XCTAssertNil(params.for, "an empty field is left out")
        XCTAssertEqual(params.start, "2026-12-10")
        XCTAssertEqual(params.estimate, 1.5)
        XCTAssertEqual(params.call?.project, "App")
        item.type = "nonsense"
        XCTAssertThrowsError(try LiveWorkSource.addParams(item))

        let source = FakeWorkSource(fixture())
        let model = WorkScreenModel(source: source, reloadInterval: 0.2, settle: 0.05)
        await awaitSnapshot(model) { model.activate() }
        defer { model.deactivate() }
        let new = WorkNewItem(title: "Fold the archive", project: "App", tags: ["ui"])
        source.writeResult = WorkActionOutcome(ok: false, message: "A title is needed")
        let refused = await model.create(new)
        XCTAssertEqual(refused, "A title is needed")
        XCTAssertNil(model.itemRef)
        source.writeResult = WorkActionOutcome(ok: true, message: "Added", created: "w_new00001")
        let added = await model.create(new)
        XCTAssertNil(added)
        XCTAssertEqual(source.performed.last, .create(new))
        XCTAssertEqual(model.itemRef, "w_new00001", "the new item opens")
        XCTAssertEqual(model.notice?.message, "Added “Fold the archive”")
        XCTAssertEqual(WorkScreenAction.create(new).refs, [])
        XCTAssertEqual(WorkScreenAction.setTags(ref: "w_a", tags: []).done, "Tags saved")
    }

    /// The tag picker lists the saved tags without a word (every tag while none is saved), never a chosen tag, and
    /// offers "Create" only for a word that is no tag yet; the registry query asks for every tag without a word.
    func testTheTagPickerOffersSavedTagsFirstAndCreatesOnlyANewWord() {
        let found = [WorkTagValue(name: "perf", usages: 9, open: 4), WorkTagValue(name: "UI", saved: true, usages: 3, open: 3),
                     WorkTagValue(name: "docs", saved: true, usages: 1, open: 0)]
        XCTAssertEqual(WorkTagPicker.choices(found, chosen: ["docs"], query: ""), [.tag(found[1])])
        let adHoc = [WorkTagValue(name: "perf", usages: 9, open: 4), WorkTagValue(name: "ci", usages: 2, open: 2)]
        XCTAssertEqual(WorkTagPicker.choices(adHoc, chosen: [], query: "").count, 2, "no tag is saved: every tag shows")
        XCTAssertEqual(WorkTagPicker.choices(found, chosen: [], query: "ui"), [.tag(found[1]), .tag(found[2]), .tag(found[0])],
                       "a word keeps every match the registry sent, saved first; an existing name offers no Create")
        XCTAssertEqual(WorkTagPicker.choices([], chosen: [], query: "flaky"), [.create("flaky")])
        XCTAssertEqual(WorkTagPicker.choices([], chosen: ["Flaky"], query: "flaky"), [], "a chosen tag in any case is known")
        XCTAssertEqual(WorkTagPicker.counts(found[0]), "9 items, 4 open")
        XCTAssertEqual(LiveWorkSource.tagsParams(project: "App", query: " ").all, true)
        let typed = LiveWorkSource.tagsParams(project: nil, query: "ui")
        XCTAssertEqual(typed.q, "ui")
        XCTAssertNil(typed.all)
        XCTAssertEqual(WorkCreateSheet.hours("1,5"), 1.5)
        XCTAssertNil(WorkCreateSheet.hours("soon"))
        var parts = DateComponents()
        parts.year = 2026; parts.month = 3; parts.day = 7; parts.hour = 23
        XCTAssertEqual(WorkCreateSheet.day(Calendar.current.date(from: parts)), "2026-03-07")
    }

    /// ⌘-click adds and removes rows, ⇧-click takes the run of shown rows from the anchor, ⌘A takes every shown row, a
    /// verb on the selection is one call for all of its rows and ends it, and a plain click goes back to one row.
    func testAMultiRowSelectionTogglesExtendsSelectsAllAndActsInOneCall() async throws {
        let source = FakeWorkSource(fixture())
        let model = WorkScreenModel(source: source, reloadInterval: 0.2, settle: 0.05)
        await awaitSnapshot(model) { model.activate() }
        defer { model.deactivate() }
        let shown = model.visibleRefs
        XCTAssertGreaterThanOrEqual(shown.count, 4)
        model.click(shown[0])
        XCTAssertEqual(model.itemRef, shown[0])
        XCTAssertFalse(model.isMultiSelection)
        model.click(shown[2], command: true)
        XCTAssertEqual(model.selectedRefs, [shown[0], shown[2]])
        XCTAssertEqual(model.itemRef, shown[0], "the open row stays; the inspector shows the summary")
        model.click(shown[3], shift: true)
        XCTAssertEqual(model.selectedRefs, [shown[2], shown[3]], "⇧ extends from the newest clicked row")
        model.click(shown[2], command: true)
        XCTAssertFalse(model.isMultiSelection, "one row left is a single selection")
        XCTAssertEqual(model.itemRef, shown[3])
        model.selectAllShown()
        XCTAssertEqual(model.selectedRefs, shown)
        XCTAssertEqual(model.selectedItems.count, shown.count)
        let spotted = model.selectedItems.filter { $0.state == "spotted" }.map(\.id)
        XCTAssertEqual(spotted.count, 2)
        await model.perform(.acceptMany(refs: spotted))
        XCTAssertEqual(source.performed.last, .acceptMany(refs: spotted))
        XCTAssertEqual(model.notice?.message, "Accepted 2 items")
        XCTAssertFalse(model.isMultiSelection, "a verb on the selection ends it")
        model.selectAllShown()
        model.filter = WorkFilter(text: "parse", states: [])
        XCTAssertFalse(model.isMultiSelection, "a new filter ends a selection the reader may not see")
        model.selectAllShown()
        model.click(shown[1])
        XCTAssertFalse(model.isMultiSelection)
        XCTAssertEqual(model.itemRef, shown[1])
        let items = [WorkItemDetail.Item(id: "a", title: "A", type: "bug", state: "fixed"),
                     WorkItemDetail.Item(id: "b", title: "B", type: "bug", state: "fixed"),
                     WorkItemDetail.Item(id: "c", title: "C", type: "idea", state: "spotted")]
        XCTAssertEqual(WorkSelectionSummary.states(items, unread: 1), "2 fixed · 1 spotted · 1 not read")
        XCTAssertEqual(WorkScreenAction.dropMany(refs: ["a", "b"], why: "x").refs, ["a", "b"])
    }

    /// "Move to" in a window that never becomes key: typing searches every project, Down highlights the other
    /// project's item and Return picks it.
    func testMoveToSearchesEveryProjectByKeysInAWindowThatIsNeverKey() async throws {
        let (snapshot, outline) = planFixture()
        let source = FakeWorkSource(snapshot)
        source.outlineValue = outline
        source.found = [WorkRowValue(ref: "w_ship0001", state: "open", type: "feature", title: "Ship the other app",
                                     project: "Other")]
        let suite = "work-move-keys-\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let model = planModel(source, defaults: defaults)
        await awaitSnapshot(model) { model.activate() }
        defer { model.deactivate() }
        var picked: String?
        let picker = WorkMovePicker(targets: model.moveTargets(for: "w_feat0002"), project: "App", current: "w_epic0001",
                                    search: { try await model.searchMoveTargets(for: "w_feat0002", query: $0) },
                                    pick: { picked = $0 }, cancel: {})
        let window = QuietWindow(AnyView(picker.environment(\.colorScheme, .dark)), size: NSSize(width: 360, height: 480))
        defer { window.close() }
        window.claimKey()
        await window.settle(0.4)
        XCTAssertNotNil(window.editingText, "the find field takes the keys when the chooser opens")
        window.type("ship")
        await settle { source.findQueries.contains("ship") }
        await window.settle(0.3)
        window.press(.down)
        await window.settle(0.1)
        window.press(.returnKey)
        await window.settle(0.1)
        XCTAssertEqual(picked, "w_ship0001", "Return picks the other project's item the search found")
    }

    /// The widget's Tasks tab "Waits for me" in a window that never becomes key: it lists the fixed items of every
    /// project, and Confirm all confirms them in one call.
    func testTheWidgetsWaitsForMeTabListsTheFixedItemsAndConfirmsThemInOneCall() async throws {
        let source = FakeWorkSource(fixture())
        source.awaiting = [
            WorkRowValue(ref: "w_fix0001", state: "fixed", type: "bug", title: "The badge lags a write", project: "App"),
            WorkRowValue(ref: "w_fix0002", state: "fixed", type: "task", title: "Wire the count", project: "Other"),
        ]
        let empty = Data(#"{"tasks":[],"total":0,"activeCount":0,"truncated":false,"sourcePath":"/x","sourceStamp":"s","projects":[],"sessions":[]}"#.utf8)
        let store = WidgetTasksStore(request: { _ in empty })
        FrameProbe.reset()
        FrameProbe.enabled = true
        defer { FrameProbe.enabled = false; FrameProbe.reset() }
        let size = NSSize(width: 432, height: 640)
        let window = QuietWindow(AnyView(WidgetTasksModuleView(store: store, presentation: .expanded, awaitingSource: source)
            .frame(width: size.width, height: size.height).environment(\.colorScheme, .dark)), size: size)
        defer { window.close() }
        window.claimKey()
        await window.settle(0.5)
        // A hidden window has no accessibility tree, so the clicks go where the frame probes say the controls are.
        let tabs = try XCTUnwrap(FrameProbe.frames["tasks.status-tabs"], "the status tabs")
        let height = try XCTUnwrap(window.window.contentView?.bounds.height)
        XCTAssertTrue(source.awaitingProjects.isEmpty, "nothing reads Work before the tab is chosen")
        // "Waits for me" is the last segment.
        await window.click(at: NSPoint(x: tabs.maxX - 14, y: height - tabs.midY))
        await settle { !source.awaitingProjects.isEmpty }
        XCTAssertEqual(source.awaitingProjects, [nil], "every project while none is chosen")
        await window.settle(0.3)
        let all = try XCTUnwrap(FrameProbe.frames["tasks.awaiting.confirm-all"], "Confirm all 2")
        await window.click(at: NSPoint(x: all.midX, y: height - all.midY))
        await settle { source.performed.count == 1 }
        XCTAssertEqual(source.performed.first, .confirm(refs: ["w_fix0001", "w_fix0002"]))
    }


    func testAFailedChangeReloadRetriesWithoutAnotherWrite() async {
        let source = FakeWorkSource(fixture())
        let model = WorkScreenModel(source: source, reloadInterval: 0.2, settle: 0.05)
        await awaitSnapshot(model) { model.activate() }
        defer { model.deactivate() }
        let before = source.reads
        source.readsToFail = 1
        source.tick()
        await settle { model.failure != nil }
        XCTAssertEqual(source.reads, before + 1)
        await settle { source.reads >= before + 2 && model.failure == nil }
        XCTAssertEqual(source.reads, before + 2)
        XCTAssertNil(model.failure)
    }

    /// Every session writes the store, and a reload costs the service about 1.3 s of CPU: a burst is one reload, a
    /// hidden screen reloads nothing, and the first look after that reloads once.
    func testABurstOfChangesIsOneReloadAndAHiddenScreenWaits() async throws {
        let source = FakeWorkSource(fixture())
        let model = WorkScreenModel(source: source, reloadInterval: 0.4, settle: 0.1)
        await awaitSnapshot(model) { model.activate() }
        let first = source.reads
        source.projectNames.append("Third")
        source.snapshotValue.triage.removeAll { $0.group == "reopened-no-worker" }

        await awaitSnapshot(model) {
            for _ in 0..<20 { source.tick() }
        }
        try await Task.sleep(for: .milliseconds(600))
        XCTAssertEqual(source.reads - first, 1, "twenty changes in 0.1 s are one reload")
        XCTAssertEqual(model.changeReloads, 1)
        XCTAssertEqual(model.projects, ["App", "Other", "Third"])
        XCTAssertEqual(model.project, "App")

        model.setVisible(false)
        let hidden = source.reads
        source.projectNames.removeLast()
        source.snapshotValue = fixture()
        for _ in 0..<5 { source.tick() }
        try await Task.sleep(for: .milliseconds(700))
        XCTAssertEqual(source.reads, hidden, "nothing reloads while nobody can see the screen")

        XCTAssertEqual(model.projects, ["App", "Other", "Third"])
        await awaitSnapshot(model) { model.setVisible(true) }
        XCTAssertEqual(model.projects, ["App", "Other"])
        try await Task.sleep(for: .milliseconds(600))
        XCTAssertEqual(source.reads - hidden, 1, "the first look reads what changed meanwhile, once")

        model.setVisible(false)
        model.setVisible(true)
        try await Task.sleep(for: .milliseconds(600))
        XCTAssertEqual(source.reads - hidden, 2, "the stream was stopped while hidden, so each return reads once")
        model.deactivate()
    }

    func testAnEqualLiveReadPublishesNothingAndKeepsTheSnapshot() async throws {
        let source = FakeWorkSource(fixture())
        let model = WorkScreenModel(source: source, reloadInterval: 0, settle: 0)
        model.activate()
        defer { model.deactivate() }
        await settle { model.snapshot != nil }
        var publications = 0
        let observer = model.objectWillChange.sink { publications += 1 }
        defer { observer.cancel() }
        source.holdNextRead = true
        source.tick()
        await settle { source.resumeRead != nil }
        XCTAssertFalse(model.isFirstLoad)
        XCTAssertFalse(model.isLoading)
        let start = CFAbsoluteTimeGetCurrent()
        try XCTUnwrap(source.resumeRead).resume()
        await model.finishCurrentRead()
        let elapsed = (CFAbsoluteTimeGetCurrent() - start) * 1000
        print(String(format: "Work unchanged fixture read applied in %.3f ms, including task resumption", elapsed))
        XCTAssertEqual(publications, 0)
    }

    func testEndedStreamReconnectsAndReadsOnce() async {
        let source = FakeWorkSource(fixture())
        let model = WorkScreenModel(source: source, reloadInterval: 0, settle: 0, retryDelays: [])
        model.activate()
        defer { model.deactivate() }
        await settle { model.snapshot != nil }
        let reads = source.reads
        source.end()
        let stopped = WorkLiveState.stopped(reason: "The GenesisTools service stopped.")
        await settle { model.live == stopped }
        XCTAssertEqual(model.live, stopped)
        model.reconnect()
        XCTAssertEqual(model.live, .live)
        await settle { source.reads > reads }
        XCTAssertEqual(source.subscriptions, 2)
        XCTAssertEqual(source.reads, reads + 1)
    }

    func testRetriesStopAfterThreeFailuresAndManualReconnectRestartsTheStream() async {
        let source = FakeWorkSource(fixture())
        let model = WorkScreenModel(source: source, retryDelays: [0, 0, 0])
        source.serviceDown = true
        model.activate()
        defer { model.deactivate() }
        let stopped = WorkLiveState.stopped(reason: "The GenesisTools service stopped.")
        await settle { source.subscriptions >= 4 && model.live == stopped }
        XCTAssertEqual(source.subscriptions, 4)
        source.serviceDown = false
        model.reconnect()
        XCTAssertEqual(source.subscriptions, 5)
        XCTAssertEqual(model.live, .live)
    }

    func testSlowTickAndWriteAcknowledgmentWhileTheRefreshIsStillRunning() async {
        let source = FakeWorkSource(fixture())
        let model = WorkScreenModel(source: source, reloadInterval: 0, settle: 0, catchUpDelay: 0.01)
        model.activate()
        defer { model.deactivate() }
        await settle { model.snapshot != nil }
        source.holdNextRead = true
        source.tick()
        await settle { model.live == .catchingUp }
        XCTAssertEqual(model.live, .catchingUp)
        XCTAssertFalse(model.isLoading)
        // The write starts while the tick's read is held. Its preview and its pending flag outlive that read.
        source.holdWrite = true
        let acknowledged = expectation(description: "Write acknowledged during the held refresh")
        let write = Task {
            let saved = await model.write(.accept(ref: "w_spot0002"))
            XCTAssertTrue(saved)
            acknowledged.fulfill()
        }
        await settle { source.resumeWrite != nil }
        XCTAssertTrue(model.pending.contains("w_spot0002"))
        source.resumeRead?.resume()
        await settle { model.live == .live }
        XCTAssertTrue(model.pending.contains("w_spot0002"))
        XCTAssertEqual(model.snapshot?.triage.first { $0.ref == "w_spot0002" }?.state, "open")
        source.holdNextRead = true
        source.snapshotValue = source.snapshotValue.previewing(["w_spot0002": "open"])
        source.resumeWrite?.resume()
        // The service's answer ends the write. Its own readback is still held and the acknowledged state stays shown.
        await settle { source.resumeRead != nil }
        await fulfillment(of: [acknowledged], timeout: 1)
        XCTAssertNotNil(source.resumeRead)
        XCTAssertTrue(model.pending.isEmpty)
        XCTAssertEqual(model.snapshot?.triage.first { $0.ref == "w_spot0002" }?.state, "open")
        source.resumeRead?.resume()
        await write.value
        await model.finishCurrentRead()
        XCTAssertTrue(model.pending.isEmpty)
        XCTAssertEqual(model.snapshot?.triage.first { $0.ref == "w_spot0002" }?.state, "open")
    }

    func testWorkNoticeHistoryEvictsBothCopiesOfTheOldestOutcome() async {
        let model = WorkScreenModel(source: FakeWorkSource(fixture()))
        model.project = "App"
        for index in 0..<9 {
            _ = await model.write(.accept(ref: "w_fixture\(index)"))
        }
        XCTAssertEqual(model.notices.count, 8)
        XCTAssertEqual(model.notices.first?.ref, "w_fixture1")
        XCTAssertEqual(model.noticeStack.notices.count, 8)
        model.clearNotice()
        XCTAssertEqual(model.notices.last?.ref, "w_fixture7")
        XCTAssertEqual(model.noticeStack.notices.count, 7)
    }

    func testTheItemsPaneShowsHandoffsSpottedByTypeAndReopened() throws {
        let view = WorkItemsView(snapshot: fixture(), pending: [], expandAll: true) { _ in false }
            .frame(width: 760)
        let text = try render(view, name: "work-items")
        for expected in ["Handoffs and epics", "Build the work items", "2 of 3 open", "The hub's Work screen",
                         "Spotted", "1 bug", "The widget counts lag a write", "1 idea",
                         "Reopened, nobody working", "Parity test misses", "Issue desk", "TASK-42", "Remote drift",
                         "BUG-17", "Local drift", "mirror", "COPY-18", "Held", "PLAN-12", "Synced"] {
            XCTAssertTrue(text.contains(expected), "missing \(expected) in:\n\(text)")
        }
        for verb in ["Accept", "Finish", "Drop", "Reopen"] { XCTAssertTrue(text.contains(verb), text) }
        XCTAssertFalse(text.contains("w_spot0001"), text)
        XCTAssertFalse(text.contains("h_build001"), text)
    }

    func testARefusedWriteKeepsItsOwnNoticeAndDoesNotReportSuccessToTheReasonForm() async throws {
        let source = FakeWorkSource(fixture())
        let model = WorkScreenModel(source: source)
        model.activate()
        defer { model.deactivate() }
        await settle { model.snapshot != nil }
        source.writeResult = WorkActionOutcome(ok: false, message: "Fixture backend refused the write")
        let refused = await model.write(.drop(ref: "w_spot0001", why: "Superseded by a new design"))
        XCTAssertFalse(refused)
        let first = try XCTUnwrap(model.notices.first)
        XCTAssertEqual(first.failure?.log, source.writeResult?.message)
        XCTAssertFalse(first.outcome.message.contains("Fixture backend"))
        source.writeResult = nil
        let saved = await model.write(.accept(ref: "w_spot0002"))
        XCTAssertTrue(saved)
        XCTAssertEqual(model.notices.map(\.ref), ["w_spot0001", "w_spot0002"])
        model.clearNotice(first.id)
        XCTAssertEqual(model.notices.map(\.ref), ["w_spot0002"])
    }

    func testReopenDistinguishesTheStateChangeFromDelivery() throws {
        for (outcome, expected) in [("delivered", "received"), ("queued", "queued"), ("nobody-alive", "No worker"), ("unknown", "could not be confirmed")] {
            let receipt = try JSONDecoder().decode(LiveWorkSource.ReopenData.self, from: Data("{\"receipt\":{\"outcome\":\"\(outcome)\"}}".utf8))
            XCTAssertTrue(receipt.message.hasPrefix("Reopened"))
            XCTAssertTrue(receipt.message.contains(expected))
        }
    }

    func testReasonDraftClearsOnlyAfterAcceptanceOfTheTextStillInTheEditor() async {
        var draft = "  Evidence from the test\n"
        let binding = Binding(get: { draft }, set: { draft = $0 })
        let refused = await WorkReasonButton.saveDraft(binding) { value in
            XCTAssertEqual(value, "Evidence from the test")
            return false
        }
        XCTAssertFalse(refused)
        XCTAssertEqual(draft, "  Evidence from the test\n")
        let first = await WorkReasonButton.saveDraft(binding) { _ in draft = "New evidence"; return true }
        XCTAssertTrue(first)
        XCTAssertEqual(draft, "New evidence")
        let second = await WorkReasonButton.saveDraft(binding) { _ in true }
        XCTAssertTrue(second)
        XCTAssertTrue(draft.isEmpty)
    }

    func testFoldingAHandoffKeepsItsOwnPairingVisible() throws {
        let text = try render(WorkItemsView(snapshot: fixture(), pending: []) { _ in false }.frame(width: 600),
                              name: "work-items-folded")
        XCTAssertTrue(text.contains("PLAN-12"), text)
        XCTAssertFalse(text.contains("TASK-42"), text)
    }

    func testFinishedTasksAndAnEmptyHandoffHaveDifferentSummaries() throws {
        var container = fixture().containers[0]
        container.open = 0
        container.members = container.members.map { row in var row = row; row.state = "done"; return row }
        XCTAssertEqual(container.progressLabel, "3 tasks done")
        container.members[0].state = "dropped"
        XCTAssertEqual(container.progressLabel, "3 tasks closed")
        container.total = 0
        container.members = []
        XCTAssertEqual(container.progressLabel, "No tasks")
    }

    func testLongHandoffListsFoldOnlyWhenTriageWouldBeBuriedAndThePreferenceAllowsIt() throws {
        var crowded = fixture()
        crowded.containers = (1...47).map { index in
            WorkContainerValue(ref: "h_group\(index)", type: "handoff", state: "open",
                               title: "Group \(index)", open: 0, total: 0, members: [])
        }
        XCTAssertTrue(HubWorkSections.startsFolded(crowded, preference: true))
        XCTAssertFalse(HubWorkSections.startsFolded(crowded, preference: false))
        let text = try render(WorkItemsView(snapshot: crowded, pending: [], foldedSections: .constant([WorkItemsView.containersTitle])) { _ in false }
            .frame(width: 600), name: "work-items-triage-first")
        XCTAssertFalse(text.contains("Group 47"), text)
        XCTAssertTrue(text.contains("The widget counts lag a write"), text)
        crowded.triage = []
        XCTAssertFalse(HubWorkSections.startsFolded(crowded, preference: true))
    }

    func testTheGeneratedMemberKeepsItsPairingWhenReencodedForTheScreen() throws {
        let bytes = Data("""
        {"ref":"w_member01","title":"Fix the counter","state":"open","type":"task","project":"App",
         "pairings":[{"connector":"tracker","displayName":"Issue desk","enabled":true,"remoteKey":"TASK-42",
                      "state":"drift","driftDirection":"remote","note":"changed outside, owned here: state"}]}
        """.utf8)
        let generated = try JSONDecoder().decode(WorkTreeResultOption0ValueDataContainersItemMembersItem.self, from: bytes)
        let member = try JSONDecoder().decode(WorkRowValue.self, from: JSONEncoder().encode(generated))
        XCTAssertEqual(member.pairings, [.init(connector: "tracker", displayName: "Issue desk", remoteKey: "TASK-42",
                                              state: .drift, driftDirection: .remote, note: "changed outside, owned here: state")])
    }

    func testAnEmptyProjectSaysSoInEachSection() throws {
        let empty = WorkSnapshotValue(project: "Quiet", containers: [], triage: [])
        let text = try render(WorkItemsView(snapshot: empty, pending: []) { _ in false }.frame(width: 600), name: "work-items-empty")
        XCTAssertTrue(text.contains("No open handoff or epic in Quiet"), text)
        XCTAssertTrue(text.contains("Nothing spotted waits for a look"), text)
    }

    // MARK: - Plan tree

    /// An epic with a feature, a handoff below the feature and a task of that handoff (four levels), a second
    /// feature, a handoff at the top with its task, and a loose task.
    private func planFixture() -> (WorkSnapshotValue, WorkOutlineValue) {
        var snapshot = fixture()
        snapshot.containers.append(WorkContainerValue(ref: "w_epic0001", type: "epic", state: "open",
                                                      title: "Plan the outline", open: 2, total: 2, members: []))
        let epic = "w_epic0001", feature = "w_epic0001>w_feat0001", handoff = "w_epic0001>w_feat0001>h_plan0001"
        let outline = WorkOutlineValue(project: "App", nodes: [
            .init(ref: "w_epic0001", type: "epic", title: "Plan the outline", project: "App", children: 2,
                  rollup: .init(total: 4, open: 3, states: ["open": 2, "active": 1, "done": 1])),
            .init(ref: "w_feat0001", state: "active", type: "feature", title: "Show the outline", project: "App",
                  parent: "w_epic0001", key: feature, above: "w_epic0001", via: "parent", depth: 1, children: 1,
                  rollup: .init(total: 2, open: 2)),
            .init(ref: "h_plan0001", type: "handoff", title: "Build the rows", project: "App", parent: "w_feat0001",
                  key: handoff, above: "w_feat0001", via: "parent", depth: 2, rollup: .init(total: 1, open: 1)),
            .init(ref: "w_task0001", title: "Draw the outline rows", project: "App", key: handoff + ">w_task0001",
                  above: "h_plan0001", via: "member", depth: 3),
            .init(ref: "w_feat0002", type: "feature", title: "Keyboard folding", project: "App", parent: "w_epic0001",
                  key: epic + ">w_feat0002", above: "w_epic0001", via: "parent", depth: 1),
            .init(ref: "h_build001", state: "active", type: "handoff", title: "Build the work items", project: "App"),
            .init(ref: "w_tracker01", title: "Pull from the tracker", project: "App", key: "h_build001>w_tracker01",
                  above: "h_build001", via: "member", depth: 1),
            // A loose item that a section of its state shows stays out of the plan tree.
            .init(ref: "w_loose001", state: "spotted", title: "A loose task", project: "App"),
        ])
        return (snapshot, outline)
    }

    func testThePlanTreeAndTheItemPathDecodeFromTheServiceShape() throws {
        let bytes = Data("""
        {"ref":"w_feat0001","state":"active","type":"feature","title":"Show the outline","project":"App",
         "parent":"w_epic0001","children":1,"key":"w_epic0001>w_feat0001","above":"w_epic0001","via":"parent","depth":1,
         "rollup":{"total":2,"open":1,"states":{"open":1,"done":1}},"match":false,"tags":["ux"],"estimate":1.5,
         "updatedTs":"2026-12-07T10:00:00Z","createdTs":"2026-12-06T10:00:00Z","stateSinceTs":"2026-12-07T09:00:00Z",
         "blockedBy":0,"blocks":0,"ready":true}
        """.utf8)
        let generated = try JSONDecoder().decode(WorkOutlineResultOption0ValueDataNodesItem.self, from: bytes)
        let node = try JSONDecoder().decode(WorkOutlineNodeValue.self, from: JSONEncoder().encode(generated))
        XCTAssertEqual(node.key, "w_epic0001>w_feat0001")
        XCTAssertEqual(node.path, ["w_epic0001"])
        XCTAssertEqual(node.rollup, WorkRollupValue(total: 2, open: 1, states: ["open": 1, "done": 1]))
        XCTAssertEqual(node.estimate, 1.5)
        XCTAssertFalse(node.match)
        let root = try JSONDecoder().decode(WorkOutlineValue.self, from: Data("""
        {"truncated":true,"nodes":[{"ref":"w_epic0001","state":"open","type":"epic","title":"Plan the outline",
         "project":"App","children":0,"key":"w_epic0001","above":null,"via":"root","depth":0,
         "rollup":{"total":0,"open":0,"states":{}},"match":true,"tags":[],"updatedTs":"2026-12-07T10:00:00Z"}]}
        """.utf8))
        XCTAssertNil(root.nodes[0].above)
        XCTAssertEqual(root.nodes[0].path, [])
        XCTAssertTrue(root.truncated)

        let detail = try JSONDecoder().decode(WorkItemDetail.self, from: Data("""
        {"item":{"id":"w_feat0001","title":"Show the outline","type":"feature","state":"active","project":"App"},
         "ancestors":[{"ref":"w_epic0001","state":"open","type":"epic","title":"Plan the outline","project":"App"}],
         "children":[{"ref":"h_plan0001","state":"open","type":"handoff","title":"Build the rows","project":"App",
                      "children":0}],
         "rollup":{"total":2,"open":2,"states":{"open":2}}}
        """.utf8))
        XCTAssertEqual(detail.ancestors.map(\.ref), ["w_epic0001"])
        XCTAssertEqual(detail.children.map(\.ref), ["h_plan0001"])
        XCTAssertEqual(detail.rollup?.open, 2)
    }

    func testMoveSendsAnExplicitNullToRemoveTheParentAndLeavesTheKeyOutToKeepIt() throws {
        func encoded(_ parent: WorkParentChoice?) throws -> [String: Any] {
            let params = LiveWorkSource.moveParams(ref: "w_feat0002", parent: parent, before: nil, after: nil,
                                                   project: "App")
            return try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(params)) as? [String: Any])
        }
        XCTAssertTrue(try encoded(.noParent)["parent"] is NSNull)
        XCTAssertEqual(try encoded(.under("w_feat0001"))["parent"] as? String, "w_feat0001")
        XCTAssertNil(try encoded(nil)["parent"])
        XCTAssertEqual(WorkScreenAction.move(ref: "w_feat0002", parent: .noParent).done, "Parent removed")
        XCTAssertEqual(WorkScreenAction.addChild(parent: "w_feat0001", title: "Fold", type: "task").ref, "w_feat0001")
    }

    func testThePlanTreeShowsEveryLevelWithCountsAndKeepsHandoffsInTheirSection() {
        let (snapshot, outline) = planFixture()
        let items = WorkItemsProjection(snapshot: snapshot, outline: outline, openDepth: 2)
        XCTAssertEqual(items.outline.map(\.ref), ["w_epic0001", "w_feat0001", "h_plan0001", "w_feat0002"],
                       "two levels start open; a handoff at the top and a loose task stay out of the plan tree")
        XCTAssertEqual(items.outline.map(\.isExpanded), [true, true, false, false])
        XCTAssertEqual(items.outline.map(\.isExpandable), [true, true, true, false])
        XCTAssertEqual(items.containers.map(\.ref), ["h_build001"], "the epic moves to the plan tree")
        XCTAssertEqual(Array(items.visibleRefs.prefix(5)), ["w_epic0001", "w_feat0001", "h_plan0001", "w_feat0002", "h_build001"])
        XCTAssertEqual(items.outlineCount, 5)
        XCTAssertTrue(items.hasOutline)
        XCTAssertEqual(WorkItemsView.sectionTitle(of: "w_feat0002", in: items), WorkItemsView.outlineTitle)

        let opened = WorkItemsProjection(snapshot: snapshot, outline: outline,
                                         outlineFolds: .init(opened: ["w_epic0001>w_feat0001>h_plan0001"]), openDepth: 2)
        XCTAssertEqual(opened.outline.map(\.ref), ["w_epic0001", "w_feat0001", "h_plan0001", "w_task0001", "w_feat0002"],
                       "the fourth level shows when its row opens")
        let closedRoot = WorkItemsProjection(snapshot: snapshot, outline: outline, outlineFolds: .init(closed: ["w_epic0001"]))
        XCTAssertEqual(closedRoot.outline.map(\.ref), ["w_epic0001"])
        XCTAssertEqual(WorkItemsProjection(snapshot: snapshot, outline: outline, openDepth: .max).outline.count, 5)
        XCTAssertEqual(WorkItemsProjection(snapshot: snapshot).containers.map(\.ref), ["h_build001", "w_epic0001"],
                       "without a plan tree the epic keeps its place in the containers")
    }

    func testAFindKeepsAMatchWithTheRowsAboveItOpenAndASecondFindOpensThemAgain() {
        let (snapshot, outline) = planFixture()
        let find = WorkFilter(text: "outline rows")
        let items = WorkItemsProjection(snapshot: snapshot, filter: find, outline: outline,
                                        outlineFolds: .init(closed: ["w_epic0001"]))
        XCTAssertEqual(items.outline.map(\.ref), ["w_epic0001", "w_feat0001", "h_plan0001", "w_task0001"])
        XCTAssertEqual(items.outline.map(\.isExpanded), [true, true, true, false])
        XCTAssertEqual(items.outlineCount, 1)
        let folded = WorkItemsProjection(snapshot: snapshot, filter: find, outline: outline,
                                         outlineFolds: .init(closedWhileFinding: ["w_epic0001>w_feat0001"]))
        XCTAssertEqual(folded.outline.map(\.ref), ["w_epic0001", "w_feat0001"])
        let none = WorkItemsProjection(snapshot: snapshot, filter: WorkFilter(text: "nothing like this"), outline: outline)
        XCTAssertTrue(none.outline.isEmpty)
        XCTAssertTrue(none.hasOutline, "the section stays and says that nothing matches")
    }

    func testMoveToOffersNeitherTheItemNorAnyItemBelowIt() {
        let (snapshot, outline) = planFixture()
        let rows = snapshot.containers.flatMap(\.members)
            + [WorkRowValue(ref: "w_done0001", state: "done", type: "task", title: "A closed task")]
        let targets = WorkMoveTarget.candidates(for: "w_feat0001", outline: outline.nodes, rows: rows)
        let refs = targets.map(\.ref)
        for refused in ["w_feat0001", "h_plan0001", "w_task0001", "w_done0001", "h_build001:t1"] {
            XCTAssertFalse(refs.contains(refused), refused)
        }
        for offered in ["w_epic0001", "w_feat0002", "h_build001", "w_tracker01", "h_build001:t2"] {
            XCTAssertTrue(refs.contains(offered), offered)
        }
        XCTAssertEqual(targets.first { $0.ref == "w_feat0002" }?.path, ["Plan the outline"])
        XCTAssertFalse(WorkMoveTarget.allows("w_epic0001", under: outline.nodes[3]), "never into its own subtree")
        XCTAssertFalse(WorkMoveTarget.allows("w_feat0001", under: outline.nodes[1]), "never onto itself")
        XCTAssertTrue(WorkMoveTarget.allows("w_feat0002", under: outline.nodes[1]))
        let fromDetail = WorkMoveTarget.candidates(for: "w_epic0001", outline: [], rows: rows, excluding: ["h_build001:t2"])
        XCTAssertFalse(fromDetail.map(\.ref).contains("h_build001:t2"), "the children the item's details name stay out")
        XCTAssertTrue(fromDetail.map(\.ref).contains("w_tracker01"))
    }

    func testTheModelReadsThePlanTreeFoldsItByKeyAndSettingAndWritesMoves() async throws {
        let (snapshot, outline) = planFixture()
        let source = FakeWorkSource(snapshot)
        source.outlineValue = outline
        let suite = "work-outline-\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let preferences = WorkOutlinePreferences(store: defaults)
        XCTAssertEqual(preferences.openLevels, WorkOutlineFolds.defaultOpenLevels)
        XCTAssertTrue(preferences.dragToMove)
        let model = WorkScreenModel(source: source, reloadInterval: 0.2, settle: 0.05, outlinePreferences: preferences)
        await awaitSnapshot(model) { model.activate() }
        defer { model.deactivate() }
        XCTAssertEqual(model.results?.outline.map(\.ref), ["w_epic0001", "w_feat0001", "h_plan0001", "w_feat0002"])

        model.toggleContainer("w_epic0001>w_feat0001>h_plan0001")
        XCTAssertEqual(model.results?.outline.map(\.ref).contains("w_task0001"), true, "a row opens by its node key")
        preferences.openLevels = 1
        XCTAssertEqual(model.results?.outline.map(\.ref), ["w_epic0001", "w_feat0001", "w_feat0002"])
        XCTAssertEqual(defaults.integer(forKey: WorkOutlinePreferences.openLevelsKey), 1)

        model.select("w_feat0001")
        XCTAssertTrue(model.foldSelection(open: true))
        XCTAssertEqual(model.results?.outline.first { $0.ref == "w_feat0001" }?.isExpanded, true)
        XCTAssertTrue(model.foldSelection(open: false))
        XCTAssertEqual(model.results?.outline.first { $0.ref == "w_feat0001" }?.isExpanded, false)
        XCTAssertTrue(model.foldSelection(open: false))
        XCTAssertEqual(model.itemRef, "w_epic0001", "Left on a closed row selects the row above it")
        XCTAssertFalse(model.moveTargets(for: "w_feat0001").map(\.ref).contains("w_task0001"))

        await model.perform(.move(ref: "w_feat0002", parent: .under("w_feat0001")))
        XCTAssertEqual(source.performed.last, .move(ref: "w_feat0002", parent: .under("w_feat0001")))
        XCTAssertEqual(model.notice?.message, "Moved “Keyboard folding” below “Show the outline”")
        await model.perform(.move(ref: "w_feat0002", parent: .noParent))
        XCTAssertEqual(model.notice?.message, "“Keyboard folding” has no parent now")
        await model.perform(.addChild(parent: "w_feat0001", title: "Fold with the arrow keys", type: "task"))
        XCTAssertEqual(source.performed.last, .addChild(parent: "w_feat0001", title: "Fold with the arrow keys", type: "task"))
        XCTAssertEqual(model.notice?.message, "Added “Fold with the arrow keys” below “Show the outline”")
    }

    private func planModel(_ source: FakeWorkSource, defaults: UserDefaults) -> WorkScreenModel {
        WorkScreenModel(source: source, reloadInterval: 0.2, settle: 0.05,
                        outlinePreferences: WorkOutlinePreferences(store: defaults))
    }

    func testRightAndLeftWalkThePlanTreeTheWayAnOutlineDoes() async throws {
        let (snapshot, outline) = planFixture()
        let source = FakeWorkSource(snapshot)
        source.outlineValue = outline
        let suite = "work-outline-\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let model = planModel(source, defaults: defaults)
        await awaitSnapshot(model) { model.activate() }
        defer { model.deactivate() }
        let expanded = { (ref: String) in model.results?.outline.first { $0.ref == ref }?.isExpanded }

        model.select("w_feat0001")
        XCTAssertTrue(model.foldSelection(open: true))
        XCTAssertEqual(model.itemRef, "h_plan0001", "Right on an open row selects its first child")
        XCTAssertTrue(model.foldSelection(open: true))
        XCTAssertEqual(expanded("h_plan0001"), true, "Right on a closed row opens it")
        XCTAssertEqual(model.itemRef, "h_plan0001")
        XCTAssertTrue(model.foldSelection(open: true))
        XCTAssertEqual(model.itemRef, "w_task0001")
        XCTAssertTrue(model.foldSelection(open: true))
        XCTAssertEqual(model.itemRef, "w_task0001", "Right on a leaf stays")
        XCTAssertTrue(model.foldSelection(open: false))
        XCTAssertEqual(model.itemRef, "h_plan0001", "Left on a leaf selects its parent")
        XCTAssertTrue(model.foldSelection(open: false))
        XCTAssertEqual(expanded("h_plan0001"), false, "Left on an open row closes it")
        XCTAssertEqual(model.itemRef, "h_plan0001")
        XCTAssertTrue(model.foldSelection(open: false))
        XCTAssertEqual(model.itemRef, "w_feat0001", "Left on a closed row selects its parent")
        model.select("w_loose001")
        XCTAssertFalse(model.foldSelection(open: true), "a row outside the plan tree leaves the key to the list")
    }

    func testPlanTreeFoldsOutliveTheWindowButNotAFindOrAValueItCannotRead() async throws {
        let (snapshot, outline) = planFixture()
        let source = FakeWorkSource(snapshot)
        source.outlineValue = outline
        let suite = "work-outline-\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let model = planModel(source, defaults: defaults)
        await awaitSnapshot(model) { model.activate() }
        let plan = "w_epic0001>w_feat0001>h_plan0001", feature = "w_epic0001>w_feat0001"
        model.setOutline(plan, open: true)
        model.setOutline("w_epic0001", open: false)
        model.setOutline(feature, open: false)
        model.setOutline(feature, open: true)
        let saved = defaults.string(forKey: WorkOutlinePreferences.foldKey)
        XCTAssertEqual(saved, #"{"projects":{"App":{"closed":["w_epic0001"],"open":["w_epic0001>w_feat0001>h_plan0001"]}},"v":1}"#,
                       "only the rows that differ from the open-levels setting are saved")
        model.filter = WorkFilter(text: "outline")
        model.setOutline("w_epic0001", open: true)
        XCTAssertEqual(defaults.string(forKey: WorkOutlinePreferences.foldKey), saved, "a find never saves")
        model.deactivate()

        let next = planModel(source, defaults: defaults)
        await awaitSnapshot(next) { next.activate() }
        XCTAssertEqual(next.results?.outline.map(\.ref), ["w_epic0001"], "the closed top stays closed after a restart")
        next.setOutline("w_epic0001", open: true)
        XCTAssertEqual(next.results?.outline.first { $0.ref == "h_plan0001" }?.isExpanded, true)
        next.deactivate()

        defaults.set("{not json", forKey: WorkOutlinePreferences.foldKey)
        let fresh = planModel(source, defaults: defaults)
        await awaitSnapshot(fresh) { fresh.activate() }
        defer { fresh.deactivate() }
        XCTAssertEqual(fresh.results?.outline.map(\.ref), ["w_epic0001", "w_feat0001", "h_plan0001", "w_feat0002"],
                       "a value it cannot read leaves the open-levels setting in charge")
        defaults.set(#"{"v":2,"projects":[]}"#, forKey: WorkOutlinePreferences.foldKey)
        fresh.setOutline("w_epic0001", open: false)
        XCTAssertEqual(defaults.string(forKey: WorkOutlinePreferences.foldKey), #"{"v":2,"projects":[]}"#,
                       "a value a later build wrote stays")
    }

    func testSavedFoldsKeepTheNewest500RowsThatDiffer() {
        let deep = (0..<600).map { "w_a>w_b>w_\($0)" }
        let folds = WorkOutlineFolds(opened: Set(deep + ["w_a>w_open"]), closed: ["w_a", "w_a>w_b>w_shut"])
        let saved = WorkSavedFolds(folds, order: ["w_a", "w_a>w_open", "w_a>w_b>w_shut"] + deep, openDepth: 2)
        XCTAssertEqual(saved.open, Array(deep.suffix(500)), "the newest 500, and never a row the setting opens anyway")
        XCTAssertEqual(saved.closed, [], "the oldest row went past the limit")
        XCTAssertEqual(WorkSavedFolds(folds, order: ["w_a"], openDepth: 2).closed, ["w_a"])
        XCTAssertEqual(WorkSavedFolds(folds, order: deep, openDepth: 3).open, [],
                       "with three levels open, no open row on the third level differs from the setting")
    }

    func testAMoveIsOneStepOfTheWindowsUndoListWithRedoAndARefusedUndo() async throws {
        let (snapshot, outline) = planFixture()
        let source = FakeWorkSource(snapshot)
        source.outlineValue = outline
        let suite = "work-outline-\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let model = planModel(source, defaults: defaults)
        let undo = UndoManager()
        undo.groupsByEvent = false
        model.undoManager = undo
        await awaitSnapshot(model) { model.activate() }
        defer { model.deactivate() }

        await model.perform(.move(ref: "w_feat0002", parent: .under("w_feat0001")))
        XCTAssertEqual(undo.undoActionName, "Move “Keyboard folding”")
        undo.undo()
        await settle { source.performed.count == 2 }
        XCTAssertEqual(source.performed.last, .move(ref: "w_feat0002", parent: .under("w_epic0001"), after: "w_feat0001"),
                       "back below its parent, right after the sibling it followed")
        await settle { model.notice?.message == "Moved “Keyboard folding” back below “Plan the outline”" }
        XCTAssertEqual(undo.redoActionName, "Move “Keyboard folding”")
        undo.redo()
        await settle { source.performed.count == 3 }
        XCTAssertEqual(source.performed.last, .move(ref: "w_feat0002", parent: .under("w_feat0001")))
        await settle { model.notice?.message == "Moved “Keyboard folding” below “Show the outline”" }

        source.writeResult = WorkActionOutcome(ok: false, message: "w_epic0001 is done; reopen it before it takes children.")
        undo.undo()
        await settle { source.performed.count == 4 }
        await settle { model.notice?.message == "Could not move “Keyboard folding”" }
        await settle { undo.canUndo }
        XCTAssertEqual(undo.undoActionName, "Move “Keyboard folding”", "a refused Undo goes back on the list")
        XCTAssertFalse(undo.canRedo)
        source.writeResult = nil

        await model.perform(.move(ref: "w_feat0001", parent: .noParent))
        XCTAssertEqual(model.notice?.message, "“Show the outline” has no parent now")
        undo.undo()
        await settle { source.performed.count == 6 }
        XCTAssertEqual(source.performed.last, .move(ref: "w_feat0001", parent: .under("w_epic0001"), before: "w_feat0002"),
                       "the first child goes back right before the sibling after it")

        // Without the window's undo manager, the Undo of the move's notice still takes it back.
        model.undoManager = nil
        await model.perform(.move(ref: "w_feat0002", parent: .noParent))
        let notice = try XCTUnwrap(model.noticeStack.notices.last { $0.actions.contains { $0.label == "Undo" } })
        notice.actions.first { $0.label == "Undo" }?.perform(notice.id)
        await settle { source.performed.count == 8 }
        XCTAssertEqual(source.performed.last, .move(ref: "w_feat0002", parent: .under("w_epic0001"), after: "w_feat0001"))
        await settle { model.notice?.message == "Moved “Keyboard folding” back below “Plan the outline”" }
    }

    /// A removed wait, check or trigger comes back with the Undo of its notice, which runs the write that takes it back.
    func testAWriteWithItsInverseOffersAnUndoThatRunsTheInverse() async throws {
        let source = FakeWorkSource(fixture())
        let model = WorkScreenModel(source: source, reloadInterval: 0.2, settle: 0.05)
        await awaitSnapshot(model) { model.activate() }
        defer { model.deactivate() }
        let stop = WorkScreenAction.edit(ref: "w_spot0002", edit: WorkItemEdit(waitingFor: .clear))
        let back = WorkScreenAction.edit(ref: "w_spot0002", edit: WorkItemEdit(waitingFor: .set("Design"), waitingWhat: "review"))
        let saved = await model.write(stop, undo: back)
        XCTAssertTrue(saved)
        XCTAssertEqual(source.performed, [stop])
        let notice = try XCTUnwrap(model.noticeStack.notices.last { $0.actions.contains { $0.label == "Undo" } })
        notice.actions.first { $0.label == "Undo" }?.perform(notice.id)
        await settle { source.performed.count == 2 }
        XCTAssertEqual(source.performed.last, back)

        // A refused write has nothing to take back.
        source.writeResult = WorkActionOutcome(ok: false, message: "Refused")
        let before = model.noticeStack.notices.filter { $0.actions.contains { $0.label == "Undo" } }.count
        _ = await model.write(stop, undo: back)
        XCTAssertEqual(model.noticeStack.notices.filter { $0.actions.contains { $0.label == "Undo" } }.count, before)
    }

    private func fixedFixture() -> WorkSnapshotValue {
        var snapshot = fixture()
        snapshot.triage += [
            WorkTriageValue(ref: "w_fixed001", group: "awaits-owner", type: "idea", state: "fixed", title: "Cache the parse"),
            WorkTriageValue(ref: "w_fixed002", group: "awaits-owner", type: "risk", state: "fixed", title: "Guard the import"),
        ]
        return snapshot
    }

    func testAFixedItemHasItsOwnLookSectionAndTheWaitsForMeFilter() {
        let snapshot = fixedFixture()
        XCTAssertEqual(snapshot.awaitingConfirm.map(\.ref), ["w_fixed001", "w_fixed002"])
        XCTAssertEqual(WorkWords.state("fixed"), "Fixed")
        XCTAssertEqual(WorkStateLook.symbol("fixed"), "checkmark.seal")
        XCTAssertTrue(WorkRowValue(ref: "w_fixed001", state: "fixed", type: "idea", title: "Cache the parse").isOpen)
        XCTAssertEqual(WorkWords.stateGroup(.fixed), "Waits for me")

        let shown = WorkItemsProjection(snapshot: snapshot)
        XCTAssertEqual(shown.awaitingConfirm.map(\.ref), ["w_fixed001", "w_fixed002"], "the default filter shows them")
        let mine = WorkFilter(states: [.fixed])
        XCTAssertTrue(mine.matches(.init(ref: "w_fixed001", title: "Cache the parse", type: "idea", state: "fixed")))
        XCTAssertFalse(mine.matches(.init(ref: "w_open0001", title: "Open work", type: "task", state: "open")))
        XCTAssertFalse(mine.requiresIndex, "the snapshot holds every fixed item")
        let waiting = WorkItemsProjection(snapshot: snapshot, filter: mine)
        XCTAssertEqual(waiting.awaitingConfirm.map(\.ref), ["w_fixed001", "w_fixed002"])
        XCTAssertTrue(waiting.spotted.isEmpty)
        XCTAssertTrue(waiting.reopened.isEmpty)
        XCTAssertTrue(WorkItemsView.showsOpenSections(mine))
        XCTAssertEqual(WorkItemsView.sectionTitle(of: "w_fixed002", in: waiting), WorkItemsView.awaitingTitle)
    }

    func testConfirmIsOneCallForOneRowOrEveryShownRowAndRejectIsAReopenWithTheReason() async throws {
        let source = FakeWorkSource(fixedFixture())
        let model = WorkScreenModel(source: source, reloadInterval: 0.2, settle: 0.05)
        await awaitSnapshot(model) { model.activate() }
        defer { model.deactivate() }

        await model.perform(.confirm(refs: ["w_fixed001"]))
        XCTAssertEqual(source.performed.last, .confirm(refs: ["w_fixed001"]))
        XCTAssertEqual(model.notice?.message, "Confirmed: Cache the parse")
        await model.perform(.confirm(refs: ["w_fixed001", "w_fixed002"]))
        XCTAssertEqual(source.performed.last, .confirm(refs: ["w_fixed001", "w_fixed002"]), "one call with every ref")
        XCTAssertEqual(model.notice?.message, "Confirmed 2 items")
        XCTAssertTrue(model.pending.isEmpty)

        source.writeResult = WorkActionOutcome(ok: false, message: "w_fixed002 is open; only a fixed item can be confirmed.")
        await model.perform(.confirm(refs: ["w_fixed002"]))
        XCTAssertEqual(model.notice?.message, "Could not confirm “Guard the import”")
        XCTAssertEqual(model.noticeStack.notices.last?.text, "Could not confirm “Guard the import”")
        source.writeResult = nil

        let why = "The import still fails on an empty file."
        XCTAssertEqual(WorkReasonButton.Kind.reject.action(ref: "w_fixed002", text: why), .reopen(ref: "w_fixed002", why: why))
        XCTAssertEqual(WorkReasonButton.Kind.reject.purpose, "reject")
        await model.perform(WorkReasonButton.Kind.reject.action(ref: "w_fixed002", text: why))
        XCTAssertEqual(source.performed.last, .reopen(ref: "w_fixed002", why: why))
    }

    func testTheWidgetsWaitsForMeListConfirmsInOneCallAndKeepsARefusedRowWithTheStoresWords() async {
        let source = FakeWorkSource(fixture())
        source.awaiting = [
            WorkRowValue(ref: "w_fixed001", state: "fixed", type: "idea", title: "Cache the parse", project: "App"),
            WorkRowValue(ref: "w_fixed002", state: "fixed", type: "risk", title: "Guard the import", project: "Other"),
        ]
        let awaiting = WidgetAwaitingConfirm(source: source)
        await awaiting.load(project: nil)
        XCTAssertEqual(source.awaitingProjects, [nil], "every project")
        XCTAssertEqual(awaiting.rows.map(\.ref), ["w_fixed001", "w_fixed002"])
        await awaiting.confirm(["w_fixed001", "w_fixed002"], project: nil)
        XCTAssertEqual(source.performed, [.confirm(refs: ["w_fixed001", "w_fixed002"])], "one call with every ref")
        XCTAssertTrue(awaiting.rows.isEmpty)
        XCTAssertEqual(awaiting.outcome?.message, "Confirmed 2 items")

        source.awaiting = [WorkRowValue(ref: "w_fixed001", state: "fixed", type: "idea", title: "Cache the parse", project: "App")]
        await awaiting.load(project: "App")
        source.writeResult = WorkActionOutcome(ok: false, message: "w_fixed001 is done already.")
        await awaiting.confirm(["w_fixed001"], project: "App")
        XCTAssertEqual(awaiting.outcome?.message, "w_fixed001 is done already.")
        XCTAssertEqual(awaiting.rows.map(\.ref), ["w_fixed001"], "a refused row stays")
        XCTAssertTrue(awaiting.pending.isEmpty)
    }

    func testMoveToSearchesEveryProjectOwnProjectFirstAndNeverOffersAnItemBelow() async throws {
        let (snapshot, outline) = planFixture()
        let source = FakeWorkSource(snapshot)
        source.outlineValue = outline
        source.found = [
            WorkRowValue(ref: "w_epic0001", state: "open", type: "epic", title: "Plan the outline", project: "App"),
            WorkRowValue(ref: "w_other001", state: "open", type: "feature", title: "Plan the release", project: "Other"),
            WorkRowValue(ref: "w_feat0002", state: "open", type: "feature", title: "Plan keyboard folding", project: "App"),
            WorkRowValue(ref: "w_child001", state: "active", type: "task", title: "Plan a child", project: "Beta"),
            WorkRowValue(ref: "w_alpha001", state: "open", type: "task", title: "Plan in alpha", project: "Alpha"),
        ]
        source.belowRefs = ["w_child001"]
        let suite = "work-outline-\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let model = planModel(source, defaults: defaults)
        await awaitSnapshot(model) { model.activate() }
        defer { model.deactivate() }

        let found = try await model.searchMoveTargets(for: "w_feat0002", query: "plan")
        XCTAssertEqual(source.findQueries, ["plan"])
        XCTAssertEqual(found.map(\.ref), ["w_epic0001", "w_other001", "w_alpha001"],
                       "never the item itself and never an item below it")
        let read = model.moveTargets(for: "w_feat0002").filter { $0.ref == "w_epic0001" }
        let shown = WorkMoveTarget.merged(read, found, project: "App")
        XCTAssertEqual(shown.map(\.ref), ["w_epic0001", "w_alpha001", "w_other001"], "the own project first, then by name")
        XCTAssertEqual(shown.map(\.project), ["App", "Alpha", "Other"])

        let params = LiveWorkSource.findOpenParams(query: "plan", limit: WorkScreenModel.moveSearchLimit)
        XCTAssertNil(params.project, "every project")
        XCTAssertEqual(params.q, "plan")
        XCTAssertEqual(params.state?.map(\.rawValue), WorkRowValue.openStates)
        XCTAssertEqual(params.limit, 200)
        let below = LiveWorkSource.belowParams(ref: "w_feat0002")
        XCTAssertEqual(below.under, "w_feat0002")
        XCTAssertEqual(below.deep, true)
    }

    func testAPlanTreeReadFailureKeepsTheEpicsInTheirSectionAndSaysSo() async {
        let (snapshot, _) = planFixture()
        let source = FakeWorkSource(snapshot)
        source.outlineError = "The service has no plan tree"
        let model = WorkScreenModel(source: source, reloadInterval: 0.2, settle: 0.05)
        await awaitSnapshot(model) { model.activate() }
        defer { model.deactivate() }
        XCTAssertEqual(model.outlineFailure, "The service has no plan tree")
        XCTAssertEqual(model.results?.outlineFailure, "The service has no plan tree")
        XCTAssertEqual(model.results?.containers.map(\.ref), ["h_build001", "w_epic0001"])
    }

    /// F6: in a narrow list a row with a short title keeps its state and its type before the title on its first line.
    func testANarrowListKeepsTheStateAndTypeBeforeAShortTitle() async throws {
        let (snapshot, outline) = planFixture()
        let items = WorkItemsProjection(snapshot: snapshot, outline: outline, openDepth: .max)
        let suite = "genesiskit-tests-work-narrow-\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let preferences = WorkOutlinePreferences(store: defaults)
        preferences.dragToMove = false
        FrameProbe.reset()
        FrameProbe.enabled = true
        defer { FrameProbe.enabled = false; FrameProbe.reset() }
        let size = NSSize(width: 300, height: 900)
        let view = WorkItemsView(snapshot: snapshot, projection: items, filter: .default, selection: nil,
                                 pending: [], outlinePreferences: preferences, select: { _ in },
                                 toggleExpansion: { _, _ in }, showMore: {}, clearFilters: {}, retryIndex: {},
                                 perform: { _ in false })
            .frame(width: size.width, height: size.height, alignment: .top)
            .environment(\.colorScheme, .dark)
        let window = QuietWindow(AnyView(view), size: size)
        defer { window.close() }
        await window.settle(0.6)
        let state = try XCTUnwrap(FrameProbe.frames["work.row.state.w_feat0002"], "the compact row's state")
        let title = try XCTUnwrap(FrameProbe.frames["work.row.title.w_feat0002"], "the compact row's title")
        XCTAssertLessThanOrEqual(state.maxX, title.minX + 0.5, "the state stands before the title: \(state) \(title)")
        XCTAssertLessThan(state.midY, title.minY + 16, "the state stands on the title's first line: \(state) \(title)")
        XCTAssertLessThan(title.height, 22, "a short title keeps to one line at 300 pt: \(title)")
    }

    /// A narrow row keeps its due day on the title's line while rows are one line, and puts it under the title else.
    func testANarrowRowKeepsItsFactsOnTheTitleLineWhileRowsAreOneLine() async throws {
        let row = WorkRowValue(ref: "w_due00001", state: "open", type: "bug", title: "Fix it", due: "2026-12-18")
        let snapshot = WorkSnapshotValue(project: "App", containers: [
            WorkContainerValue(ref: "h_due00001", type: "handoff", state: "active", title: "Receipts", open: 1, total: 1,
                               members: [row]),
        ], triage: [])
        let suite = "genesiskit-tests-work-narrow-due-\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let preferences = WorkOutlinePreferences(store: defaults)
        preferences.dragToMove = false
        FrameProbe.enabled = true
        defer { FrameProbe.enabled = false; FrameProbe.reset() }
        for oneLine in [true, false] {
            preferences.oneLineRows = oneLine
            FrameProbe.reset()
            let size = NSSize(width: 400, height: 500)
            let view = WorkItemsView(snapshot: snapshot,
                                     projection: WorkItemsProjection(snapshot: snapshot, expanded: ["h_due00001"]),
                                     filter: .default, selection: nil, pending: [], outlinePreferences: preferences,
                                     select: { _ in }, toggleExpansion: { _, _ in }, showMore: {}, clearFilters: {},
                                     retryIndex: {}, perform: { _ in false })
                .frame(width: size.width, height: size.height, alignment: .top)
            let window = QuietWindow(AnyView(view), size: size)
            await window.settle(0.6)
            window.close()
            let title = try XCTUnwrap(FrameProbe.frames["work.row.title.w_due00001"], "the title, one line \(oneLine)")
            let facts = try XCTUnwrap(FrameProbe.frames["work.row.facts.w_due00001"], "the facts, one line \(oneLine)")
            if oneLine {
                XCTAssertLessThan(facts.minY, title.maxY, "the facts share the title's line: \(title) \(facts)")
            } else {
                XCTAssertGreaterThanOrEqual(facts.minY, title.maxY - 0.5, "the facts go under it: \(title) \(facts)")
            }
        }
    }

    func testThePlanTreeRendersItsLevelsAndCounts() throws {
        let (snapshot, outline) = planFixture()
        let items = WorkItemsProjection(snapshot: snapshot, outline: outline, openDepth: .max)
        let suite = "work-outline-render-\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let preferences = WorkOutlinePreferences(store: defaults)
        // The drag source and drop target are platform views, which an ImageRenderer draws as placeholders.
        preferences.dragToMove = false
        let view = WorkItemsView(snapshot: snapshot, projection: items, filter: .default, selection: "w_feat0001",
                                 pending: [], outlinePreferences: preferences, select: { _ in },
                                 toggleExpansion: { _, _ in }, showMore: {}, clearFilters: {}, retryIndex: {},
                                 perform: { _ in false })
            .frame(width: 760)
        let text = try render(view, name: "work-plan-tree")
        for expected in ["Plan tree", "Plan the outline", "3 of 4 open", "Show the outline", "2 of 2 open",
                         "Build the rows", "Draw the outline rows", "Keyboard folding", "Handoffs and epics",
                         "Build the work items"] {
            XCTAssertTrue(text.contains(expected), "missing \(expected) in:\n\(text)")
        }
        XCTAssertFalse(text.contains("A loose task"), text)
        XCTAssertEqual(text.components(separatedBy: "Finish").count - 1, 0,
                       "beside an inspector a row is one line, its verbs are in the inspector: \(text)")
        preferences.actionsOnRows = true
        let withActions = try render(view, name: "work-plan-tree-actions")
        XCTAssertEqual(withActions.components(separatedBy: "Finish").count - 1, 3,
                       "only the leaves of the plan tree and the reopened task carry actions: \(withActions)")
    }

    // MARK: - Review round

    private func detail(_ ref: String, type: String = "task", ancestors: [WorkRowValue] = [], refs: [WorkItemDetail.Ref] = [],
                        children: [WorkRowValue] = []) -> WorkItemDetail {
        WorkItemDetail(item: .init(id: ref, title: ref, type: type, state: "open", project: "App"), refs: refs,
                       ancestors: ancestors, children: children)
    }

    private func scratch() throws -> (String, UserDefaults) {
        let suite = "work-review-\(UUID().uuidString)"
        return (suite, try XCTUnwrap(UserDefaults(suiteName: suite)))
    }

    func testAClosedEpicOfTheOutlineStaysInTheArchiveWhileTheDoneFilterHidesTheTreeAndTakesNoMoveTarget() {
        var (snapshot, outline) = planFixture()
        outline.nodes[0].state = "done"
        snapshot.containers.removeAll { $0.ref == "w_epic0001" }
        let done = WorkRowValue(ref: "w_epic0001", state: "done", type: "epic", title: "Plan the outline")
        let shown = WorkItemsProjection(snapshot: snapshot, filter: WorkFilter(states: [.done]), index: [done],
                                        outline: outline)
        XCTAssertTrue(shown.archive.contains { $0.ref == "w_epic0001" }, "the only place the reader can see it")
        XCTAssertFalse(shown.visibleRefs.contains("w_feat0001"), "a hidden tree holds no row to select")
        let targets = WorkMoveTarget.candidates(for: "w_feat0002", outline: outline.nodes, rows: [])
        XCTAssertFalse(targets.contains { $0.ref == "w_epic0001" })
    }

    func testAProjectChangeAndTheLastCommandClickDropTheSelection() async throws {
        let source = FakeWorkSource(fixture())
        let model = WorkScreenModel(source: source, reloadInterval: 0.2, settle: 0.05)
        await awaitSnapshot(model) { model.activate() }
        defer { model.deactivate() }
        model.toggleSelection("w_spot0001")
        model.toggleSelection("w_spot0001")
        XCTAssertNil(model.selection, "the only selected row clicked again leaves nothing open")
        model.click("w_spot0001")
        model.click("w_spot0002", command: true)
        XCTAssertTrue(model.isMultiSelection)
        model.project = "Other"
        XCTAssertEqual(model.selectedRefs, [])
    }

    func testAWriteOfOneSelectionKeepsTheSelectionMadeWhileItRan() async throws {
        let source = FakeWorkSource(fixture())
        let model = WorkScreenModel(source: source, reloadInterval: 0.2, settle: 0.05)
        await awaitSnapshot(model) { model.activate() }
        defer { model.deactivate() }
        model.click("w_spot0001")
        model.click("w_spot0002", command: true)
        source.holdWrite = true
        let write = Task { await model.write(.acceptMany(refs: ["w_spot0001", "w_spot0002"])) }
        await settle { source.resumeWrite != nil }
        model.click("w_reop0001")
        model.click("h_build001:t2", command: true)
        source.resumeWrite?.resume()
        _ = await write.value
        XCTAssertEqual(model.selectedRefs.count, 2)
    }

    func testAnUndoOfTheSecondMoveReturnsToTheFirstDestinationBeforeTheTreeIsReadAgain() async throws {
        let (snapshot, outline) = planFixture()
        let source = FakeWorkSource(snapshot)
        source.outlineValue = outline
        let (suite, defaults) = try scratch()
        defer { defaults.removePersistentDomain(forName: suite) }
        let model = planModel(source, defaults: defaults)
        let undo = UndoManager()
        undo.groupsByEvent = false
        model.undoManager = undo
        await awaitSnapshot(model) { model.activate() }
        defer { model.deactivate() }
        // The reads after the moves give no newer tree, so the one on screen still names the old parent.
        source.outlineError = "The service is busy"
        await model.perform(.move(ref: "w_feat0002", parent: .under("w_feat0001")))
        await model.perform(.move(ref: "w_feat0002", parent: .noParent))
        undo.undo()
        await settle { source.performed.count == 3 }
        XCTAssertEqual(source.performed.last, .move(ref: "w_feat0002", parent: .under("w_feat0001")))
    }

    func testAnUndoNeverMakesAHandoffTheParentOfItsTask() async throws {
        let (snapshot, outline) = planFixture()
        let source = FakeWorkSource(snapshot)
        source.outlineValue = outline
        source.details["w_task0009"] = detail("w_task0009",
            ancestors: [WorkRowValue(ref: "h_plan0001", state: "open", type: "handoff", title: "Build the rows")])
        let (suite, defaults) = try scratch()
        defer { defaults.removePersistentDomain(forName: suite) }
        let model = planModel(source, defaults: defaults)
        let undo = UndoManager()
        undo.groupsByEvent = false
        model.undoManager = undo
        await awaitSnapshot(model) { model.activate() }
        defer { model.deactivate() }
        model.select("w_task0009")
        await settle { model.itemDetail != nil }
        await model.perform(.move(ref: "w_task0009", parent: .under("w_feat0001")))
        undo.undo()
        await settle { source.performed.count == 2 }
        XCTAssertEqual(source.performed.last, .move(ref: "w_task0009", parent: .noParent))
    }

    func testARefusedUndoFromAnOlderMovesNoticeKeepsTheStep() async throws {
        let (snapshot, outline) = planFixture()
        let source = FakeWorkSource(snapshot)
        source.outlineValue = outline
        let (suite, defaults) = try scratch()
        defer { defaults.removePersistentDomain(forName: suite) }
        let model = planModel(source, defaults: defaults)
        let undo = UndoManager()
        undo.groupsByEvent = false
        model.undoManager = undo
        await awaitSnapshot(model) { model.activate() }
        defer { model.deactivate() }
        await model.perform(.move(ref: "w_feat0002", parent: .under("w_feat0001")))
        let older = try XCTUnwrap(model.noticeStack.notices.last { $0.actions.contains { $0.label == "Undo" } })
        await model.perform(.move(ref: "w_feat0001", parent: .noParent))
        source.writeResult = WorkActionOutcome(ok: false, message: "The service stopped")
        older.actions.first { $0.label == "Undo" }?.perform(older.id)
        await settle { source.performed.count == 3 }
        await settle { model.notice?.ok == false }
        source.writeResult = nil
        undo.undo()
        await settle { source.performed.count == 4 }
        undo.undo()
        await settle { source.performed.count == 5 }
        XCTAssertEqual(source.performed.last?.ref, "w_feat0002", "the refused Undo left its step on the list")
    }

    func testLocalMoveTargetsStayOutUntilWhatIsBelowTheItemIsKnown() async throws {
        var snapshot = fixture()
        snapshot.triage.append(WorkTriageValue(ref: "w_grand001", group: "spotted", type: "task", state: "spotted",
                                               title: "A grandchild"))
        let source = FakeWorkSource(snapshot)
        source.outlineError = "The service has no plan tree"
        source.details["w_spot0001"] = detail("w_spot0001",
            children: [WorkRowValue(ref: "w_child001", state: "open", type: "task", title: "A child")])
        let model = WorkScreenModel(source: source, reloadInterval: 0.2, settle: 0.05)
        await awaitSnapshot(model) { model.activate() }
        defer { model.deactivate() }
        model.select("w_spot0001")
        await settle { model.itemDetail != nil }
        XCTAssertEqual(model.moveTargets(for: "w_spot0001"), [])
        XCTAssertFalse(model.parentTargets().isEmpty, "a new item has nothing below it")
    }

    func testAFoldOfAClosedSubtreeOutlivesAChangeOfAnotherRow() async throws {
        let (snapshot, outline) = planFixture()
        let source = FakeWorkSource(snapshot)
        source.outlineValue = outline
        let (suite, defaults) = try scratch()
        defer { defaults.removePersistentDomain(forName: suite) }
        let model = planModel(source, defaults: defaults)
        await awaitSnapshot(model) { model.activate() }
        defer { model.deactivate() }
        let closed = "w_epic0001>w_feat0001"
        model.setOutline(closed, open: false)
        source.outlineValue = WorkOutlineValue(project: "App", nodes: [outline.nodes[0]])
        await awaitSnapshot(model) {
            source.snapshotValue.triage.removeLast()
            source.tick()
        }
        model.setOutline("w_epic0001", open: false)
        XCTAssertTrue(model.outlinePreferences.savedFolds()["App"]?.closed.contains(closed) == true)
    }

    func testAFailedOutlineReadStaysVisibleWhenNothingMatchesTheFind() throws {
        let (snapshot, _) = planFixture()
        let filter = WorkFilter(text: "zzzz-nothing")
        let items = WorkItemsProjection(snapshot: snapshot, filter: filter, outlineFailure: "The service has no plan tree")
        let view = WorkItemsView(snapshot: snapshot, projection: items, filter: filter, selection: nil, pending: [],
                                 select: { _ in }, toggleExpansion: { _, _ in }, showMore: {}, clearFilters: {},
                                 retryIndex: {}, perform: { _ in false })
            .frame(width: 760)
        let text = try render(view, name: "work-outline-failure-empty")
        XCTAssertTrue(text.contains("plan tree"), text)
    }

    func testAResolvedRefElsewhereStaysOfferedBesideLocalMatches() throws {
        let (snapshot, _) = planFixture()
        let filter = WorkFilter(text: "Spotted")
        let items = WorkItemsProjection(snapshot: snapshot, filter: WorkFilter.default)
        let found = WorkItemDetail(item: .init(id: "w_faraway1", title: "Far item", type: "task", state: "open",
                                               project: "Meadow"))
        let view = WorkItemsView(snapshot: snapshot, projection: items, filter: filter, selection: nil, pending: [],
                                 foundElsewhere: found, select: { _ in }, toggleExpansion: { _, _ in }, showMore: {},
                                 clearFilters: {}, retryIndex: {}, perform: { _ in false })
            .frame(width: 760)
        let text = try render(view, name: "work-found-elsewhere-beside")
        XCTAssertTrue(text.contains("Meadow"), text)
    }

    func testTheWidgetsAwaitingListReadsAgainAfterAConfirm() async throws {
        let source = FakeWorkSource(fixture())
        source.awaiting = [WorkRowValue(ref: "w_fixed001", state: "fixed", type: "task", title: "One", project: "App")]
        let model = WidgetAwaitingConfirm(source: source)
        await model.load(project: "App")
        source.awaiting.append(WorkRowValue(ref: "w_fixed002", state: "fixed", type: "task", title: "Two", project: "App"))
        await model.confirm(["w_fixed001"], project: "App")
        XCTAssertEqual(model.rows.map(\.ref), ["w_fixed002"])
    }


    func testAConfirmThatSkipsAnItemSaysSoAndOneThatSkipsAllIsRefused() async throws {
        let written = [(id: "w_fixed001", state: "done"), (id: "w_fixed002", state: "reopened")]
        XCTAssertEqual(LiveWorkSource.checked(written, refused: "not fixed", becomes: "done", done: "Confirmed"),
                       WorkActionOutcome(ok: true, message: "Confirmed", skipped: ["w_fixed002"]))
        XCTAssertEqual(LiveWorkSource.checked([written[1]], refused: "not fixed", becomes: "done", done: "Confirmed"),
                       WorkActionOutcome(ok: false, message: "not fixed", skipped: ["w_fixed002"]))
        let source = FakeWorkSource(fixedFixture())
        source.writeResult = WorkActionOutcome(ok: true, message: "Confirmed", skipped: ["w_fixed002"])
        let model = WorkScreenModel(source: source, reloadInterval: 0.2, settle: 0.05)
        await awaitSnapshot(model) { model.activate() }
        defer { model.deactivate() }
        await model.perform(.confirm(refs: ["w_fixed001", "w_fixed002"]))
        XCTAssertEqual(model.notice?.message, "Confirmed 1 of 2: 1 item had changed already")
    }

    func testAFullPageOfItemsBelowIsCheckedAgainstEachFoundItemsOwnChain() async throws {
        let source = FakeWorkSource(fixture())
        source.belowRefs = (0..<LiveWorkSource.belowLimit).map { "w_below\($0)" }
        source.found = [WorkRowValue(ref: "w_deep0001", state: "open", type: "task", title: "Past the page"),
                        WorkRowValue(ref: "w_free0001", state: "open", type: "task", title: "Elsewhere")]
        source.details["w_deep0001"] = detail("w_deep0001",
            ancestors: [WorkRowValue(ref: "w_parent01", state: "open", type: "epic", title: "Parent")])
        source.details["w_free0001"] = detail("w_free0001")
        let model = WorkScreenModel(source: source)
        let found = try await model.searchMoveTargets(for: "w_parent01", query: "a")
        XCTAssertEqual(found.map(\.ref), ["w_free0001"])
    }

    func testACommandClickKeepsTheListWhenDetailsWouldReplaceIt() async throws {
        let source = FakeWorkSource(fixture())
        let model = WorkScreenModel(source: source, reloadInterval: 0.2, settle: 0.05)
        await awaitSnapshot(model) { model.activate() }
        defer { model.deactivate() }
        model.listIsReplacedByDetail = true
        model.click("w_spot0001", command: true)
        XCTAssertNil(model.selection, "no inspector takes the list's place")
        XCTAssertEqual(model.selectedRefs, ["w_spot0001"])
        model.click("w_spot0002", command: true)
        XCTAssertTrue(model.isMultiSelection)
    }

    func testDropSkipsHandoffsAndParentsKeepToTheSheetsProject() {
        let items = [WorkItemDetail.Item(id: "h_one", title: "Handoff", type: "handoff", state: "open"),
                     WorkItemDetail.Item(id: "w_one", title: "Task", type: "task", state: "open"),
                     WorkItemDetail.Item(id: "w_two", title: "Done", type: "task", state: "done")]
        XCTAssertEqual(WorkSelectionSummary.droppable(items), ["w_one"])
        let targets = [WorkMoveTarget(ref: "w_one", title: "Snapshot row", type: "epic", state: "open"),
                       WorkMoveTarget(ref: "w_two", title: "Tagged", type: "epic", state: "open", project: "Other")]
        XCTAssertEqual(WorkCreateSheet.parentChoices(targets, screen: "App", sheet: "Other").map(\.ref), ["w_two"])
    }

    func testReturnNeverSubmitsARowTheResultsDroppedOrTagsOfAnOlderWord() {
        let rows = [WorkMoveTarget(ref: "w_one", title: "One", type: "task", state: "open")]
        XCTAssertNil(WorkMovePicker.returnTarget(highlighted: "w_gone", in: rows))
        XCTAssertEqual(WorkMovePicker.returnTarget(highlighted: nil, in: rows), "w_one")
        XCTAssertFalse(WorkTagPicker.answers("docs", word: "perf"))
        XCTAssertTrue(WorkTagPicker.answers("perf", word: "perf"))
    }

    func testAFindBarTakesOnlyTheColumnsWhoseCellsHoldEveryFacet() {
        let layout = WorkFindControlsLayout()
        let ideal: [CGFloat] = [60, 150, 76, 50, 104]
        let line = layout.frames(width: 560, ideal: ideal)
        XCTAssertEqual(line.dropFirst().map(\.width), ideal, "five facets of 440 points fit one line at 560")
        XCTAssertEqual(Set(line.dropFirst().map(\.minY)).count, 1, "one line under the search field")
        XCTAssertEqual(layout.frames(width: 460, ideal: ideal)[1].width, (460 - 8) / 2,
                       "a line that does not fit takes columns")
        XCTAssertEqual(layout.frames(width: 420, ideal: ideal)[1].width, (420 - 8) / 2,
                       "two columns: three of 134 points would cut it too")
        XCTAssertEqual(layout.frames(width: 700, ideal: ideal).count, 6)
    }

    func testAPlanTreeCutAtItsDeepestLevelSaysSo() {
        let deep = WorkOutlineNodeValue(ref: "w_deep0001", title: "Deep", project: "App",
                                        depth: WorkOutlineValue.depthLimit - 1, children: 1, rollup: .init(total: 1, open: 1))
        XCTAssertTrue(WorkOutlineValue(project: "App", nodes: [deep]).isDepthCut)
        let (snapshot, outline) = planFixture()
        XCTAssertFalse(WorkItemsProjection(snapshot: snapshot, outline: outline).outlineDepthCut)
    }

    func testADraggedTextMovesAnItemOnlyWithTheRunningDragsToken() {
        let drag = WorkOutlineDrag()
        drag.begin("w_feat0001", watchesButton: false)
        let first = drag.payload
        XCTAssertNotEqual(first, "w_feat0001")
        drag.begin("w_feat0001", watchesButton: false)
        XCTAssertNotEqual(drag.payload, first, "an earlier drag's text no longer matches")
        drag.end()
        XCTAssertNil(drag.payload)
    }

    func testAnUndoWaitingForAStuckWriteGivesUpAtItsDeadline() async throws {
        let (snapshot, outline) = planFixture()
        let source = FakeWorkSource(snapshot)
        source.outlineValue = outline
        let (suite, defaults) = try scratch()
        defer { defaults.removePersistentDomain(forName: suite) }
        let model = planModel(source, defaults: defaults)
        model.turnDeadline = .milliseconds(100)
        await awaitSnapshot(model) { model.activate() }
        defer { model.deactivate() }
        await model.perform(.move(ref: "w_feat0002", parent: .under("w_feat0001")))
        let moved = try XCTUnwrap(model.noticeStack.notices.last { $0.actions.contains { $0.label == "Undo" } })
        source.holdWrite = true
        let stuck = Task { await model.write(.claim(ref: "w_feat0002")) }
        await settle { source.resumeWrite != nil }
        moved.actions.first { $0.label == "Undo" }?.perform(moved.id)
        await settle { model.noticeStack.notices.contains { $0.text.hasPrefix("Could not run") } }
        source.holdWrite = false
        source.resumeWrite?.resume()
        _ = await stuck.value
        XCTAssertEqual(source.performed.count, 2, "the Undo never ran")
    }

    func testTheOutlinePreferencesReadAnotherWritersChoice() throws {
        let (suite, defaults) = try scratch()
        defer { defaults.removePersistentDomain(forName: suite) }
        let preferences = WorkOutlinePreferences(store: defaults)
        let writer = WorkOutlinePreferences(store: defaults)
        writer.dragToMove = false
        writer.openLevels = 3
        preferences.refresh()
        XCTAssertFalse(preferences.dragToMove)
        XCTAssertEqual(preferences.openLevels, 3)
    }

    func testALateAnswerForAnotherProjectNeverReplacesTheWidgetsAwaitingList() async throws {
        let source = FakeWorkSource(fixture())
        source.awaiting = [WorkRowValue(ref: "w_fixed001", state: "fixed", type: "task", title: "One", project: "App")]
        source.holdAwaitingProject = "App"
        let model = WidgetAwaitingConfirm(source: source)
        let slow = Task { await model.load(project: "App") }
        await settle { source.resumeAwaiting != nil }
        source.awaiting = [WorkRowValue(ref: "w_fixed002", state: "fixed", type: "task", title: "Two", project: "Other")]
        await model.load(project: "Other")
        source.resumeAwaiting?.resume()
        await slow.value
        XCTAssertEqual(model.rows.map(\.ref), ["w_fixed002"])
    }

    func testTheWidgetsAwaitingListFollowsStoreChanges() async throws {
        let source = FakeWorkSource(fixture())
        let model = WidgetAwaitingConfirm(source: source)
        model.settle = .milliseconds(20)
        let follow = Task { await model.followChanges(project: nil) }
        defer { follow.cancel() }
        await settle { source.subscriptions == 1 }
        source.awaiting = [WorkRowValue(ref: "w_fixed001", state: "fixed", type: "task", title: "One", project: "App")]
        source.tick()
        await settle { model.rows.map(\.ref) == ["w_fixed001"] }
    }

    func testTheContainerCountLeavesOutEpicsThePlanTreeShows() {
        let (snapshot, outline) = planFixture()
        XCTAssertEqual(WorkItemsProjection.sectionContainers(snapshot.containers, outline: outline.nodes).map(\.ref),
                       ["h_build001"])
    }

    private func render<V: View>(_ view: V, name: String) throws -> String {
        let renderer = ImageRenderer(content: view.padding(16).background(Color.black).environment(\.colorScheme, .dark))
        renderer.scale = 2
        let image = try XCTUnwrap(renderer.cgImage)
        if let folder = ProcessInfo.processInfo.environment["WORK_SNAPSHOT_DIR"] {
            let url = URL(fileURLWithPath: folder).appendingPathComponent("\(name).png")
            let destination = try XCTUnwrap(CGImageDestinationCreateWithURL(url as CFURL, "public.png" as CFString, 1, nil))
            CGImageDestinationAddImage(destination, image, nil)
            XCTAssertTrue(CGImageDestinationFinalize(destination))
        }
        let request = GenesisKitFixtureTextRequest()
        try recognizeText(in: image, with: request)
        return (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }.joined(separator: "\n")
    }
}


extension WorkScreenTests {
    /// A snooze from a row's menu offers the same Undo as the inspector's: back to no snooze, or to the day it had.
    func testARowMenuSnoozeOffersAnUndoToNoSnoozeOrToTheDayBefore() async throws {
        let source = FakeWorkSource(fixture())
        let model = WorkScreenModel(source: source, reloadInterval: 0.2, settle: 0.05)
        await awaitSnapshot(model) { model.activate() }
        defer { model.deactivate() }
        func undoLast() throws {
            let notice = try XCTUnwrap(model.noticeStack.notices.last { $0.actions.contains { $0.label == "Undo" } })
            notice.actions.first { $0.label == "Undo" }?.perform(notice.id)
        }
        let snooze = WorkScreenAction.snooze(ref: "w_spot0001", until: "2026-12-15")
        let snoozed = await model.write(snooze)
        XCTAssertTrue(snoozed)
        try undoLast()
        await settle { source.performed.count == 2 }
        XCTAssertEqual(source.performed, [snooze, .unsnooze(ref: "w_spot0001")])

        source.snapshotValue.snoozed = ["w_spot0001": "2026-12-15"]
        model.reload()
        await settle { model.snapshot?.snoozed["w_spot0001"] != nil }
        let later = WorkScreenAction.snooze(ref: "w_spot0001", until: "2026-12-20")
        let moved = await model.write(later)
        XCTAssertTrue(moved)
        try undoLast()
        await settle { source.performed.count == 4 }
        XCTAssertEqual(source.performed.last, snooze, "Undo moves the snooze back to its day")
        let unsnoozed = await model.write(.unsnooze(ref: "w_spot0001"))
        XCTAssertTrue(unsnoozed)
        try undoLast()
        await settle { source.performed.count == 6 }
        XCTAssertEqual(source.performed.last, snooze, "Undo of an unsnooze snoozes it to the same day again")
    }
}


extension WorkScreenTests {
    /// An item opened by its ref while it is snoozed shows in the list: the snoozed items show, and the filter stays.
    func testOpeningASnoozedItemShowsTheSnoozedItemsAndKeepsTheFilter() async throws {
        var snapshot = fixture()
        snapshot.snoozed = ["w_spot0001": "2026-12-15"]
        let source = FakeWorkSource(snapshot)
        source.detailValue = try JSONDecoder().decode(WorkItemDetail.self, from: Data(#"""
        {"item": {"id": "w_spot0001", "title": "Snoozed fixture", "type": "bug", "state": "spotted", "project": "App"},
         "refs": {"out": [], "in": []}, "pointers": [], "log": []}
        """#.utf8))
        let model = WorkScreenModel(source: source, reloadInterval: 0.2, settle: 0.05)
        await awaitSnapshot(model) { model.activate() }
        defer { model.deactivate() }
        XCTAssertFalse(model.visibleRefs.contains("w_spot0001"))
        model.openItem("w_spot0001")
        await settle { model.filter.showsSnoozed }
        XCTAssertTrue(model.visibleRefs.contains("w_spot0001"))
        var expected = WorkFilter.default
        expected.showsSnoozed = true
        XCTAssertEqual(model.filter, expected, "only the snoozed items are added; nothing else of the filter changes")
    }
}

extension WorkScreenTests {
    // MARK: - The verb keys and the sections with nothing in them

    func testAnItemKeyIsItsOwnPressAndOneSetWithTheWeb() {
        func key(_ characters: String, shift: Bool = false, chord: Bool = false) -> WorkItemKey? {
            WorkItemKey(characters: characters, shift: shift, otherModifiers: chord)
        }
        XCTAssertEqual(key("s"), .state)
        XCTAssertEqual(key("a"), .assign)
        XCTAssertEqual(key("D", shift: true), .due)
        XCTAssertEqual(key("t"), .tags)
        XCTAssertEqual(key("l"), .tags)
        XCTAssertEqual(key("m"), .move)
        XCTAssertNil(key("d"), "d alone is nobody's")
        XCTAssertNil(key("F", shift: true), "finish has no key of its own: it is in the state menu")
        XCTAssertNil(key("a", chord: true), "⌘A selects all")
        XCTAssertFalse(WorkItemKey.claim.isOffered(state: "open", claimed: true))
        XCTAssertFalse(WorkItemKey.move.isOffered(state: "done", claimed: false))
    }

    func testTheStateMenuNamesEachVerbAndKeepsARefusedStateWithItsReason() {
        let rows = WorkStateRow.rows(from: "active", answers: [
            "fixed": WorkDryAnswer(becomes: "done"),
            "spotted": WorkDryAnswer(refusal: "Only an accepted item goes back."),
        ])
        XCTAssertEqual(rows.map(\.state), WorkStateRow.states)
        XCTAssertEqual(rows.map(\.verb.rawValue),
                       ["unaccept", "release", "claim", "finish", "finish", "drop", "reopen"])
        XCTAssertEqual(rows[2].hint, "now")
        XCTAssertEqual(rows[3].hint, "finish, which makes it Done")
        XCTAssertFalse(rows[0].pickable)
        XCTAssertEqual(rows[0].refusal, "Only an accepted item goes back.")
        XCTAssertEqual(WorkStateRow.verb(to: "done", from: "fixed"), .confirm)
    }

    func testTheWorkerMenuListsOnlyLiveSessionsOfTheProject() {
        let sessions = [
            WorkSessionValue(sessionId: "one", harness: "codex", project: "App", live: true, items: 0),
            WorkSessionValue(sessionId: "two", harness: "codex", project: "Other", live: true, items: 0),
            WorkSessionValue(sessionId: "three", harness: "codex", project: "App", live: false, items: 0),
            WorkSessionValue(sessionId: "four", harness: "codex", project: "Other", live: true, items: 1,
                             projects: ["App"]),
        ]
        XCTAssertEqual(WorkWorkerMenu.live(sessions, project: "App").map(\.sessionId), ["one", "four"],
                       "a session whose items name the project counts, as on the web")
    }

    func testTheWebSettingsChooseWhatTheAKeyAndAStateChangeDo() {
        XCTAssertFalse(WorkWebSettings.defaults.claimsAtOnce)
        XCTAssertFalse(WorkWebSettings.defaults.asksInDialog)
        let chosen = WorkWebSettings(jsonData: Data(#"{"global":{"assignKey":"claim","stateFollowUp":"dialog"}}"#.utf8))
        XCTAssertTrue(chosen.claimsAtOnce)
        XCTAssertTrue(chosen.asksInDialog)
        XCTAssertEqual(WorkStateRow.commits(" abc1234, def5678  9f9f9f9"), ["abc1234", "def5678", "9f9f9f9"])
    }

    func testAKeyOpensTheMenuOfTheSelectedItemAndAnotherItemClosesIt() async throws {
        let (snapshot, _) = planFixture()
        let model = WorkScreenModel(source: FakeWorkSource(snapshot))
        model.activate()
        defer { model.deactivate() }
        XCTAssertFalse(model.press(.state), "no item is selected")
        model.openItem("w_feat0001")
        XCTAssertTrue(model.press(.state))
        let first = try XCTUnwrap(model.menu)
        XCTAssertEqual([first.ref, first.key.rawValue], ["w_feat0001", WorkItemKey.state.rawValue])
        XCTAssertTrue(model.press(.state))
        XCTAssertEqual(model.menu, first, "the same key keeps the open menu")
        XCTAssertTrue(model.press(.due))
        model.closeMenu(first)
        XCTAssertEqual(model.menu?.key, .due, "a late write of the first menu leaves the second one open")
        model.closeMenu(model.menu)
        XCTAssertNil(model.menu)
        XCTAssertTrue(model.press(.state))
        model.openItem("w_feat0002")
        XCTAssertNil(model.menu, "the menu names one item")
    }

    /// Each edit writes the whole list, so the second one must hold the first before the item is read again.
    func testASecondTagEditIsBuiltOnTheFirstAndWrittenAfterIt() async {
        let writes = WorkTagWrites()
        var written: [[String]] = []
        var refuse = false
        let write: @MainActor ([String]) async -> Bool = { next in
            written.append(next)
            return !refuse
        }
        writes.save(["perf"], write: write)
        XCTAssertEqual(writes.shown, ["perf"])
        writes.save((writes.shown ?? []) + ["ui"], write: write)
        writes.itemRead()
        XCTAssertEqual(writes.shown, ["perf", "ui"], "a read during a write keeps the edit on screen")
        await writes.last?.value
        XCTAssertEqual(written, [["perf"], ["perf", "ui"]])
        XCTAssertEqual(writes.shown, ["perf", "ui"], "the taken list stays until the item is read")

        refuse = true
        writes.save(["perf", "ui", "docs"], write: write)
        await writes.last?.value
        XCTAssertEqual(writes.shown, ["perf", "ui"], "a refused edit goes back to what the store has")
        writes.itemRead()
        XCTAssertNil(writes.shown)
    }

    /// A tags menu opened again before the item is read again shows the last edit; a read that holds it ends that.
    func testAReadOlderThanTheLastTagEditKeepsTheEdit() async {
        let writes = WorkTagWrites()
        writes.save(["perf"]) { _ in true }
        await writes.last?.value
        writes.itemRead([])
        XCTAssertEqual(writes.shown, ["perf"], "a cached copy of the item without the edit is older than the write")
        writes.itemRead(["perf"])
        XCTAssertNil(writes.shown, "a read that holds the edit ends it")
        writes.save(["ui"]) { _ in true }
        await writes.last?.value
        writes.itemRead(["docs"], now: Date().addingTimeInterval(WorkTagWrites.readLag + 1))
        XCTAssertNil(writes.shown, "a later read wins, also when another surface changed the tags")
    }

    /// A read inside the lag is not lost: the list follows the item when the lag ends.
    func testATagReadInsideTheLagIsFollowedWhenTheLagEnds() async {
        let writes = WorkTagWrites()
        writes.lag = 0.05
        writes.save(["perf"]) { _ in true }
        await writes.last?.value
        writes.itemRead(["docs"])
        XCTAssertEqual(writes.shown, ["perf"])
        await writes.settling?.value
        XCTAssertNil(writes.shown)

        writes.save(["ui"]) { _ in true }
        writes.itemRead(["docs"])
        await writes.last?.value
        XCTAssertEqual(writes.shown, ["ui"])
        await writes.settling?.value
        XCTAssertNil(writes.shown, "a read during the write counts too")
    }

    func testATagEditWaitsForAnotherWriteOfItsItem() async {
        let source = FakeWorkSource(planFixture().0)
        let model = WorkScreenModel(source: source)
        await awaitSnapshot(model) { model.activate() }
        defer { model.deactivate() }
        source.holdWrite = true
        let claim = Task { await model.write(.claim(ref: "w_feat0001")) }
        while source.resumeWrite == nil { await Task.yield() }
        source.holdWrite = false
        let tags = Task { await model.writeTags(ref: "w_feat0001", tags: ["perf"], project: "App") }
        for _ in 0..<20 { await Task.yield() }
        XCTAssertEqual(source.performed, [.claim(ref: "w_feat0001")])
        source.resumeWrite?.resume()
        let taken = await [claim.value, tags.value]
        XCTAssertEqual(taken, [true, true])
        XCTAssertEqual(source.performed, [.claim(ref: "w_feat0001"), .setTags(ref: "w_feat0001", tags: ["perf"])])
    }

    func testAClaimedOpenHandoffOffersARelease() {
        func offers(_ type: String, _ state: String, worker: String?, refs: [WorkItemDetail.Ref] = []) -> Bool {
            var item = WorkItemDetail.Item(id: "w_one", title: "One", type: type, state: state)
            item.worker = worker
            return WorkItemDetail(item: item, refs: refs).offersRelease
        }
        XCTAssertTrue(offers("task", "active", worker: nil))
        XCTAssertTrue(offers("handoff", "open", worker: "alice"))
        XCTAssertTrue(offers("handoff", "reopened", worker: "alice"))
        XCTAssertTrue(offers("task", "open", worker: "alice",
                             refs: [.init(kind: "member-of", other: "h_one", outgoing: true)]))
        XCTAssertFalse(offers("task", "open", worker: "alice"))
        XCTAssertFalse(offers("handoff", "open", worker: nil))
        XCTAssertFalse(offers("handoff", "done", worker: "alice"))
    }

    func testTheModelKeepsOneTagEditListPerItem() {
        let model = WorkScreenModel(source: FakeWorkSource(planFixture().0))
        XCTAssertTrue(model.tagWrites(for: "w_feat0001") === model.tagWrites(for: "w_feat0001"))
        XCTAssertFalse(model.tagWrites(for: "w_feat0001") === model.tagWrites(for: "w_feat0002"))
    }

    func testAWriteClearsOnlyTheDraftsNobodyEditedSinceThePress() {
        let drafts = WorkItemInspectorDrafts()
        let proof = WorkItemInspectorDrafts.Key(ref: "w_menu0001", purpose: "finish")
        let commits = WorkItemInspectorDrafts.Key(ref: "w_menu0001", purpose: "finish-commits")
        drafts.binding(proof).wrappedValue = "ran the tests"
        drafts.binding(commits).wrappedValue = "abc1234"
        let clearSent = drafts.holding([proof, commits])
        drafts.binding(commits).wrappedValue = "abc1234, def5678"
        clearSent()
        XCTAssertEqual(drafts.binding(proof).wrappedValue, "")
        XCTAssertEqual(drafts.binding(commits).wrappedValue, "abc1234, def5678")
    }

    func testAMenuOfAnItemThatCannotBeReadSaysWhy() async throws {
        let (snapshot, _) = planFixture()
        let model = WorkScreenModel(source: FakeWorkSource(snapshot))
        model.activate()
        defer { model.deactivate() }
        model.openItem("w_gone0001")
        await settle { model.failure != nil }
        XCTAssertTrue(model.press(.due))
        let menu = try XCTUnwrap(model.menu)
        let text = try render(WorkMenuCard(model: model, drafts: WorkItemInspectorDrafts(), menu: menu),
                              name: "work-menu-failure")
        XCTAssertTrue(text.contains("Could not read"), text)
        XCTAssertFalse(text.contains("Reading the item"), text)
    }

    /// A narrow one-line row whose only fact is its updated time still draws it.
    func testACompactRowWithOnlyAnUpdatedTimeDrawsIt() throws {
        let suite = "genesiskit-tests-work-updated-\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let preferences = WorkOutlinePreferences(store: defaults)
        preferences.dragToMove = false
        func drawn(_ updated: String?) throws -> String {
            let snapshot = WorkSnapshotValue(project: "App", containers: [
                WorkContainerValue(ref: "h_time0001", type: "handoff", state: "active", title: "Receipts", open: 1,
                                   total: 1, members: [WorkRowValue(ref: "w_time0001", state: "open", type: "task",
                                                                    title: "Repair the export", updated: updated)]),
            ], triage: [])
            let list = WorkItemsView(snapshot: snapshot,
                                     projection: WorkItemsProjection(snapshot: snapshot, expanded: ["h_time0001"]),
                                     filter: .default, selection: nil, pending: [], outlinePreferences: preferences,
                                     select: { _ in },
                                     toggleExpansion: { _, _ in }, showMore: {}, clearFilters: {}, retryIndex: {},
                                     looks: .plain, perform: { _ in true })
            // Hosted in a window: the narrow layout follows the measured width, which one render pass never takes.
            let (window, host) = HostedShot.host(list.background(Color.black).environment(\.colorScheme, .dark),
                                                 size: CGSize(width: 440, height: 320))
            defer { window.close() }
            RunLoop.main.run(until: Date().addingTimeInterval(0.4))
            let request = GenesisKitFixtureTextRequest()
            try recognizeText(in: try XCTUnwrap(HostedShot.bitmap(host)?.cgImage), with: request)
            return (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }.joined(separator: "\n")
        }
        XCTAssertNotEqual(try drawn("2020-03-04T10:00:00Z"), try drawn(nil))
    }

    /// The menus as drawn, for a look (`WORK_SNAPSHOT_DIR`).
    func testTheStateMenuDrawsItsStatesVerbsAndReasons() throws {
        let item = WorkItemDetail.Item(id: "w_menu0001", title: "Draw the menu", type: "task", state: "open")
        let view = WorkStateMenu(model: WorkScreenModel(source: FakeWorkSource(planFixture().0)),
                                 drafts: WorkItemInspectorDrafts(), item: item,
                                 answers: ["spotted": WorkDryAnswer(refusal: "Only an accepted item goes back."),
                                           "active": WorkDryAnswer(), "fixed": WorkDryAnswer(becomes: "done"),
                                           "done": WorkDryAnswer(), "dropped": WorkDryAnswer(),
                                           "reopened": WorkDryAnswer(refusal: "Only a closed item reopens.")])
            .frame(width: 440)
        let text = try render(view, name: "work-state-menu")
        for word in ["Spotted", "unaccept", "Only an accepted item goes back.", "Dropped", "drop", "now"] {
            XCTAssertTrue(text.contains(word), "missing \(word) in:\n\(text)")
        }
    }

    // MARK: - The item list's rows, an item found elsewhere and a failed second read

    private static let pragueCalendar: Calendar = {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "Europe/Prague") ?? .current
        return calendar
    }()

    /// The split of a row's line: the facts take what the title leaves, at most 40% when the title needs more and
    /// never less than their least; the title wraps instead of losing words.
    func testARowLineGivesTheTitleTheRoomAndTheFactsTheirLeast() {
        func split(_ width: CGFloat, lead: CGFloat, trail: CGFloat, least: CGFloat) -> [CGFloat] {
            let parts = WorkRowLine.widths(available: width, leadIdeal: lead, trailIdeal: trail, trailLeast: least,
                                           spacing: 8)
            return [parts.lead, parts.trail]
        }
        XCTAssertEqual(split(608, lead: 300, trail: 200, least: 80), [300, 200], "both whole when they fit")
        XCTAssertEqual(split(508, lead: 450, trail: 300, least: 80), [300, 200], "a long title leaves the facts 40%")
        XCTAssertEqual(split(508, lead: 450, trail: 120, least: 80), [380, 120],
                       "small facts stay whole and the title takes the rest")
        XCTAssertEqual(split(208, lead: 450, trail: 300, least: 120), [80, 120], "a narrow line keeps the facts' least")
        XCTAssertEqual(split(100, lead: 450, trail: 300, least: 120), [0, 92],
                       "a line narrower than the facts' least gives them the room, never more")
        XCTAssertEqual(split(400, lead: 900, trail: 0, least: 0), [400, 0], "a row with no facts gives the title the line")
    }

    /// A row with a long title, a severity, a due day and a session as its worker: wide, the worker shows its name and
    /// its model; narrow, the title keeps every word (it wraps) and the worker keeps its name while the model gives
    /// way first.
    func testARowWithALongTitleKeepsItsWordsAndItsWorkerGivesWayByTheModelFirst() throws {
        let title = "Repair the receipt export so every archived invoice keeps its images and totals"
        let row = WorkRowValue(ref: "w_long0001", state: "open", type: "bug", severity: "high",
                               worker: "claude-code a1b2c3d4", title: title, due: "2026-12-18")
        let snapshot = WorkSnapshotValue(project: "App", containers: [
            WorkContainerValue(ref: "h_long0001", type: "handoff", state: "active", title: "Receipts", open: 1, total: 1,
                               members: [row]),
        ], triage: [])
        let looks = WorkRowLooks(sessions: [
            WorkSessionValue(sessionId: Self.titledSession, harness: "claude-code", harnessLabel: "Claude Code",
                             title: "Polish the parser", model: "sonnet-9", items: 1),
        ])
        let suite = "genesiskit-tests-work-long-\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let preferences = WorkOutlinePreferences(store: defaults)
        // The wrapping row is the choice beside the default of one line.
        preferences.oneLineRows = false
        preferences.dragToMove = false
        func drawn(_ width: CGFloat) throws -> String {
            let list = WorkItemsView(snapshot: snapshot,
                                     projection: WorkItemsProjection(snapshot: snapshot, expanded: ["h_long0001"]),
                                     filter: .default, selection: nil, pending: [], outlinePreferences: preferences,
                                     select: { _ in },
                                     toggleExpansion: { _, _ in }, showMore: {}, clearFilters: {}, retryIndex: {},
                                     looks: looks, perform: { _ in true })
            return try render(list.frame(width: width, alignment: .topLeading), name: "work-row-long-\(Int(width))")
        }
        let wide = try drawn(1400)
        XCTAssertTrue(wide.contains("Polish the parser"), "a wide row names its worker by the session's title:\n\(wide)")
        XCTAssertTrue(wide.contains("sonnet"), "a wide row has room for the model:\n\(wide)")
        let narrow = try drawn(600)
        let read = Set(narrow.lowercased().components(separatedBy: CharacterSet.alphanumerics.inverted))
        for word in title.lowercased().split(separator: " ") {
            XCTAssertTrue(read.contains(String(word)), "the title keeps \"\(word)\":\n\(narrow)")
        }
        XCTAssertTrue(narrow.contains("Polish the parser"), "the worker keeps its name:\n\(narrow)")
        XCTAssertFalse(narrow.contains("sonnet"), "the model gives way first:\n\(narrow)")
        XCTAssertFalse(narrow.contains("claude-code"), "the worker never reads as the store's label:\n\(narrow)")
    }

    /// A spotted item whose maker is a session with no title reads by the harness and the short id, never by the
    /// whole id.
    func testATriageRowWithAnUntitledSessionShowsTheHarnessAndTheShortId() throws {
        let untitled = WorkSessionValue(sessionId: Self.otherSession, harness: "claude-code", harnessLabel: "Claude Code",
                                        items: 1)
        let looks = WorkRowLooks(sessions: [untitled])
        let face = try XCTUnwrap(looks.maker(by: Self.otherSession, harness: "claude"))
        XCTAssertEqual(face.name, "Claude Code")
        XCTAssertEqual(face.shortId, "e5f6a7b8")
        XCTAssertEqual(face.sessionId, Self.otherSession, "the whole id stays behind the name, for its tooltip and copy")
        let unknown = try XCTUnwrap(WorkRowLooks.plain.maker(by: Self.otherSession, harness: "claude"))
        XCTAssertEqual(unknown.name, "Claude Code",
                       "a session the read does not name reads as the harness that spotted it, by the harness's name")
        XCTAssertEqual(unknown.shortId, "e5f6a7b8")
        XCTAssertEqual(WorkRowLooks.plain.maker(by: "Tidy the parser", harness: "claude")?.name, "Tidy the parser")

        let snapshot = WorkSnapshotValue(project: "App", containers: [], triage: [
            WorkTriageValue(ref: "w_spot0201", group: "spotted", type: "bug", state: "spotted",
                            title: "Seen by a session with no title", spottedBy: Self.otherSession,
                            spottedHarness: "claude", createdTs: "2026-12-14T08:30:00Z"),
        ])
        let list = WorkItemsView(snapshot: snapshot, projection: WorkItemsProjection(snapshot: snapshot), filter: .default,
                                 selection: nil, pending: [], select: { _ in }, toggleExpansion: { _, _ in },
                                 showMore: {}, clearFilters: {}, retryIndex: {}, looks: looks, perform: { _ in true })
        let drawn = try render(list.frame(width: 900, alignment: .topLeading), name: "work-row-untitled-maker")
        XCTAssertTrue(drawn.contains("Claude Code"), "the maker reads by its harness:\n\(drawn)")
        XCTAssertFalse(drawn.contains("ccccdddd0001"), "the maker never shows its whole id:\n\(drawn)")
    }

    /// "<title> is in <project>": an item found by its ref in another project reads by its title.
    func testAnItemFoundInAnotherProjectIsNamedByItsTitle() throws {
        let detail = try JSONDecoder().decode(WorkItemDetail.self, from: Data(#"""
        {"item": {"id": "w_else0001", "title": "Repair the export", "type": "bug", "state": "open", "project": "Other"},
         "refs": {"out": [], "in": []}, "pointers": [], "log": []}
        """#.utf8))
        XCTAssertEqual(WorkItemsView.foundElsewhereWords(detail.item, home: "Other"),
                       "\u{201C}Repair the export\u{201D} is in Other")
    }

    /// A failed read after a first read keeps the rows under one line that says so, from when and why, with Try
    /// again; a first read that failed stands alone, with no such line.
    func testAFailedSecondReadKeepsTheRowsUnderOneLineThatSaysFromWhen() async throws {
        let at = try XCTUnwrap(ISO8601DateFormatter().date(from: "2026-12-15T21:18:00Z"))
        let line = WorkStaleRead(reason: "the work service is not running", readAt: at)
            .words(now: at, calendar: Self.pragueCalendar)
        XCTAssertEqual(line.lead, "The items could not be read again; this is from Dec 15, 22:18.")
        XCTAssertEqual(line.detail, "The work service is not running.")
        XCTAssertEqual(WorkStaleRead(reason: "x", readAt: nil).words().lead,
                       "The items could not be read again; this is from the last read.")
        XCTAssertEqual(WorkStaleRead.sentence("Not read: the socket closed\nat line 4"), "The socket closed.")

        let failing = FakeWorkSource(fixture())
        failing.readsToFail = 100
        let first = WorkScreenModel(source: failing, reloadInterval: 0.2, settle: 0.05)
        first.activate()
        await settle { first.failure != nil }
        XCTAssertNil(first.snapshot)
        XCTAssertNil(first.staleRead, "a first read that failed has no rows to keep")
        first.deactivate()

        let source = FakeWorkSource(fixture())
        let model = WorkScreenModel(source: source, reloadInterval: 0.2, settle: 0.05)
        await awaitSnapshot(model) { model.activate() }
        defer { model.deactivate() }
        let readAt = try XCTUnwrap(model.listReadAt)
        XCTAssertNil(model.staleRead)
        source.readsToFail = 100
        model.reload()
        await settle { model.staleRead != nil }
        let stale = try XCTUnwrap(model.staleRead)
        XCTAssertNotNil(model.snapshot, "the rows of the first read stay")
        XCTAssertEqual(stale.readAt, readAt)
        XCTAssertEqual(stale.words().detail, "Fixture read failed.")

        let rows = try XCTUnwrap(model.results)
        let snapshot = try XCTUnwrap(model.snapshot)
        let list = WorkItemsView(snapshot: snapshot, projection: rows, filter: model.filter, selection: nil, pending: [],
                                 select: { _ in }, toggleExpansion: { _, _ in }, showMore: {}, clearFilters: {},
                                 retryIndex: {}, staleRead: stale, retryRead: {}, perform: { _ in true })
        let drawn = try render(list.frame(width: 800, alignment: .topLeading), name: "work-items-stale")
        XCTAssertTrue(drawn.contains("could not be read again"), "the line over the rows:\n\(drawn)")
        XCTAssertTrue(drawn.contains("Fixture read failed"), "the reason as its own sentence:\n\(drawn)")
        XCTAssertTrue(drawn.contains("Build the work items"), "the rows stay:\n\(drawn)")

        source.readsToFail = 0
        model.retryList()
        await settle { model.staleRead == nil }
        XCTAssertGreaterThan(try XCTUnwrap(model.listReadAt), readAt, "Try again reads the list again")
    }
}
