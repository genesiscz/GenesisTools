import AppKit
import Foundation
@testable import GenesisKit
import GenesisKitBase
import GenesisKitTestSupport
import SwiftUI
import Vision
import XCTest

/// The session reads of the Work screen (work UX round 4, native P2): one session face that follows the web's
/// `workerFace` case for case, the whole actor and a pointer's label from `show`, the sessions and the web's saved
/// documents through the typed client, and a half-typed edit that waits per item and field. Every id and name is
/// invented, and nothing here writes to a store.
@MainActor
final class WorkSessionsTests: XCTestCase {
    private static let titled = "a1b2c3d4-1111-4111-8111-111111111111"
    private static let untitled = "b2c3d4e5-2222-4222-8222-222222222222"
    private static let unknown = "c3d4e5f6-3333-4333-8333-333333333333"

    // MARK: - The faces follow worker-faces.json

    private struct Table: Decodable {
        struct Face: Decodable {
            var kind: String
            var text: String
            var label: String
            var harness: String?
            var harnessLabel: String?
            var shortId: String?
            var sessionId: String?
            var title: String?
            var model: String?
            var project: String?
            var live: Bool?
            var lastAt: String?
        }
        struct Case: Decodable {
            var name: String
            /// A stamp, or a label, a whole id or a name kept as plain words (`WorkDetailActor.name`).
            var who: WorkDetailActor
            var sessions: [WorkSessionValue]
            var face: Face
            var tooltip: String
        }
        var v: Int
        var cases: [Case]
    }

    /// `src/work/ui/lib/__fixtures__/worker-faces.json`, which `make-worker-faces.ts` writes from the web's code.
    private static var tableURL: URL {
        var root = URL(fileURLWithPath: #filePath)
        for _ in 0..<6 { root.deleteLastPathComponent() }
        return root.appendingPathComponent("src/work/ui/lib/__fixtures__/worker-faces.json")
    }

    func testEveryFaceOfTheWebsTableReadsTheSameAndNeverByItsWholeId() throws {
        let table = try JSONDecoder().decode(Table.self, from: Data(contentsOf: Self.tableURL))
        XCTAssertEqual(table.v, 1)
        XCTAssertGreaterThanOrEqual(table.cases.count, 10)
        let moment = ISO8601DateFormatter()
        moment.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let wholeId = try NSRegularExpression(pattern: "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
        for entry in table.cases {
            // A plain value goes in as the label a row or an assignee carries; a stamp as the actor of `show`.
            let face = entry.who.name == nil
                ? WorkSessionFace(actor: entry.who, label: nil, sessions: entry.sessions)
                : WorkSessionFace(actor: nil, label: entry.who.name, sessions: entry.sessions)
            let expected = entry.face
            XCTAssertEqual(face.kind.rawValue, expected.kind, entry.name)
            XCTAssertEqual(face.text, expected.text, entry.name)
            XCTAssertEqual(face.label, expected.label, entry.name)
            XCTAssertEqual(face.harness, expected.harness, entry.name)
            XCTAssertEqual(face.harnessLabel, expected.harnessLabel, entry.name)
            XCTAssertEqual(face.shortId, expected.shortId, entry.name)
            XCTAssertEqual(face.sessionId, expected.sessionId, entry.name)
            XCTAssertEqual(face.title, expected.title, entry.name)
            XCTAssertEqual(face.model, expected.model, entry.name)
            XCTAssertEqual(face.project, expected.project, entry.name)
            XCTAssertEqual(face.live, expected.live, entry.name)
            XCTAssertEqual(face.lastAt, expected.lastAt.flatMap { moment.date(from: $0) }, entry.name)
            // The web draws a session's title, else the harness a person says, else the short id; the others by words.
            let name = expected.kind == "session"
                ? [expected.title, expected.harnessLabel ?? expected.harness, expected.shortId].compactMap { $0 }
                    .first { !$0.isEmpty }
                : expected.text
            XCTAssertEqual(face.name, name, entry.name)
            let range = NSRange(face.name.startIndex..., in: face.name)
            XCTAssertNil(wholeId.firstMatch(in: face.name, range: range), "\(entry.name): \(face.name)")
            let tooltip = face.tooltip.split(separator: "\n").filter { !$0.hasPrefix("Last active") }.joined(separator: "\n")
            XCTAssertEqual(tooltip, entry.tooltip, entry.name)
        }
    }

    func testTheTooltipSaysWhenTheSessionWasLastActive() {
        let row = WorkSessionValue(sessionId: Self.titled, harness: "claude-code", harnessLabel: "Claude Code",
                                   title: "Fix the login form", project: "Orchard",
                                   lastAt: Date(timeIntervalSince1970: 1_796_834_880))
        let face = WorkSessionFace(actor: nil, label: Self.titled, sessions: [row])
        let last = face.tooltip.split(separator: "\n").last.map(String.init)
        XCTAssertEqual(last?.hasPrefix("Last active "), true, face.tooltip)
        XCTAssertFalse(last?.contains("T") == true && last?.contains("Z") == true, "an ISO moment is not words: \(face.tooltip)")
    }

    // MARK: - show keeps the whole actor and a pointer's label

    func testAShowReplyKeepsTheWholeActorAndAPointersLabel() throws {
        let reply = """
        {"item": {"id": "w_fixture01", "title": "Sort the inbox", "type": "task", "state": "active", "project": "Orchard",
          "worker": {"kind": "agent", "harness": "claude-code", "sessionId": "\(Self.titled)", "sessionTitle": null,
                     "model": "opus", "host": null},
          "createdBy": {"kind": "owner", "harness": "web", "sessionId": null, "sessionTitle": null, "model": null,
                        "host": null, "project": "Orchard", "repoRoot": null},
          "fields": {}},
         "refs": {"out": [{"kind": "related", "to": "w_fixture02",
                           "by": {"kind": "agent", "harness": "codex", "sessionId": "\(Self.untitled)",
                                  "sessionTitle": "Plan the garden", "model": null}}],
                  "in": []},
         "pointers": [{"kind": "url", "target": "https://example.com/notes/design",
                       "meta": {"label": "Design notes", "mime": "text/html"}},
                      {"kind": "file", "target": "src/app/main.ts"}],
         "log": [{"seq": 1, "ts": "2026-12-09T16:48:00.000Z", "kind": "created",
                  "actor": {"kind": "agent", "harness": "claude-code", "sessionId": "\(Self.titled)",
                            "sessionTitle": "Fix the login form", "model": "opus"}},
                 {"seq": 2, "ts": "2026-12-09T17:02:00Z", "kind": "commented", "actor": "dana",
                  "payload": {"text": "Looks right"}}]}
        """
        let detail = try JSONDecoder().decode(WorkItemDetail.self, from: Data(reply.utf8))
        XCTAssertEqual(detail.item.workerActor,
                       WorkDetailActor(kind: "agent", harness: "claude-code", sessionId: Self.titled, model: "opus"))
        XCTAssertEqual(detail.item.worker, "claude-code", "the short label the views read today stays")
        XCTAssertEqual(detail.item.createdByActor?.surface, "web")
        XCTAssertEqual(detail.item.createdByLabel, "you")
        XCTAssertEqual(detail.refs.first?.byActor?.sessionId, Self.untitled)
        XCTAssertEqual(detail.refs.first?.byTitle, "Plan the garden")
        XCTAssertEqual(detail.pointers.map(\.label), ["Design notes", nil])
        XCTAssertEqual(detail.pointers.first?.meta["mime"], "text/html")
        XCTAssertEqual(detail.log.map(\.byActor?.sessionId), [Self.titled, nil])
        XCTAssertEqual(detail.log.last?.byActor?.name, "dana")
        XCTAssertEqual(detail.log.map(\.actor), ["Fix the login form", "dana"])

        let row = WorkSessionValue(sessionId: Self.titled, harness: "claude-code", harnessLabel: "Claude Code",
                                   title: "Fix the login form", project: "Orchard", model: "opus", live: true)
        let worker = WorkSessionFace(actor: detail.item.workerActor, label: nil, sessions: [row])
        XCTAssertEqual(worker.name, "Fix the login form", "the title comes from the sessions read when the stamp has none")
        XCTAssertEqual(worker.sessionId, Self.titled)
        XCTAssertEqual(WorkSessionFace(actor: detail.item.createdByActor, label: nil, sessions: []).name, "Owner · web")
        let unknown = WorkSessionFace(actor: detail.item.workerActor, label: nil, sessions: [])
        XCTAssertEqual(unknown.name, "Claude Code",
                       "a session nobody titled reads by its harness's name, before any sessions read and never by its id")
    }

    // MARK: - The typed client's sessions, saved documents and list times

    func testTheLiveSourceReadsTheSessionsTheWebsSavedDocumentsAndTheListTimes() async throws {
        let peer = FakeRPCPeer()
        try peer.start()
        defer { peer.stop() }
        let rpc = GenesisToolsRPC(path: peer.path, startService: {})
        defer { rpc.close() }
        let source = LiveWorkSource(rpc: rpc, walPath: peer.path + "-store/work.db-wal")
        let titled = Self.titled
        let answers = Task.detached { () throws -> [String: [String: Any]] in
            for method in ["hello", "subscribe"] {
                let request = try peer.line { $0["method"] as? String == method }
                let id = try XCTUnwrap(request["id"])
                peer.send(["jsonrpc": "2.0", "id": id, "result": [:]])
            }
            func ran(_ verb: String, _ data: Any) -> [String: Any] {
                ["status": "ran", "via": "service", "skipped": [],
                 "value": ["v": 1, "verb": verb, "ok": true, "data": data, "diagnostics": [], "next": []]]
            }
            var params: [String: [String: Any]] = [:]
            let sessions = try peer.line { $0["method"] as? String == "work.sessions" }
            params["sessions"] = sessions["params"] as? [String: Any]
            let session: [String: Any] = [
                "sessionId": titled, "harness": "claude-code", "harnessLabel": "Claude Code",
                "title": "Fix the login form", "project": "Orchard", "model": "opus",
                "lastAt": "2026-12-09T16:48:00.000Z", "live": true, "items": 3, "projects": ["Orchard"],
            ]
            let quiet: [String: Any] = [
                "sessionId": "b2c3d4e5-2222-4222-8222-222222222222", "harness": "codex", "harnessLabel": NSNull(),
                "title": NSNull(), "project": NSNull(), "model": NSNull(), "lastAt": "2026-12-01T08:05:00Z",
                "live": NSNull(), "items": 0, "projects": [],
            ]
            let sessionsId = try XCTUnwrap(sessions["id"])
            peer.send(["jsonrpc": "2.0", "id": sessionsId,
                       "result": ran("sessions", ["sessions": [session, quiet], "truncated": false])])
            let ui = try peer.line { $0["method"] as? String == "work.uiGet" }
            params["uiGet"] = ui["params"] as? [String: Any]
            let looks: [String: Any] = ["types": ["bug": ["color": "danger", "icon": "bug", "fill": "soft"]]]
            let uiId = try XCTUnwrap(ui["id"])
            let values: [String: Any] = ["web.labels": ["value": looks, "rev": 3], "web.settings": NSNull()]
            peer.send(["jsonrpc": "2.0", "id": uiId, "result": ran("uiGet", ["values": values])])
            let list = try peer.line { $0["method"] as? String == "work.list" }
            params["list"] = list["params"] as? [String: Any]
            let row: [String: Any] = [
                "ref": "w_fixture01", "state": "open", "type": "task", "title": "Sort the inbox", "project": "Orchard",
                "due": "2026-12-20", "updated": "2026-12-15T09:00:00.000Z",
            ]
            let listId = try XCTUnwrap(list["id"])
            peer.send(["jsonrpc": "2.0", "id": listId, "result": ran("list", [row])])
            return params
        }

        let sessions = try await source.sessions(project: "Orchard", query: "  login ")
        let documents = try await source.uiState(keys: ["web.labels", "web.settings"])
        let rows = try await source.list(project: "Orchard")
        let params = try await answers.value

        XCTAssertEqual(sessions.map(\.sessionId), [titled, "b2c3d4e5-2222-4222-8222-222222222222"])
        XCTAssertEqual(sessions.first?.title, "Fix the login form")
        XCTAssertEqual(sessions.first?.live, true)
        XCTAssertEqual(sessions.first?.lastAt, Date(timeIntervalSince1970: 1_796_834_880))
        XCTAssertNil(sessions.last?.live)
        XCTAssertNil(sessions.last?.title)
        XCTAssertNotNil(sessions.last?.lastAt, "a moment without fractional seconds reads too")
        XCTAssertEqual(params["sessions"]?["project"] as? String, "Orchard")
        XCTAssertEqual(params["sessions"]?["q"] as? String, "login", "the typed words go trimmed")

        XCTAssertEqual(params["uiGet"]?["keys"] as? [String], ["web.labels", "web.settings"])
        XCTAssertEqual(Set(documents.keys), ["web.labels"], "a key nobody saved is absent")
        let labels = try XCTUnwrap(documents["web.labels"])
        let parsed = try XCTUnwrap(JSONSerialization.jsonObject(with: labels) as? NSDictionary)
        XCTAssertEqual(parsed, ["types": ["bug": ["color": "danger", "icon": "bug", "fill": "soft"]]] as NSDictionary)

        let fields = try XCTUnwrap(params["list"]?["fields"] as? [String])
        XCTAssertTrue(Set(["due", "updated"]).isSubset(of: fields), "\(fields)")
        XCTAssertEqual(rows.first?.due, "2026-12-20")
        XCTAssertEqual(rows.first?.updated, "2026-12-15T09:00:00.000Z")
    }

    func testAnOutlineNodeKeepsWhenItWasMadeAndSinceWhenItIsInItsState() throws {
        let node = """
        {"ref": "w_fixture01", "state": "active", "type": "task", "title": "Sort the inbox", "project": "Orchard",
         "key": "w_fixture01", "above": null, "via": "root", "depth": 0, "children": 0,
         "rollup": {"total": 0, "open": 0, "states": {}}, "match": true, "tags": [], "due": "2026-12-20",
         "updatedTs": "2026-12-15T09:00:00.000Z", "createdTs": "2026-12-01T08:00:00.000Z",
         "stateSinceTs": "2026-12-14T10:00:00.000Z", "blockedBy": 0}
        """
        let value = try JSONDecoder().decode(WorkOutlineNodeValue.self, from: Data(node.utf8))
        XCTAssertEqual(value.createdTs, "2026-12-01T08:00:00.000Z")
        XCTAssertEqual(value.stateSinceTs, "2026-12-14T10:00:00.000Z")
        XCTAssertEqual(value.row.due, "2026-12-20")
        XCTAssertEqual(value.row.updated, "2026-12-15T09:00:00.000Z")
        XCTAssertEqual(value.row.created, "2026-12-01T08:00:00.000Z")
    }

    func testASourceWithoutTheReadsSaysSo() async {
        final class Bare: WorkSource {
            func projects() async throws -> [String] { [] }
            func snapshot(project: String) async throws -> WorkSnapshotValue { WorkSnapshotValue(project: project, containers: [], triage: []) }
            func detail(ref: String) async throws -> WorkItemDetail { throw WorkSourceError("none") }
            func notify(project: String) async throws -> [WorkNotifyRow] { [] }
            func perform(_ action: WorkScreenAction, project: String) async throws -> WorkActionOutcome {
                WorkActionOutcome(ok: true, message: "")
            }
            func changes() -> AsyncStream<WorkSourceEvent> { AsyncStream { $0.finish() } }
        }
        let source: WorkSource = Bare()
        do {
            _ = try await source.sessions(project: nil, query: nil)
            XCTFail("a source without sessions must refuse")
        } catch {
            XCTAssertEqual(error.localizedDescription, "This source cannot read the sessions.")
        }
        do {
            _ = try await source.uiState(keys: ["web.labels"])
            XCTFail("a source without the saved documents must refuse")
        } catch {
            XCTAssertEqual(error.localizedDescription, "This source cannot read the web's saved settings.")
        }
    }

    // MARK: - A half-typed edit waits per item and field

    func testAnInlineDraftSurvivesAnotherItemAndEndsOnSaveOrEsc() {
        let drafts = WorkItemInspectorDrafts()
        drafts.setInline("dana", "w_fixture01", "assignee")
        drafts.setInline("alice", "w_fixture02", "assignee")
        drafts.setInline("Sort the inbox again", "w_fixture02", "title")
        XCTAssertEqual(drafts.inline("w_fixture01", "assignee"), "dana", "another item's draft leaves this one")
        XCTAssertEqual(drafts.inline("w_fixture02", "assignee"), "alice")
        XCTAssertEqual(drafts.inline("w_fixture02", "title"), "Sort the inbox again")
        XCTAssertNil(drafts.inline("w_fixture01", "title"))
        XCTAssertNotNil(drafts.inlineSince("w_fixture01", "assignee"))

        drafts.setInline("Sort the inbox", "w_fixture02", "title", saved: "Sort the inbox")
        XCTAssertNil(drafts.inline("w_fixture02", "title"), "typing the saved text back ends the draft")
        drafts.setInline(nil, "w_fixture01", "assignee")
        XCTAssertNil(drafts.inline("w_fixture01", "assignee"), "a save or Esc ends the draft")
        XCTAssertNil(drafts.inlineSince("w_fixture01", "assignee"))
        XCTAssertEqual(drafts.inline("w_fixture02", "assignee"), "alice")
    }

    // MARK: - The name view gives way in order

    func testTheNameKeepsItsTitleAndLetsTheModelGoFirstWhenTheRoomIsShort() throws {
        let row = WorkSessionValue(sessionId: Self.titled, harness: "claude-code", harnessLabel: "Claude Code",
                                   title: "Fix the login form", project: "Orchard", model: "opus-model", live: true)
        let face = WorkSessionFace(actor: nil, label: "claude-code a1b2c3d4", sessions: [row])
        let wide = try drawn(WorkSessionName(face: face, showModel: true), width: 420)
        XCTAssertTrue(wide.contains("Fix the login form"), wide)
        XCTAssertTrue(wide.contains("a1b2c3d4"), wide)
        XCTAssertTrue(wide.contains("opus-model"), wide)
        let narrow = try drawn(WorkSessionName(face: face, showModel: true), width: 205)
        XCTAssertTrue(narrow.contains("Fix the login form"), narrow)
        XCTAssertFalse(narrow.contains("opus-model"), "the model gives way first: \(narrow)")
        let copy = try drawn(WorkSessionName(face: face, copy: true), width: 420)
        XCTAssertTrue(copy.contains("Fix the login form"), copy)
        XCTAssertEqual(copy.components(separatedBy: "a1b2c3d4").count - 1, 1, "the copy chip shows the short id once: \(copy)")
    }

    // MARK: - The check of round 4 (F1, F3, F4)

    /// F3: a harness reads by its name before the sessions read ends; the label keeps the store's word for the filter.
    func testAHarnessReadsByItsNameBeforeTheSessionsReadEnds() {
        let stamp = WorkDetailActor(kind: "agent", harness: "claude-code", sessionId: Self.unknown, model: nil)
        let worker = WorkSessionFace(actor: stamp, label: nil, sessions: [])
        XCTAssertEqual(worker.name, "Claude Code")
        XCTAssertEqual(worker.text, "Claude Code c3d4e5f6")
        let row = WorkSessionFace(actor: nil, label: "claude-code c3d4e5f6", sessions: [])
        XCTAssertEqual(row.name, "Claude Code")
        XCTAssertEqual(row.label, "claude-code c3d4e5f6", "the label keeps the store's word for the worker filter")
        XCTAssertEqual(WorkSessionFace(actor: nil, label: "other-agent 0a1b2c3d", sessions: []).name, "other-agent",
                       "a word no driver claims stays the store's word")
        XCTAssertEqual(WorkSessionFace.harnessName("codex"), "Codex")
        XCTAssertEqual(WorkSessionFace.harnessName("claude"), "Claude Code")
    }

    /// F4: an assignee that is a session id nobody knows reads "Session" beside its copy chip, never the id twice.
    func testASessionNobodyKnowsReadsSessionBesideItsCopyChip() throws {
        let face = WorkSessionFace(actor: nil, label: Self.unknown, sessions: [])
        XCTAssertEqual(face.name, "c3d4e5f6", "the face keeps the name of the web's table; the view picks the word")
        XCTAssertEqual(WorkSessionName.shownName(face, chipHoldsId: true), "Session")
        XCTAssertEqual(WorkSessionName.shownName(face, chipHoldsId: false), "c3d4e5f6")
        let codex = WorkSessionFace(actor: WorkDetailActor(kind: "agent", harness: "codex", sessionId: Self.unknown, model: nil),
                                    label: nil, sessions: [])
        XCTAssertEqual(WorkSessionName.shownName(codex, chipHoldsId: true), "Codex", "a known harness is the word")
        let text = try drawn(WorkSessionName(face: face, copy: true), width: 420)
        XCTAssertTrue(text.contains("Session"), text)
        XCTAssertEqual(text.components(separatedBy: "c3d4e5f6").count - 1, 1, "the id shows once, on the chip: \(text)")
    }

    /// F1: in a narrow Worker row the copy chip's short id gives way before the name; the chip keeps its glyph.
    func testTheCopyChipsShortIdGivesWayBeforeTheName() throws {
        let stamp = WorkDetailActor(kind: "agent", harness: "claude-code", sessionId: Self.unknown, model: "opus")
        let row = WorkSessionValue(sessionId: Self.unknown, harness: "claude-code", harnessLabel: "Claude Code")
        let face = WorkSessionFace(actor: stamp, label: nil, sessions: [row])
        var wholeNameAndGlyph = false
        for width in stride(from: CGFloat(90), through: 260, by: 10) {
            let text = try drawn(WorkSessionName(face: face, copy: true, showModel: true), width: width)
            let wholeName = text.contains("Claude Code")
            let id = text.contains("c3d4e5f6")
            XCTAssertFalse(!wholeName && id, "at \(width) pt the name is cut while the chip keeps its short id: \(text)")
            if wholeName && !id { wholeNameAndGlyph = true }
        }
        XCTAssertTrue(wholeNameAndGlyph, "some width keeps the whole name beside the chip's glyph alone")
    }

    private func drawn(_ view: some View, width: CGFloat) throws -> String {
        let (window, host) = HostedShot.host(view.font(.system(size: 13)).padding(4).frame(maxWidth: .infinity, alignment: .leading),
                                             size: CGSize(width: width, height: 36))
        defer { window.close() }
        let image = try XCTUnwrap(HostedShot.bitmap(host)?.cgImage)
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.usesLanguageCorrection = false
        try recognizeText(in: image, with: request)
        return (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }.joined(separator: " ")
    }
}
