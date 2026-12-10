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
    init(_ value: WorkItemDetail) { self.value = value }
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
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "Europe/Prague") ?? .current
        let now = calendar.date(from: DateComponents(year: 2026, month: 12, day: 10, hour: 9)) ?? Date()
        XCTAssertEqual(WorkPropertyWords.distance("2026-12-12", now: now, calendar: calendar), "in 2 days")
        XCTAssertEqual(WorkPropertyWords.distance("2026-12-10", now: now, calendar: calendar), "today")
        XCTAssertEqual(WorkPropertyWords.distance("2026-12-06", now: now, calendar: calendar), "4 days ago")
    }
}
