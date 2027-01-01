import AppKit
import GenesisKitBase
import SwiftUI
import XCTest
@testable import GenesisToolsHost

@MainActor
final class RequestPresentShots: XCTestCase {
    func testNoticeShots() throws {
        guard let prefix = ProcessInfo.processInfo.environment["REQUEST_PRESENT_SHOTS"] else {
            throw XCTSkip("set REQUEST_PRESENT_SHOTS to a file prefix for rendered pictures")
        }
        var request = try RequestPresentTests.request()
        request.deadlineSeconds = 120
        request.title = "Your export is ready"
        request.reason = "The report finished and is ready to read. Acknowledge this notice to close it."
        try render(request, to: prefix + "-notice.png")
        request.reason = Array(repeating: "The export includes the selected entries and their attachments. The original files are still available in the project.", count: 6).joined(separator: "\n\n")
        try render(request, to: prefix + "-long-reason.png")
    }
    /// The questions about an AI account as `consentNotice` (src/utils/ai/consent/notice.ts) writes them, with invented
    /// accounts: the first one, one with a guess and 13 accounts, one after a limit, one that costs money, and one with
    /// a model per row and a model menu. Each
    /// is drawn dark and light; the long list also scrolled to its end.
    func testAccountQuestionShots() throws {
        guard let prefix = ProcessInfo.processInfo.environment["REQUEST_PRESENT_SHOTS"] else {
            throw XCTSkip("set REQUEST_PRESENT_SHOTS to a file prefix for rendered pictures")
        }
        let all = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(Self.questions.utf8)) as? [String: [String: Any]])
        for (name, notice) in all {
            var request = try RequestPresentTests.question(notice)
            request.deadlineSeconds = 120
            for (scheme, suffix) in [(ColorScheme.dark, "dark"), (ColorScheme.light, "light")] {
                try render(request, to: "\(prefix)-\(name)-\(suffix).png", scheme: scheme)
                if name == "many" {
                    try render(request, to: "\(prefix)-\(name)-scrolled-\(suffix).png", scheme: scheme, scrolled: true)
                }
            }
        }
    }

    /// The account questions of a run, as `consentNotice` wrote them into the JSON file named by REQUEST_PRESENT_NOTICES
    /// (`{name: {notice, text}}`), each closed and with its text open, dark and light. Invented names and texts only.
    func testFactsShots() throws {
        let environment = ProcessInfo.processInfo.environment
        guard let prefix = environment["REQUEST_PRESENT_SHOTS"], let notices = environment["REQUEST_PRESENT_NOTICES"] else {
            throw XCTSkip("set REQUEST_PRESENT_SHOTS and REQUEST_PRESENT_NOTICES for rendered pictures")
        }
        let home = FileManager.default.temporaryDirectory.appendingPathComponent("shots-\(UUID().uuidString)")
        let folder = GenesisToolsHome.url("ai/sends", isDirectory: true, in: home.path)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        setenv(GenesisToolsHome.variable, home.path, 1)
        defer { unsetenv(GenesisToolsHome.variable) }
        let all = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: notices))) as? [String: [String: Any]])
        for (name, entry) in all {
            var notice = try XCTUnwrap(entry["notice"] as? [String: Any])
            let text = entry["text"] as? String
            if let text, var textFile = notice["textFile"] as? [String: Any] {
                let file = folder.appendingPathComponent("\(name).txt")
                try text.write(to: file, atomically: true, encoding: .utf8)
                textFile["file"] = file.path
                notice["textFile"] = textFile
            }
            var request = try RequestPresentTests.question(notice)
            request.deadlineSeconds = 120
            for (scheme, suffix) in [(ColorScheme.dark, "dark"), (ColorScheme.light, "light")] {
                try render(request, to: "\(prefix)-\(name)-closed-\(suffix).png", scheme: scheme)
                if text != nil {
                    try render(request, to: "\(prefix)-\(name)-open-\(suffix).png", scheme: scheme, opened: true)
                }
            }
        }
    }

    private static let questions = #"""
    {"first":{"kind":"notice","id":"q1","title":"Clips wants to use your Claude account","reason":"It writes the script of \"Why is a cloud so heavy?\".","fields":[{"label":"Asked by","value":"You, with the command tools clips script"},{"label":"Yes is for","value":"Clips: scripts of your videos"},{"label":"Not for","value":"titles and hooks of your clips, reading the words of your streams, notes on your clips"},{"label":"Sends","value":"1 video, tokens not known yet"},{"label":"The text","value":"The text is built when the run starts."},{"label":"Model","value":"Claude Sonnet, low effort"},{"label":"Cost","value":"In your plan, no money"}],"buttons":{"confirm":"Use it","decline":"Not now"},"rows":[{"id":"acc_0","title":"work","detail":"5 h 34% used, week 61% used","ticked":true,"available":true},{"id":"acc_1","title":"personal","detail":"5 h 34% used, week 61% used","ticked":false,"available":true}],"remember":[{"id":"once","title":"Just this once"},{"id":"1h","title":"For 1 hour"},{"id":"2h","title":"For 2 hours"},{"id":"4h","title":"For 4 hours"},{"id":"8h","title":"For 8 hours"},{"id":"today","title":"Today until midnight"},{"id":"1d","title":"For 1 day"},{"id":"3d","title":"For 3 days"},{"id":"7d","title":"For 7 days"},{"id":"30d","title":"For 30 days"},{"id":"always","title":"Always"}],"footnote":"The ticked accounts are used in turn: the first until its limit, then the next.","picture":"person.crop.circle","pictureAccent":"sparkles"},"many":{"kind":"notice","id":"q2","title":"Clips wants to use your Claude account","reason":"It writes the script of \"Why is a cloud so heavy?\".","fields":[{"label":"Asked by","value":"You, with the command tools clips script"},{"label":"Yes is for","value":"Clips: scripts of your videos"},{"label":"Not for","value":"titles and hooks of your clips, reading the words of your streams, notes on your clips"},{"label":"Sends","value":"1 video, about 13,000 tokens (as its last 5 runs)"},{"label":"The text","value":"The text is built when the run starts."},{"label":"Model","value":"Claude Sonnet, low effort"},{"label":"Cost","value":"In your plan, no money"}],"buttons":{"confirm":"Use it","decline":"Not now"},"rows":[{"id":"acc_0","title":"work","detail":"5 h 0% used, week 0% used","ticked":true,"available":true},{"id":"acc_1","title":"personal","detail":"5 h 7% used, week 11% used","ticked":true,"available":true},{"id":"acc_2","title":"team-a","detail":"5 h 14% used, week 22% used","ticked":false,"available":true},{"id":"acc_3","title":"team-b","detail":"5 h 21% used, week 33% used","ticked":false,"available":true},{"id":"acc_4","title":"studio","detail":"5 h 28% used, week 44% used","ticked":false,"available":true},{"id":"acc_5","title":"alice@example.com","detail":"5 h 35% used, week 55% used","ticked":false,"available":true},{"id":"acc_6","title":"bob@example.com","detail":"5 h 42% used, week 66% used","ticked":false,"available":true},{"id":"acc_7","title":"carol@example.com","detail":"5 h 49% used, week 77% used","ticked":false,"available":true},{"id":"acc_8","title":"backup","detail":"5 h 56% used, week 8% used","ticked":false,"available":true},{"id":"acc_9","title":"lab","detail":"5 h 63% used, week 19% used","ticked":false,"available":true},{"id":"acc_10","title":"night","detail":"5 h 70% used, week 30% used","ticked":false,"available":true},{"id":"acc_11","title":"spare","detail":"5 h 77% used, week 41% used","ticked":false,"available":true},{"id":"acc_12","title":"archive","detail":"5 h 84% used, week 52% used","ticked":false,"available":true}],"remember":[{"id":"once","title":"Just this once"},{"id":"1h","title":"For 1 hour"},{"id":"2h","title":"For 2 hours"},{"id":"4h","title":"For 4 hours"},{"id":"8h","title":"For 8 hours"},{"id":"today","title":"Today until midnight"},{"id":"1d","title":"For 1 day"},{"id":"3d","title":"For 3 days"},{"id":"7d","title":"For 7 days"},{"id":"30d","title":"For 30 days"},{"id":"always","title":"Always"}],"footnote":"The ticked accounts are used in turn: the first until its limit, then the next.","picture":"person.crop.circle","pictureAccent":"sparkles"},"limit":{"kind":"notice","id":"q3","title":"Your Claude account is at its limit","reason":"\"work\" is at its limit until 19:10.\nNot finished yet: It writes the script of \"Why is a cloud so heavy?\".","fields":[{"label":"Asked by","value":"You, with the command tools clips script"},{"label":"Yes is for","value":"Clips: scripts of your videos"},{"label":"Not for","value":"titles and hooks of your clips, reading the words of your streams, notes on your clips"},{"label":"Sends","value":"1 video, about 13,000 tokens"},{"label":"The text","value":"The text is built when the run starts."},{"label":"Model","value":"Claude Sonnet, low effort"},{"label":"Cost","value":"In your plan, no money"}],"buttons":{"confirm":"Use it","decline":"Not now"},"rows":[{"id":"acc_1","title":"personal","detail":"5 h 34% used, week 61% used","ticked":true,"available":true},{"id":"acc_0","title":"work","detail":"At its limit until 19:10","ticked":false,"available":false},{"id":"acc_old","title":"old","detail":"Its plan is expired","ticked":false,"available":false,"selectable":false}],"remember":[{"id":"once","title":"Just this once"},{"id":"1h","title":"For 1 hour"},{"id":"2h","title":"For 2 hours"},{"id":"4h","title":"For 4 hours"},{"id":"8h","title":"For 8 hours"},{"id":"today","title":"Today until midnight"},{"id":"1d","title":"For 1 day"},{"id":"3d","title":"For 3 days"},{"id":"7d","title":"For 7 days"},{"id":"30d","title":"For 30 days"},{"id":"always","title":"Always"}],"footnote":"The ticked accounts are used in turn: the first until its limit, then the next.","picture":"person.crop.circle","pictureAccent":"sparkles"},"models":{"kind":"notice","id":"q5","title":"Reminders wants to use your AI account","reason":"It writes the text of a reminder.","fields":[{"label":"Asked by","value":"You, with the command tools work remind"},{"label":"Yes is for","value":"Reminders: the text of a reminder"},{"label":"Sends","value":"1 work item, about 900 tokens"},{"label":"The text","value":"The text is built when the run starts."},{"label":"Cost","value":"In your plan, no money"}],"buttons":{"confirm":"Use it","decline":"Not now"},"rows":[{"id":"acc_0","title":"work","detail":"5 h 34% used, week 61% used","ticked":true,"available":true,"choice":{"label":"Model","options":[{"id":"sonnet","title":"Claude Sonnet 5.6, recommended"},{"id":"opus","title":"Claude Opus 5.5"}]}},{"id":"acc_1","title":"personal","detail":"Claude Sonnet 5.6. 5 h 7% used, week 11% used","ticked":false,"available":true},{"id":"acc_2","title":"studio","detail":"GPT-6.3 Astra. 5 h 12% used, week 20% used","ticked":false,"available":true}],"remember":[{"id":"once","title":"Just this once"},{"id":"1h","title":"For 1 hour"},{"id":"today","title":"Today until midnight"},{"id":"always","title":"Always"}],"footnote":"The ticked accounts are used in turn: the first until its limit, then the next.","picture":"person.crop.circle","pictureAccent":"sparkles"},"money":{"kind":"notice","id":"q4","title":"Clips wants to use your AI account","reason":"It writes the script of \"Why is a cloud so heavy?\".","fields":[{"label":"Asked by","value":"You, with the command tools clips script"},{"label":"Yes is for","value":"Clips: scripts of your videos"},{"label":"Not for","value":"titles and hooks of your clips, reading the words of your streams, notes on your clips"},{"label":"Sends","value":"1 video, about 13,000 tokens"},{"label":"The text","value":"The text is built when the run starts."},{"label":"Model","value":"Claude Sonnet"},{"label":"Cost","value":"Costs real money, see each account"}],"buttons":{"confirm":"Use it","decline":"Not now"},"rows":[{"id":"acc_p","title":"paid key","detail":"Costs real money: about $0.06, and it stops near $2.00 for this yes","ticked":false,"available":true}],"remember":[{"id":"once","title":"Just this once, up to about $2.00"},{"id":"1h","title":"For 1 hour, up to about $2.00"},{"id":"2h","title":"For 2 hours, up to about $2.00"},{"id":"4h","title":"For 4 hours, up to about $2.00"},{"id":"8h","title":"For 8 hours, up to about $2.00"},{"id":"today","title":"Today until midnight, up to about $2.00"},{"id":"1d","title":"For 1 day, up to about $2.00"},{"id":"3d","title":"For 3 days, up to about $2.00"},{"id":"7d","title":"For 7 days, up to about $2.00"},{"id":"30d","title":"For 30 days, up to about $2.00"}],"footnote":"","picture":"person.crop.circle","pictureAccent":"sparkles"}}
    """#

    private func render(_ params: RequestPresentParams, to path: String, scheme: ColorScheme = .dark, scrolled: Bool = false, opened: Bool = false) throws {
        _ = NSApplication.shared
        let model = RequestWindowContent.build(params)
        model.setShowsText(opened)
        model.refresh(items: [], summary: model.selected.isEmpty && params.remember != nil ? "Choose an account" : nil)
        let host = NSHostingView(rootView: ApprovalDialogView(model: model).background(Color(nsColor: .windowBackgroundColor)).environment(\.colorScheme, scheme))
        host.frame = CGRect(origin: .zero, size: host.fittingSize)
        let window = NSWindow(contentRect: CGRect(origin: CGPoint(x: -10_000, y: -10_000), size: host.fittingSize), styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.appearance = NSAppearance(named: scheme == .dark ? .darkAqua : .aqua)
        window.alphaValue = 0
        window.ignoresMouseEvents = true
        window.contentView = host
        window.order(.below, relativeTo: 0)
        defer { window.close() }
        RunLoop.main.run(until: Date().addingTimeInterval(0.8))
        host.layoutSubtreeIfNeeded()
        if scrolled { try scrollToEnd(host) }
        let rep = try XCTUnwrap(host.bitmapImageRepForCachingDisplay(in: host.bounds))
        host.cacheDisplay(in: host.bounds, to: rep)
        try FileManager.default.createDirectory(at: URL(fileURLWithPath: path).deletingLastPathComponent(), withIntermediateDirectories: true)
        try XCTUnwrap(rep.representation(using: .png, properties: [:])).write(to: URL(fileURLWithPath: path))
    }

    private func scrollToEnd(_ view: NSView) throws {
        var waiting = [view]
        while let next = waiting.popLast() {
            if let scroll = next as? NSScrollView, let document = scroll.documentView {
                let bottom = max(0, document.frame.height - scroll.contentView.bounds.height)
                scroll.contentView.scroll(to: NSPoint(x: 0, y: document.isFlipped ? bottom : 0))
                scroll.reflectScrolledClipView(scroll.contentView)
                RunLoop.main.run(until: Date().addingTimeInterval(0.4))
                return
            }
            waiting.append(contentsOf: next.subviews)
        }
        XCTFail("no list to scroll")
    }
}
