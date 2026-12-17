import AppKit
import GenesisKitTestSupport
import SwiftUI
import Vision
import XCTest
@testable import GenesisKit

/// Draws markdown with the kit's renderer, as GenesisTools' host does, so the pictures show real headings and lists.
private final class InspectorMarkdownHost: NSObject, GenesisKitHost {
    func transcriptMarkdown(_ text: String, style: TranscriptMarkdownStyle) -> AnyView? {
        AnyView(MarkdownContentView(markdown: text, style: MarkdownStyle(style).with { $0.wikilinks = false }))
    }
}

@MainActor
private final class InspectorSource: WorkSource {
    let value: WorkItemDetail
    /// The web's saved documents and the project's sessions the model reads beside the list.
    var documents: [String: Data] = [:]
    var sessionRows: [WorkSessionValue] = []
    init(_ value: WorkItemDetail) { self.value = value }
    func sessions(project: String?, query: String?) async throws -> [WorkSessionValue] { sessionRows }
    func uiState(keys: [String]) async throws -> [String: Data] { documents.filter { keys.contains($0.key) } }
    func projects() async throws -> [String] { ["Ledger"] }
    func snapshot(project: String) async throws -> WorkSnapshotValue { WorkSnapshotValue(project: project, containers: [], triage: []) }
    func detail(ref: String) async throws -> WorkItemDetail { value }
    func notify(project: String) async throws -> [WorkNotifyRow] { [] }
    func perform(_ action: WorkScreenAction, project: String) async throws -> WorkActionOutcome {
        WorkActionOutcome(ok: true, message: action.done)
    }
    func changes() -> AsyncStream<WorkSourceEvent> { AsyncStream { _ in } }
}

/// The inspector of one rich bug at a narrow and a wide width: what it shows, where each part sits, and the pictures.
@MainActor
final class WorkInspectorLayoutTests: XCTestCase {
    static let detailJSON = #"""
    {"item":{"id":"w_doc00001","type":"bug","state":"open","project":"Ledger","rev":6,
      "title":"Invoice export drops the currency on a null rate","tags":["export","ledger"],"severity":"high",
      "body":"## Summary\n\nThe export writes an empty currency column when the rate of a line is null. The importer then refuses the whole file.\n\n## Steps\n\n1. Make a manual credit note.\n2. Run the nightly export.\n\n### Notes\n\nThe credit note has no rate on purpose.",
      "acceptance":"- [ ] A line with a null rate exports the currency of its invoice\n- [x] A test covers the credit note case",
      "fields":{"where":"services/export/src/LineFormatter.kt:118","why":"A credit note has no rate, and the formatter reads its currency without a check.",
        "userSees":"The finance team gets no export for that day.","cost":"About two hours","production":true,
        "start":"2026-12-09","due":"2026-12-12","estimate":2,"assignee":"owner"},
      "worker":null,
      "createdBy":{"kind":"agent","harness":"claude-code","sessionTitle":"Export review","project":"Ledger"},
      "createdTs":"2026-12-09T09:00:00.000Z","updatedTs":"2026-12-10T08:30:00.000Z"},
     "refs":{"out":[],"in":[]},"pointers":[],
     "log":[{"seq":2,"ts":"2026-12-10T08:30:00.000Z","item":"w_doc00001","actor":{"kind":"owner"},"kind":"edited","payload":{}},
            {"seq":1,"ts":"2026-12-09T09:00:00.000Z","item":"w_doc00001","actor":{"kind":"agent","harness":"claude-code"},"kind":"created","payload":{}}]}
    """#

    func testABugReadsAsPropertiesAndADocumentAtANarrowAndAWideWidth() async throws {
        GenesisKit.install(InspectorMarkdownHost())
        defer { GenesisKit.install(nil) }
        let detail = try JSONDecoder().decode(WorkItemDetail.self, from: Data(Self.detailJSON.utf8))
        let model = WorkScreenModel(source: InspectorSource(detail), reloadInterval: 60, settle: 0.05)
        model.activate()
        var deadline = Date().addingTimeInterval(3)
        while model.snapshot == nil && Date() < deadline { try await Task.sleep(for: .milliseconds(10)) }
        model.openItem("w_doc00001")
        deadline = Date().addingTimeInterval(3)
        while model.itemDetail == nil && Date() < deadline { try await Task.sleep(for: .milliseconds(10)) }
        XCTAssertEqual(model.itemDetail?.item.id, "w_doc00001")
        defer { model.deactivate() }
        FrameProbe.reset()
        FrameProbe.enabled = true
        defer { FrameProbe.enabled = false; FrameProbe.reset() }
        for (name, width) in [("narrow", CGFloat(400)), ("wide", CGFloat(720))] {
            FrameProbe.reset()
            let size = NSSize(width: width, height: 1900)
            let view = WorkItemInspector(model: model, drafts: WorkItemInspectorDrafts(), projectRoot: nil,
                                         openCommit: { _ in }, openPullRequest: { _ in },
                                         externalLink: { text, _ in AnyView(Text(verbatim: text)) })
                .frame(width: size.width, height: size.height)
                .background(Color(nsColor: KitPalette.background))
                .environment(\.colorScheme, .dark)
            let window = QuietWindow(AnyView(view), size: size)
            defer { window.close() }
            await window.settle(0.8)
            let content = try XCTUnwrap(window.window.contentView)
            let bitmap = try XCTUnwrap(content.bitmapImageRepForCachingDisplay(in: content.bounds))
            content.cacheDisplay(in: content.bounds, to: bitmap)
            let image = try XCTUnwrap(bitmap.cgImage)
            if let folder = ProcessInfo.processInfo.environment["WORK_SHOTS"] {
                let url = URL(fileURLWithPath: folder).appendingPathComponent("work-inspector-bug-\(name).png")
                let destination = try XCTUnwrap(CGImageDestinationCreateWithURL(url as CFURL, "public.png" as CFString, 1, nil))
                CGImageDestinationAddImage(destination, image, nil)
                XCTAssertTrue(CGImageDestinationFinalize(destination))
            }
            // Read in bands: one tall picture loses lines to the recognizer's downscale.
            var lines: [String] = []
            for top in stride(from: 0, to: image.height, by: 900) {
                let band = try XCTUnwrap(image.cropping(to: CGRect(x: 0, y: top, width: image.width,
                                                                   height: min(960, image.height - top))))
                let request = VNRecognizeTextRequest()
                request.recognitionLevel = .accurate
                try recognizeText(in: band, with: request)
                lines += (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }
            }
            let text = lines.joined(separator: "\n")
            XCTAssertTrue(text.contains("Invoice export drops"), text)
            for expected in ["Item", "People", "Plan", "Bug facts", "Dates", "What a user sees", "In production",
                             "Yes, a live user can hit it", "Description", "Acceptance", "Summary", "Steps",
                             "Export review", "Clear"] {
                XCTAssertTrue(text.contains(expected), "\(name): missing \(expected) in:\n\(text)")
            }
            // The recognizer reads the estimate "2 h" as "2 h" or "2h".
            XCTAssertTrue(text.contains("2 h") || text.contains("2h"), "\(name): missing the estimate in:\n\(text)")
            XCTAssertFalse(text.contains("## Summary"), "a heading never shows its marks:\n\(text)")
            XCTAssertFalse(text.contains("[ ]"), "the acceptance is a checklist, not its marks:\n\(text)")
            // Frames from the views themselves, top-left origin.
            let itemFrame = try XCTUnwrap(FrameProbe.frames["work.detail.group.item"], name)
            let peopleFrame = try XCTUnwrap(FrameProbe.frames["work.detail.group.people"], name)
            let factsFrame = try XCTUnwrap(FrameProbe.frames["work.detail.group.facts"], name)
            if name == "wide" {
                XCTAssertGreaterThan(peopleFrame.minX, itemFrame.maxX, "two groups to a row when wide")
                XCTAssertEqual(peopleFrame.minY, itemFrame.minY, accuracy: 2, "a row's groups start on one line")
                XCTAssertGreaterThan(factsFrame.width, itemFrame.width * 1.8, "the facts keep the full width")
            } else {
                XCTAssertEqual(peopleFrame.minX, itemFrame.minX, accuracy: 1, "one column when narrow")
                XCTAssertGreaterThan(peopleFrame.minY, itemFrame.maxY, "people below the item")
            }
        }
    }

    /// A heading inside an item's text is never larger than the inspector's own section titles.
    func testTheDocumentsHeadingsStaySmallerThanASectionTitle() {
        let sizes = MarkdownStyle(TranscriptMarkdownStyle.workDocument).headingSizes
        XCTAssertLessThan(sizes.max() ?? .infinity, WorkInspectorMetrics.sectionTitle)
        XCTAssertEqual(MarkdownStyle(TranscriptMarkdownStyle.workDocument).bodySize, 12)
    }

    func testTheValuesTheStoreKeepsAsTextReadAsWords() {
        XCTAssertEqual(WorkPropertyWords.hours("2"), "2 h")
        XCTAssertEqual(WorkPropertyWords.hours("1.5"), "1.5 h")
        XCTAssertEqual(WorkPropertyWords.hours("0.5"), "30 min")
        XCTAssertEqual(WorkPropertyWords.hours("soon"), "soon")
        XCTAssertEqual(WorkPropertyWords.production("true"), "Yes, a live user can hit it")
        XCTAssertEqual(WorkPropertyWords.assignee("owner"), "me")
        XCTAssertEqual(WorkPropertyWords.assignee("3f4e9da4-89b7-462b-a99f-f730998b02a0"), "session 3f4e9da4")
        XCTAssertEqual(WorkPropertyWords.assignee("alice"), "alice")
    }

    /// A field whose value is a list or a record reads as its items or as how many entries it has, never as JSON.
    func testAFieldThatIsAListOrARecordReadsAsWords() throws {
        let json = #"""
        {"id":"w_fields01","title":"Fields","type":"task","state":"open",
         "fields":{"steps":["build","sign"],"runs":[{"at":1},{"at":2}],"limits":{"cpu":{"max":1},"disk":2},"size":{"height":80,"width":120},
                   "nothing":null,"estimate":1.5,"production":true}}
        """#
        let item = try JSONDecoder().decode(WorkItemDetail.Item.self, from: Data(json.utf8))
        XCTAssertEqual(item.fields?["steps"], "build, sign")
        XCTAssertEqual(item.fields?["runs"], "2 entries")
        XCTAssertEqual(item.fields?["limits"], "2 entries")
        XCTAssertEqual(item.fields?["size"], "Height: 80, Width: 120")
        XCTAssertEqual(item.fields?["nothing"], "")
        XCTAssertEqual(item.fields?["estimate"], "1.5")
        XCTAssertEqual(item.fields?["production"], "true")
    }

    /// History of three days stands under three headings, a link names the other item apart from its words, and an
    /// attempt or a delivery with an unknown outcome leaves the outcome out.
    func testHistoryOfThreeDaysHasThreeHeadingsAndItsRowsSayWhatIsKnown() throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "Europe/Prague") ?? .current
        func at(_ day: Int, _ hour: Int) -> Date {
            calendar.date(from: DateComponents(year: 2026, month: 12, day: day, hour: hour, minute: 15)) ?? Date()
        }
        let now = at(16, 12)
        let events = [at(16, 10), at(16, 9), at(15, 18), at(9, 8)].enumerated().map { index, ts in
            WorkItemDetail.Event(seq: 10 - index, ts: ts, kind: "commented", actor: "dana")
        }
        let days = WorkHistoryDay.group(events, calendar: calendar)
        XCTAssertEqual(days.count, 3)
        XCTAssertEqual(days.map(\.events.count), [2, 1, 1])
        XCTAssertEqual(days.map { WorkDateWords.dayHeading($0.day, now: now, calendar: calendar) },
                       ["Today (16. 12.)", "Yesterday (15. 12.)", "Wednesday 9 December (9. 12.)"])
        XCTAssertEqual(WorkHistoryDay.exact(at(16, 10), now: now, calendar: calendar),
                       "Wednesday 16 December 2026, 10:15 (2 h ago)")
        XCTAssertEqual(WorkHistoryDay.exact(at(1, 8), now: now, calendar: calendar), "Tuesday 1 December 2026, 08:15")
        XCTAssertEqual(WorkHistoryDay.exact(at(16, 10), now: now, calendar: calendar, withAge: false),
                       "Wednesday 16 December 2026, 10:15", "a tooltip drawn again only at midnight has no age")
        // Half an hour after the spring change in Prague, 24 hours back lands two days back: Yesterday is the day before.
        let spring = calendar.date(from: DateComponents(year: 2026, month: 3, day: 30, hour: 0, minute: 30)) ?? Date()
        let sunday = calendar.date(from: DateComponents(year: 2026, month: 3, day: 29, hour: 10)) ?? Date()
        XCTAssertEqual(WorkDateWords.dayHeading(sunday, now: spring, calendar: calendar), "Yesterday (29. 3.)")
        // A Work date reads in the Gregorian calendar whatever the person's own one is.
        XCTAssertEqual(Calendar.work.identifier, .gregorian)
        XCTAssertNil(WorkMoment("2026-12-18T00:15+00:60", calendar: .work), "a minute of the offset past 59 is no moment")
        XCTAssertNotNil(WorkMoment("2026-12-18T00:15+05:30", calendar: .work))
        // An offset past the 18 hours of a fixed zone is still the moment it names, never the Mac's local time.
        XCTAssertEqual(WorkMoment("2026-12-18T00:15+19:00", calendar: .work)?.date,
                       ISO8601DateFormatter().date(from: "2026-12-17T05:15:00Z"))
        XCTAssertEqual(WorkMoment("2026-12-18T00:15-05:30", calendar: .work)?.date,
                       ISO8601DateFormatter().date(from: "2026-12-18T05:45:00Z"))
        XCTAssertNotNil(WorkMoment("2026-12-18T24:00:00.000Z", calendar: .work), "hour 24 is the midnight that ends the day")
        XCTAssertNil(WorkMoment("2026-12-18T24:00:00.500Z", calendar: .work), "a fraction after hour 24 is no moment")

        let log = #"""
        [{"seq":1,"ts":"2026-12-09T08:00:00.000Z","actor":{"kind":"owner","harness":"web"},"kind":"linked",
          "payload":{"kind":"blocks","to":"w_other001"}},
         {"seq":2,"ts":"2026-12-09T08:01:00.000Z","actor":"dana","kind":"logged","payload":{}},
         {"seq":3,"ts":"2026-12-09T08:02:00.000Z","actor":"dana","kind":"delivered",
          "payload":{"receipt":{"outcome":"queued","to":{"kind":"agent","harness":"codex","sessionTitle":"Export fix"}}}},
         {"seq":4,"ts":"2026-12-09T08:03:00.000Z","actor":"dana","kind":"delivered","payload":{"receipt":{"outcome":"unknown"}}},
         {"seq":5,"ts":"2026-12-09T08:04:00.000Z","actor":"dana","kind":"pointed",
          "payload":{"pointer":{"kind":"url","target":"https://example.com/a","meta":{"label":"Spec"}}}}]
        """#
        let decoded = try JSONDecoder().decode([WorkItemDetail.Event].self, from: Data(log.utf8))
        XCTAssertEqual(decoded[0].action, "linked it: blocks")
        XCTAssertEqual(decoded[0].subject, "w_other001")
        XCTAssertEqual(decoded[1].action, "logged an attempt")
        XCTAssertEqual(decoded[2].action, "queued a message for Export fix")
        XCTAssertEqual(decoded[3].action, "sent a message")
        XCTAssertEqual(decoded[4].action, "added link “Spec”")
    }

    /// F2: one claim is one History row. The claim and the move it wrote share a moment and the next seq, so the move
    /// joins the claim's row; a give-back does the same, and a move at another moment keeps its own row.
    func testOneClaimIsOneHistoryRow() throws {
        let json = #"""
        {"item":{"id":"w_claim001","type":"bug","state":"active","project":"Ledger","rev":3,
          "title":"Rates drop the currency","fields":{},"worker":null},
         "refs":{"out":[],"in":[]},"pointers":[],
         "log":[{"seq":1,"ts":"2026-12-14T10:05:00.000Z","actor":"dana","kind":"created","payload":{"type":"bug"}},
                {"seq":2,"ts":"2026-12-16T00:27:00.000Z","kind":"claimed","payload":{},
                 "actor":{"kind":"agent","harness":"claude-code","sessionId":"5e55a0b1-2222-4333-8444-555566667777"}},
                {"seq":3,"ts":"2026-12-16T00:27:00.000Z","kind":"moved","payload":{"from":"open","to":"active"},
                 "actor":{"kind":"agent","harness":"claude-code","sessionId":"5e55a0b1-2222-4333-8444-555566667777"}},
                {"seq":4,"ts":"2026-12-16T01:00:00.000Z","actor":"dana","kind":"released","payload":{}},
                {"seq":5,"ts":"2026-12-16T01:00:00.000Z","actor":"dana","kind":"moved","payload":{"from":"active","to":"open"}},
                {"seq":6,"ts":"2026-12-16T02:00:00.000Z","actor":"dana","kind":"moved","payload":{"from":"open","to":"active"}}]}
        """#
        let detail = try JSONDecoder().decode(WorkItemDetail.self, from: Data(json.utf8))
        XCTAssertEqual(detail.log.count, 6, "the journal keeps every change")
        XCTAssertEqual(detail.history.map(\.seq), [1, 2, 4, 6])
        XCTAssertEqual(detail.history.map(\.action), ["created it", "claimed it", "released it", "claimed it"])
    }

    /// An attachment reads by the name somebody gave it, else by its file's name or its link's host and path.
    func testAPointerWithALabelReadsByItsLabel() throws {
        let json = #"""
        [{"kind":"url","target":"https://example.com/specs/export?v=2","meta":{"label":"Export spec"}},
         {"kind":"file","target":"services/export/src/LineFormatter.kt:118"},
         {"kind":"file","target":"/tmp/upload/3f2a","meta":{"filename":"screenshot.png"}},
         {"kind":"url","target":"https://www.example.com/specs/export"},
         {"kind":"commit","target":"0123456789abcdef0123"}]
        """#
        let pointers = try JSONDecoder().decode([WorkItemDetail.Pointer].self, from: Data(json.utf8))
        XCTAssertEqual(pointers.map(WorkAttachmentWords.name),
                       ["Export spec", "LineFormatter.kt:118", "screenshot.png", "example.com/specs/export", "0123456789"])
    }

    func testMoreThanFiveChildrenFoldWhenFoldLongListsIsOn() {
        XCTAssertTrue(WorkInspectorTree.folds(12, preference: true))
        XCTAssertTrue(WorkInspectorTree.folds(6, preference: true))
        XCTAssertFalse(WorkInspectorTree.folds(5, preference: true))
        XCTAssertFalse(WorkInspectorTree.folds(12, preference: false))
        XCTAssertEqual(WorkInspectorTree.indent(9), WorkInspectorTree.indent(6))
    }

    /// The inspector of an item with a saved severity and project look, a worker with a title, twelve children, a named
    /// link and three days of history: the chips wear the saved colours, the worker reads by its title with its short
    /// id on a copy chip, the children fold behind their count, the link reads by its name, and each day has a heading.
    func testTheInspectorDrawsTheModelsLooksNamesTreeAndDays() async throws {
        GenesisKit.install(InspectorMarkdownHost())
        defer { GenesisKit.install(nil) }
        let sessionId = "facade42-0000-4000-8000-00000000abcd"
        let calendar = Calendar.current
        let today = calendar.startOfDay(for: Date())
        func day(_ offset: Int, _ hour: Int) -> Date {
            calendar.date(byAdding: .hour, value: hour, to: calendar.date(byAdding: .day, value: offset, to: today) ?? today)
                ?? today
        }
        let worker = WorkDetailActor(kind: "agent", harness: "claude-code", sessionId: sessionId,
                                     sessionTitle: "Ledger export fix", model: "opus")
        let item = WorkItemDetail.Item(id: "w_look0001", title: "Rates drop the currency", type: "bug", state: "active",
                                       project: "Ledger", severity: "high", workerActor: worker)
        let children = (1...12).map { n in
            WorkRowValue(ref: String(format: "w_kid%05d", n), state: "open", type: "task", title: "Child step \(n)")
        }
        let detail = WorkItemDetail(
            item: item,
            pointers: [.init(kind: "url", target: "https://example.com/specs/export", label: "Export spec")],
            log: [
                .init(seq: 4, ts: day(0, 0), kind: "claimed", actor: "Ledger export fix", byActor: worker),
                .init(seq: 3, ts: day(-1, 10), kind: "commented", actor: "dana", summary: "Seen on the night run."),
                .init(seq: 2, ts: day(-5, 11), kind: "commented", actor: "dana", summary: "First report."),
                .init(seq: 1, ts: day(-5, 9), kind: "created", actor: "dana"),
            ],
            ancestors: [WorkRowValue(ref: "w_epic0001", state: "open", type: "epic", title: "Ledger exports")],
            children: children)
        let source = InspectorSource(detail)
        source.documents = ["web.labels": Data(#"""
            {"v":1,"kinds":{"severity":{"high":{"color":"chart-3","fill":"solid"}},
                            "project":{"Ledger":{"color":"chart-5","fill":"solid"}}}}
            """#.utf8)]
        source.sessionRows = [WorkSessionValue(sessionId: sessionId, harness: "claude-code", harnessLabel: "Claude Code",
                                               title: "Ledger export fix", project: "Ledger", model: "opus")]
        XCTAssertNotEqual(WorkLabelWorld.empty.look(.severity, "high").color, "chart-3", "the saved look must differ")
        let model = WorkScreenModel(source: source, reloadInterval: 60, settle: 0.05)
        model.activate()
        defer { model.deactivate() }
        var deadline = Date().addingTimeInterval(3)
        while (model.snapshot == nil || model.sessions.isEmpty) && Date() < deadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        XCTAssertEqual(model.labelWorld.look(.severity, "high").color, "chart-3")
        XCTAssertEqual(model.labelWorld.look(.project, "Ledger").color, "chart-5")
        model.openItem("w_look0001")
        deadline = Date().addingTimeInterval(3)
        while model.itemDetail == nil && Date() < deadline { try await Task.sleep(for: .milliseconds(10)) }
        FrameProbe.reset()
        FrameProbe.enabled = true
        defer { FrameProbe.enabled = false; FrameProbe.reset() }
        let size = NSSize(width: 560, height: 1700)
        let severityInk = try XCTUnwrap(WorkLabelPalette.color("chart-3"))
        let projectInk = try XCTUnwrap(WorkLabelPalette.color("chart-5"))
        let view = VStack(spacing: 0) {
            HStack(spacing: 0) {
                Rectangle().fill(severityInk).frame(width: 20, height: 20).frameProbe("test.ink.severity")
                Rectangle().fill(projectInk).frame(width: 20, height: 20).frameProbe("test.ink.project")
                Spacer()
            }
            WorkItemInspector(model: model, drafts: WorkItemInspectorDrafts(), projectRoot: nil, foldsLongLists: true,
                              openCommit: { _ in }, openPullRequest: { _ in },
                              externalLink: { text, _ in AnyView(Text(verbatim: text)) })
        }
        .frame(width: size.width, height: size.height)
        .background(Color(nsColor: KitPalette.background))
        .environment(\.colorScheme, .dark)
        let window = QuietWindow(AnyView(view), size: size)
        defer { window.close() }
        await window.settle(0.8)
        let content = try XCTUnwrap(window.window.contentView)
        let bitmap = try XCTUnwrap(content.bitmapImageRepForCachingDisplay(in: content.bounds))
        content.cacheDisplay(in: content.bounds, to: bitmap)
        let image = try XCTUnwrap(bitmap.cgImage)
        if let folder = ProcessInfo.processInfo.environment["WORK_SHOTS"] {
            let url = URL(fileURLWithPath: folder).appendingPathComponent("work-inspector-looks.png")
            let destination = try XCTUnwrap(CGImageDestinationCreateWithURL(url as CFURL, "public.png" as CFString, 1, nil))
            CGImageDestinationAddImage(destination, image, nil)
            XCTAssertTrue(CGImageDestinationFinalize(destination))
        }
        // A chip's fill beside its left end, against a swatch of the saved colour drawn in the same picture.
        let scale = CGFloat(bitmap.pixelsWide) / content.bounds.width
        func pixel(_ point: CGPoint) -> [Int] {
            let color = bitmap.colorAt(x: Int(point.x * scale), y: Int(point.y * scale))
            return [color?.redComponent, color?.greenComponent, color?.blueComponent].map { Int(($0 ?? 0) * 255) }
        }
        for (chip, ink) in [("work.detail.label.severity", "test.ink.severity"), ("work.detail.label.project", "test.ink.project")] {
            let chipFrame = try XCTUnwrap(FrameProbe.frames[chip], chip)
            let inkFrame = try XCTUnwrap(FrameProbe.frames[ink], ink)
            let drawn = pixel(CGPoint(x: chipFrame.minX + 3, y: chipFrame.midY))
            let saved = pixel(CGPoint(x: inkFrame.midX, y: inkFrame.midY))
            XCTAssertTrue(zip(drawn, saved).allSatisfy { abs($0 - $1) <= 14 }, "\(chip): \(drawn) against \(saved)")
        }
        let headings = FrameProbe.frames.keys.filter { $0.hasPrefix("work.detail.history.day.") }
        XCTAssertEqual(headings.count, 3, "one heading per day: \(headings)")
        XCTAssertNotNil(FrameProbe.frames["work.detail.worker"])
        var lines: [String] = []
        for top in stride(from: 0, to: image.height, by: 900) {
            let band = try XCTUnwrap(image.cropping(to: CGRect(x: 0, y: top, width: image.width,
                                                               height: min(960, image.height - top))))
            let request = VNRecognizeTextRequest()
            request.recognitionLevel = .accurate
            try recognizeText(in: band, with: request)
            lines += (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }
        }
        let text = lines.joined(separator: "\n")
        for expected in ["Ledger export fix", "facade42", "In the tree", "Ledger exports", "This item", "12 children",
                         "Attachments", "Export spec", "Today", "Yesterday", "Seen on the night run"] {
            XCTAssertTrue(text.contains(expected), "missing \(expected) in:\n\(text)")
        }
        XCTAssertFalse(text.contains("Child step 7"), "twelve children start folded:\n\(text)")
        XCTAssertFalse(text.contains("example.com/specs"), "a named link reads by its name:\n\(text)")
        XCTAssertFalse(text.contains(sessionId), "a session never reads as its whole id:\n\(text)")
    }
}
