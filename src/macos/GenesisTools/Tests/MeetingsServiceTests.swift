import AppKit
import Darwin
import Foundation
import GenesisKitTestSupport
import SwiftUI
import Vision
import XCTest
@testable import GenesisToolsMeetings

/// The fixture TypeScript writes for this side: src/meetings/lib/service/__fixtures__/meetings-protocol.json, one real
/// request and reply per Meetings service method and event.
private enum MeetingsFixture {
    static var checkout: URL {
        URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    }

    static var url: URL {
        checkout.appendingPathComponent("src/meetings/lib/service/__fixtures__/meetings-protocol.json")
    }

    static func examples() throws -> [[String: Any]] {
        let root = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
        XCTAssertEqual((root["protocol"] as? NSNumber)?.intValue, MeetingsAPI.protocolVersion, "the fixture's protocol")
        return try XCTUnwrap(root["examples"] as? [[String: Any]])
    }

    /// The window's hello answer as the service gave it.
    static func helloResult() throws -> [String: Any] {
        let hello = try examples().first { $0["method"] as? String == "hello" && ($0["reply"] as? [String: Any])?["result"] != nil }
        return try XCTUnwrap((hello?["reply"] as? [String: Any])?["result"] as? [String: Any])
    }

    /// The first example of `method` whose request params equal `params`: its reply, without the id.
    static func reply(_ method: String, params: [String: Any]) -> [String: Any]? {
        guard let examples = try? examples() else { return nil }
        for example in examples where example["method"] as? String == method {
            guard let request = example["request"] as? [String: Any],
                  NSDictionary(dictionary: request["params"] as? [String: Any] ?? [:]).isEqual(to: params),
                  var reply = example["reply"] as? [String: Any] else { continue }
            reply["id"] = nil
            return reply
        }
        return nil
    }
}

/// A Meetings service in the test: a Unix socket server that answers `hello` (with `helloAnswer`), answers every other
/// call with the fixture's reply for the same method and params, answers `$/cancel` with 1013, leaves the methods in
/// `silent` unanswered, and keeps every line the window wrote. It accepts again after a hang-up.
final class FakeMeetingsService: @unchecked Sendable {
    let path = "/tmp/ms-\(UUID().uuidString.prefix(8)).sock"
    var helloAnswer: [String: Any]
    var silent: Set<String> = []
    /// A method's reply (without its id) in place of the fixture's.
    var answers: [String: [String: Any]] = [:]
    /// Some interaction tests need successive replies from the journal they actually changed.
    var fixtureReply: ((String, [String: Any]) throws -> Any)?
    var fixtureMethods: Set<String> = ["decision.apply", "meeting.show", "meeting.rows"]
    /// The `$/progress` params (without the id) a method sends for each call before its reply, also when it is silent.
    var progress: [String: [[String: Any]]] = [:]
    private var listener: Int32 = -1
    private var connection: Int32 = -1
    private let condition = NSCondition()
    private var lines: [[String: Any]] = []
    private(set) var accepted = 0
    private var stopped = false

    init() throws {
        helloAnswer = ["result": try MeetingsFixture.helloResult()]
    }

    func start() throws {
        unlink(path)
        listener = socket(AF_UNIX, SOCK_STREAM, 0)
        // On the listener, so every accepted socket has it from its first moment: a reply written after the window hung up
        // fails with EPIPE instead of ending the whole test process with SIGPIPE. On the accepted socket the call fails with
        // EINVAL when the window is gone already, and the next write then killed the run.
        var noSigpipe: Int32 = 1
        setsockopt(listener, SOL_SOCKET, SO_NOSIGPIPE, &noSigpipe, socklen_t(MemoryLayout<Int32>.size))
        var address = sockaddr_un()
        address.sun_family = sa_family_t(AF_UNIX)
        let bytes = Array(path.utf8)
        withUnsafeMutableBytes(of: &address.sun_path) { raw in
            raw.copyBytes(from: bytes)
            raw[bytes.count] = 0
        }
        let bound = withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(listener, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) }
        }
        guard bound == 0, listen(listener, 4) == 0 else { throw POSIXError(.EADDRINUSE) }
        Thread.detachNewThread { [self] in acceptLoop() }
    }

    func stop() {
        condition.lock()
        stopped = true
        let open = connection
        condition.unlock()
        if open >= 0 { shutdown(open, SHUT_RDWR) }
        shutdown(listener, SHUT_RDWR)
        close(listener)
        unlink(path)
    }

    /// Ends the current connection from the service's side, as a service that exits does.
    func hangUp() {
        condition.lock()
        let open = connection
        condition.unlock()
        if open >= 0 { shutdown(open, SHUT_RDWR) }
    }

    func send(_ object: [String: Any]) {
        condition.lock()
        let open = connection
        condition.unlock()
        guard open >= 0, let data = try? JSONSerialization.data(withJSONObject: object) else { return }
        let bytes = Array(data) + [10]
        _ = bytes.withUnsafeBytes { write(open, $0.baseAddress, $0.count) }
    }

    /// The first line that matches, waiting up to `timeout`.
    func line(timeout: TimeInterval = 3, where match: ([String: Any]) -> Bool) throws -> [String: Any] {
        let deadline = Date().addingTimeInterval(timeout)
        condition.lock()
        defer { condition.unlock() }
        while true {
            if let found = lines.first(where: match) { return found }
            guard condition.wait(until: deadline) else { throw NSError(domain: "fake meetings service: no matching line", code: 1) }
        }
    }

    var received: [[String: Any]] {
        condition.lock()
        defer { condition.unlock() }
        return lines
    }

    func count(_ method: String) -> Int { received.filter { $0["method"] as? String == method }.count }

    private func acceptLoop() {
        while true {
            let next = accept(listener, nil, nil)
            condition.lock()
            if stopped || next < 0 {
                condition.unlock()
                if next >= 0 { close(next) }
                return
            }
            connection = next
            accepted += 1
            condition.unlock()
            read(next)
        }
    }

    private func read(_ descriptor: Int32) {
        var buffer: [UInt8] = []
        var chunk = [UInt8](repeating: 0, count: 65_536)
        while true {
            let count = Darwin.read(descriptor, &chunk, chunk.count)
            guard count > 0 else {
                close(descriptor)
                return
            }
            buffer.append(contentsOf: chunk[0..<count])
            while let newline = buffer.firstIndex(of: 10) {
                let line = Array(buffer[..<newline])
                buffer.removeSubrange(...newline)
                guard let object = try? JSONSerialization.jsonObject(with: Data(line)) as? [String: Any] else { continue }
                condition.lock()
                lines.append(object)
                condition.broadcast()
                condition.unlock()
                answer(object)
            }
        }
    }

    private func answer(_ request: [String: Any]) {
        guard let method = request["method"] as? String else { return }
        let params = request["params"] as? [String: Any] ?? [:]
        if method == "$/cancel", let id = params["id"] {
            send(["jsonrpc": "2.0", "id": id, "error": ["code": 1013, "message": "cancelled"]])
            return
        }
        guard let id = request["id"] else { return }
        for step in progress[method] ?? [] {
            send(["jsonrpc": "2.0", "method": "$/progress", "params": step.merging(["id": id]) { $1 }])
        }
        guard !silent.contains(method) else { return }
        if method == "hello" {
            send(["jsonrpc": "2.0", "id": id].merging(helloAnswer) { $1 })
        } else if let fixtureReply, fixtureMethods.contains(method) {
            do {
                send(["jsonrpc": "2.0", "id": id, "result": try fixtureReply(method, params)])
            } catch {
                send(["jsonrpc": "2.0", "id": id, "error": ["code": MeetingsAPI.refusedCode, "data": ["code": "fixture-error"],
                                                             "message": String(describing: error)]])
            }
        } else if let reply = answers[method] {
            send(["jsonrpc": "2.0", "id": id].merging(reply) { $1 })
        } else if let reply = MeetingsFixture.reply(method, params: params) {
            send(reply.merging(["id": id]) { $1 })
        } else {
            send(["jsonrpc": "2.0", "id": id, "error": ["code": -32601, "message": "no fixture for \(method) \(params)"]])
        }
    }
}

/// The commands a read ran instead of the service.
@MainActor
private final class CommandLog {
    var runs: [[String]] = []
    var starts = 0
    /// What the start throws; nil: it works.
    var startFailure: Error?
}

/// The socket and the terminal both reach Bun's real journal. The test reads the files independently of either reply.
private struct WindowWriteStore {
    let home: URL
    var root: URL { GenesisToolsHome.url("meetings", in: home.path) }

    func seed(_ items: [[String: Any]]) throws -> String {
        let id = "window-writes-\(UUID().uuidString.lowercased())"
        let date = "2026-02-03T10:00:00.000Z"
        let record: [String: Any] = [
            "id": id, "version": 1, "title": id, "createdBy": "new", "createdAt": date, "start": date,
            "labels": [], "sources": [:], "speakers": ["labels": [:]], "context": [], "history": [],
            "participants": ["Ari Example", "Robin Example"].map { ["name": $0, "from": ["user"]] as [String: Any] },
            "items": items.map { $0.merging(["status": "suggested", "rules": [], "suggestedAt": date]) { old, _ in old } },
        ]
        let directory = root.appendingPathComponent(id)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        try JSONSerialization.data(withJSONObject: record).write(to: directory.appendingPathComponent("meeting.json"))
        return id
    }

    func record(_ id: String) throws -> MeetingRecordView {
        try JSONDecoder().decode(MeetingRecordView.self, from: Data(contentsOf: root.appendingPathComponent("\(id)/meeting.json")))
    }

    func journal(_ id: String) throws -> [JournalEntry] {
        let url = root.appendingPathComponent("\(id)/decisions.ndjson")
        return try Data(contentsOf: url).split(separator: 10).map { try JSONDecoder().decode(JournalEntry.self, from: Data($0)) }
    }

    func call(_ method: String, _ params: [String: Any], hello: [String: Any]? = nil) throws -> Any {
        let script = MeetingsFixture.url.deletingLastPathComponent().appendingPathComponent("window-write.ts")
        var envelope: [String: Any] = ["method": method, "params": params]
        envelope["hello"] = hello
        let request = try JSONSerialization.data(withJSONObject: envelope)
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/env")
        process.arguments = ["bun", script.path, home.path, String(decoding: request, as: UTF8.self)]
        process.currentDirectoryURL = MeetingsFixture.checkout
        process.environment = ProcessInfo.processInfo.environment.merging([GenesisToolsHome.variable: home.path]) { _, new in new }
        let result = try process.runCapturing(timeout: 20)
        guard result.status == 0 else {
            throw NSError(domain: "Window write fixture \(method)", code: Int(result.status),
                          userInfo: [NSLocalizedDescriptionKey: String(decoding: result.stderr, as: UTF8.self)])
        }
        return try JSONSerialization.jsonObject(with: result.stdout, options: .fragmentsAllowed)
    }
}

/// Sends events to this test's window. Text positions come from the same pixels that go into the picture.
@MainActor
private enum WindowWriteControls {
    static func host<V: View>(_ view: V, width: CGFloat = 600, height: CGFloat = 350) -> NSWindow {
        _ = NSApplication.shared
        let size = NSSize(width: width, height: height)
        let panel = NSPanel(contentRect: NSRect(origin: .zero, size: size), styleMask: [.borderless, .nonactivatingPanel],
                            backing: .buffered, defer: false)
        panel.isReleasedWhenClosed = false
        panel.contentView = NSHostingView(rootView: view.frame(width: width, height: height)
            .background(Color.white).environment(\.colorScheme, .light))
        panel.orderInForSnapshot()
        return panel
    }

    static func controls<T: NSView>(_ type: T.Type, in view: NSView) -> [T] {
        (view as? T).map { [$0] } ?? view.subviews.flatMap { controls(type, in: $0) }
    }

    static func until<T>(_ description: String, _ value: () throws -> T?) async throws -> T {
        let deadline = ContinuousClock.now + .seconds(30)
        repeat {
            if let result = try value() { return result }
            try await Task.sleep(for: .milliseconds(100))
        } while ContinuousClock.now < deadline
        throw NSError(domain: "Timed out waiting for \(description)", code: 1)
    }

    /// The centre of the first OCR line with `words`; `whole` takes only a line that is exactly `words` (a button title
    /// beside a sentence that contains it).
    static func picture(_ window: NSWindow, containing words: String, named name: String? = nil, whole: Bool = false) throws -> NSPoint? {
        let view = try XCTUnwrap(window.contentView)
        view.layoutSubtreeIfNeeded()
        let bitmap = try XCTUnwrap(view.bitmapImageRepForCachingDisplay(in: view.bounds))
        view.cacheDisplay(in: view.bounds, to: bitmap)
        let ocr = VNRecognizeTextRequest()
        ocr.recognitionLevel = .accurate
        ocr.usesLanguageCorrection = false
        try recognizeText(in: XCTUnwrap(bitmap.cgImage), with: ocr)
        for line in ocr.results ?? [] {
            guard let text = line.topCandidates(1).first,
                  !whole || text.string.trimmingCharacters(in: .whitespaces) == words,
                  let range = text.string.range(of: words, options: .caseInsensitive),
                  let box = try text.boundingBox(for: range)?.boundingBox else { continue }
            if let name, let folder = ProcessInfo.processInfo.environment["MEETINGS_P10_SHOTS"] {
                let png = try XCTUnwrap(bitmap.representation(using: .png, properties: [:]))
                try png.write(to: URL(fileURLWithPath: folder).appendingPathComponent("\(name).png"))
            }
            let y = view.isFlipped ? 1 - box.midY : box.midY
            return view.convert(NSPoint(x: box.midX * view.bounds.width, y: y * view.bounds.height), to: nil)
        }
        return nil
    }

    static func click(_ point: NSPoint, in window: NSWindow) throws {
        for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
            window.sendEvent(try XCTUnwrap(NSEvent.mouseEvent(with: type, location: point, modifierFlags: [],
                timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber, context: nil,
                eventNumber: 0, clickCount: 1, pressure: type == .leftMouseDown ? 1 : 0)))
        }
    }
}

/// The two halves agree: every example the TypeScript service wrote decodes with this side's types (and its params
/// encode back to the same JSON), and the window's client talks to a service that replays those examples: one hello,
/// typed reads, refusals as the command's failures, the command when no service answers, and the events.
@MainActor
final class MeetingsServiceTests: XCTestCase {
    private static let design = "2026-11-03-1000-design-review"
    private static let retro = "2026-11-03-1400-retro"

    func testASilentSubscribeOnANewConnectionIsTriedAgainOnAnother() async throws {
        try writeServiceEntry()
        let log = commands!
        let service = MeetingsService(folder: folder, timing: .init(helloTimeout: 0.3, startThrottle: 30, refusedBackoff: 60,
                                                                    idleClose: 60, reconnectDelay: 0.05),
                                      pid: 4242, startService: { log.starts += 1 })
        var resumed = 0
        let listening = service.listen { if case .resumed = $0 { resumed += 1 } }
        defer { listening.cancel() }
        _ = try await service.subscribe(meeting: Self.design, events: ["meeting.changed"])

        fake.silent = ["subscribe"]
        fake.hangUp()
        for _ in 0..<200 where fake.count("subscribe") < 3 { try await Task.sleep(nanoseconds: 20_000_000) }
        XCTAssertGreaterThanOrEqual(fake.count("hello"), 3, "a silent subscribe dropped its connection and a new one opened")
        XCTAssertEqual(resumed, 0, "no subscribe was answered yet")

        fake.silent = []
        for _ in 0..<300 where resumed == 0 { try await Task.sleep(nanoseconds: 20_000_000) }
        XCTAssertEqual(resumed, 1, "the next connection carried the subscription and told the subscriber")
        let hellos = fake.count("hello")
        try await Task.sleep(nanoseconds: 300_000_000)
        XCTAssertEqual(fake.count("hello"), hellos, "an answered subscribe keeps its connection")
        service.unsubscribe()
    }

    func testPreviewServiceRequiresOptInAndADistinctDataHome() {
        let userHome = "/tmp/preview-service-user"
        func allowed(_ flag: String? = nil, _ home: String? = nil) -> Bool {
            var environment: [String: String] = [:]
            environment["GENESIS_MEETINGS_SERVICE"] = flag
            environment["GENESIS_TOOLS_HOME"] = home
            return MeetingsService.allowsPreviewService(environment: environment, userHome: userHome)
        }
        XCTAssertFalse(allowed())
        XCTAssertFalse(allowed(nil, "/tmp/preview-service-fixture"))
        XCTAssertFalse(allowed("1"))
        XCTAssertFalse(allowed("1", userHome))
        XCTAssertFalse(allowed("1", "\(userHome)/sub/.."))
        XCTAssertFalse(allowed("1", "relative-fixture"))
        XCTAssertFalse(allowed("0", "/tmp/preview-service-fixture"))
        XCTAssertTrue(allowed("1", "/tmp/preview-service-fixture"))
    }

    // MARK: The fixture

    /// The params decode as the Swift type and encode back to the same object.
    private func roundTrip<P: Codable>(_ type: P.Type, _ params: [String: Any], _ label: String) throws {
        let typed = try MeetingsService.decode(P.self, params)
        let encoded = try MeetingsService.paramsObject(typed)
        XCTAssertTrue(NSDictionary(dictionary: encoded).isEqual(to: params), "\(label): \(encoded) is not \(params)")
    }

    /// A `meeting.people.edit` reply: the record, with the person added or without the person removed.
    private static func checkPeopleEdit(_ result: Any, params: [String: Any], _ label: String) throws {
        let record = try MeetingsService.decode(MeetingsAPI.MeetingPeopleEdit.Result.self, result)
        let names = (record.participants ?? []).map(\.name)
        let name = try XCTUnwrap(params["name"] as? String, label)
        XCTAssertEqual(names.contains(name), params["action"] as? String == "add", "\(label): \(names)")
    }

    /// A `meeting.voice` reply: every line with its channels' features, and a voice cluster when voices were asked.
    private static func checkVoice(_ result: Any, params: [String: Any], _ label: String) throws {
        let lines = try MeetingsService.decode(MeetingsAPI.Voice.Result.self, result)
        XCTAssertFalse(lines.isEmpty, label)
        XCTAssertTrue(lines.allSatisfy { $0.channels.count == 2 }, "\(label): every line carries both channels")
        let pitched = Set(lines.flatMap { $0.channels.map { $0.pitchHz != nil } })
        XCTAssertEqual(pitched, [true, false], "\(label): a voiced channel has a pitch, a quiet one none")
        if params["voices"] != nil { XCTAssertTrue(lines.contains { $0.cluster != nil }, "\(label): the voices are clustered") }
    }

    /// The protocol fixture's successes of these two methods come from the scratch store, whose clusters name no
    /// speaker; replies shaped as `src/meetings/lib/service/api.ts` and `src/utils/meetings/voice-features.ts`
    /// declare them also check a cluster anchored to a speaker and one that is not.
    func testSuccessfulPeopleEditAndVoiceRepliesDecode() throws {
        let record: [String: Any] = [
            "id": Self.design, "title": "Design review", "labels": [], "start": "2026-11-03T10:00:00Z", "items": [],
            "context": [], "speakers": ["labels": [:]], "sources": [:],
            "participants": [["name": "Dana Example", "from": ["window"]], ["name": "Alex Example", "self": true]],
        ]
        try Self.checkPeopleEdit(record, params: ["meeting": Self.design, "action": "add", "name": "Dana Example"], "people.edit add")
        try Self.checkPeopleEdit(record, params: ["meeting": Self.design, "action": "remove", "name": "Robin Example"], "people.edit remove")
        let channel: [String: Any] = ["rms": 0.12, "lowBandShare": 0.4, "tilt": -3.5, "pitchHz": 182.0, "voicedShare": 0.7]
        let silent: [String: Any] = ["rms": 0.0, "lowBandShare": 0.0, "tilt": 0.0, "pitchHz": NSNull(), "voicedShare": 0.0]
        let lines: [[String: Any]] = [
            ["index": 0, "channels": [channel, silent], "cluster": ["id": 1, "confidence": 0.83, "speaker": "Speaker 1"]],
            ["index": 1, "channels": [silent, channel], "cluster": ["id": 2, "confidence": 0.41]],
        ]
        try Self.checkVoice(lines, params: ["meeting": Self.design, "voices": 2], "voice")
        let decoded = try MeetingsService.decode(MeetingsAPI.Voice.Result.self, lines)
        XCTAssertEqual(decoded.first?.channels.map(\.pitchHz), [182, nil], "a silent channel has no pitch")
        XCTAssertEqual(decoded.map(\.cluster?.speaker), ["Speaker 1", nil], "a cluster names its speaker only when anchored")
    }

    func testEveryFixtureExampleDecodesWithTheSwiftTypes() throws {
        var decoded: [String: Int] = [:]
        var succeeded: [String: Int] = [:]
        var refusals: [String] = []
        for example in try MeetingsFixture.examples() {
            let method = try XCTUnwrap(example["method"] as? String)
            let params = (example["request"] as? [String: Any])?["params"] as? [String: Any] ?? [:]
            let reply = example["reply"] as? [String: Any]
            let result = reply?["result"]
            let label = "\(method) (\(example["note"] as? String ?? "plain"))"
            switch method {
            case MeetingsAPI.Hello.name:
                try roundTrip(MeetingsAPI.Hello.Params.self, params, label)
                if let result {
                    let hello = try MeetingsService.decode(MeetingsAPI.Hello.Result.self, result)
                    XCTAssertEqual(hello.protocol, MeetingsAPI.protocolVersion)
                }
            case MeetingsAPI.List.name where params["full"] as? Bool == true:
                try roundTrip(MeetingsAPI.ListRecords.Params.self, params, label)
                if let result {
                    XCTAssertFalse(try MeetingsService.decode(MeetingsAPI.ListRecords.Result.self, result).isEmpty, label)
                }
            case MeetingsAPI.List.name:
                try roundTrip(MeetingsAPI.List.Params.self, params, label)
                if let result { XCTAssertFalse(try MeetingsService.decode(MeetingsAPI.List.Result.self, result).isEmpty, label) }
            case MeetingsAPI.Show.name:
                try roundTrip(MeetingsAPI.Show.Params.self, params, label)
                if let result {
                    let record = try MeetingsService.decode(MeetingsAPI.Show.Result.self, result)
                    XCTAssertEqual(record.id, params["ref"] as? String)
                    XCTAssertFalse(record.items.isEmpty, "the record's items decode")
                }
            case MeetingsAPI.ListenPrepare.name:
                try roundTrip(MeetingsAPI.ListenPrepare.Params.self, params, label)
                if let result { _ = try MeetingsService.decode(MeetingsAPI.ListenPrepare.Result.self, result) }
            case MeetingsAPI.VoiceEnrol.name:
                try roundTrip(MeetingsAPI.VoiceEnrol.Params.self, params, label)
                if let result { _ = try MeetingsService.decode(MeetingsAPI.VoiceEnrol.Result.self, result) }
            case MeetingsAPI.MeetingPeopleEdit.name:
                try roundTrip(MeetingsAPI.MeetingPeopleEdit.Params.self, params, label)
                if let result { try Self.checkPeopleEdit(result, params: params, label) }
            case MeetingsAPI.SeatsSuggest.name:
                try roundTrip(MeetingsAPI.SeatsSuggest.Params.self, params, label)
                if let result {
                    let seats = try MeetingsService.decode(MeetingsAPI.SeatsSuggest.Result.self, result)
                    XCTAssertEqual(seats.meeting, params["meeting"] as? String, label)
                }
            case MeetingsAPI.Voice.name:
                try roundTrip(MeetingsAPI.Voice.Params.self, params, label)
                if let result { try Self.checkVoice(result, params: params, label) }
            case MeetingsAPI.Transcript.name:
                try roundTrip(MeetingsAPI.Transcript.Params.self, params, label)
                if let result { XCTAssertFalse(try MeetingsService.decode(MeetingsAPI.Transcript.Result.self, result).entries.isEmpty) }
            case MeetingsAPI.AcousticInspect.name:
                try roundTrip(MeetingsAPI.AcousticInspect.Params.self, params, label)
                if let result { XCTAssertFalse(try MeetingsService.decode(MeetingsAPI.AcousticInspect.Result.self, result).reason.isEmpty, label) }
            case MeetingsAPI.AcousticClip.name:
                try roundTrip(MeetingsAPI.AcousticClip.Params.self, params, label)
                if let result { _ = try MeetingsService.decode(MeetingsAPI.AcousticClip.Result.self, result) }
            case MeetingsAPI.AcousticCollect.name:
                try roundTrip(MeetingsAPI.AcousticCollect.Params.self, params, label)
                if let result { _ = try MeetingsService.decode(MeetingsAPI.AcousticCollect.Result.self, result) }
            case MeetingsAPI.VoiceScore.name:
                try roundTrip(MeetingsAPI.VoiceScore.Params.self, params, label)
                if let result {
                    let score = try MeetingsService.decode(MeetingsAPI.VoiceScore.Result.self, result)
                    XCTAssertTrue(["matched", "unknown"].contains(score.quality), label)
                    XCTAssertFalse(score.model.isEmpty, label)
                }
            case MeetingsAPI.VoiceEnroll.name:
                try roundTrip(MeetingsAPI.VoiceEnroll.Params.self, params, label)
                if let result { _ = try MeetingsService.decode(MeetingsAPI.VoiceEnroll.Result.self, result) }
            case MeetingsAPI.VoicePrepare.name:
                try roundTrip(MeetingsAPI.VoicePrepare.Params.self, params, label)
                if let result { _ = try MeetingsService.decode(MeetingsAPI.VoicePrepare.Result.self, result) }
            case MeetingsAPI.VoiceCollect.name:
                try roundTrip(MeetingsAPI.VoiceCollect.Params.self, params, label)
                if let result { _ = try MeetingsService.decode(MeetingsAPI.VoiceCollect.Result.self, result) }
            case MeetingsAPI.WordTimings.name:
                try roundTrip(MeetingsAPI.WordTimings.Params.self, params, label)
                if let result {
                    let generated = try MeetingsService.decode(MeetingsAPI.WordTimings.Result.self, result)
                    XCTAssertEqual(generated.meeting, Self.design)
                    XCTAssertEqual(generated.coverage.matchedWords, 1)
                }
            case MeetingsAPI.WordTimingsChanged.name:
                let notification = try XCTUnwrap((example["notification"] as? [String: Any])?["params"])
                let event = try XCTUnwrap(MeetingsAPI.eventDecoders[method])(notification)
                XCTAssertEqual(event.meeting, Self.design)
                XCTAssertFalse(MeetingsWindowModel.changesOverview(event))
            case MeetingsAPI.Revisions.name:
                try roundTrip(MeetingsAPI.Revisions.Params.self, params, label)
                if let result { XCTAssertNotNil(try MeetingsService.decode(MeetingsAPI.Revisions.Result.self, result).show) }
            case MeetingsAPI.Subscribe.name:
                try roundTrip(MeetingsAPI.Subscribe.Params.self, params, label)
                // The transport answers the events it subscribed the connection to: the request's own list.
                if let result { XCTAssertEqual(try MeetingsService.decode(MeetingsAPI.Subscribe.Result.self, result).events, params["events"] as? [String] ?? []) }
            case MeetingsAPI.MeetingChanged.name:
                let notification = try XCTUnwrap((example["notification"] as? [String: Any])?["params"])
                let changed = try MeetingsService.decode(MeetingsAPI.MeetingChanged.self, notification)
                XCTAssertEqual(changed.meeting, Self.design)
                XCTAssertEqual(changed.parts, ["show", "transcript"])
            case MeetingsAPI.PeopleChanged.name:
                let notification = try XCTUnwrap((example["notification"] as? [String: Any])?["params"])
                let event = try XCTUnwrap(MeetingsAPI.eventDecoders[method])(notification)
                XCTAssertNil(event.meeting, "a people-book change is not scoped to one meeting")
                XCTAssertFalse(MeetingsWindowModel.changesOverview(event))
            case MeetingsAPI.DecisionApplied.name, MeetingsAPI.DecisionReverted.name, MeetingsAPI.CommentSent.name:
                // Every event decodes through the table the connection uses.
                let notification = try XCTUnwrap((example["notification"] as? [String: Any])?["params"])
                let event = try XCTUnwrap(MeetingsAPI.eventDecoders[method], "\(method) is in the event table")(notification)
                XCTAssertEqual(event.meeting, Self.design, label)
                if method != MeetingsAPI.CommentSent.name { XCTAssertNotNil(event.entry, label) }
            case MeetingsAPI.QuestionsQueue.name:
                try roundTrip(MeetingsAPI.QuestionsQueue.Params.self, params, label)
                if let result {
                    let answer = try MeetingsService.decode(MeetingsAPI.QuestionsQueue.Result.self, result)
                    let first = try XCTUnwrap(answer.questions.first, label)
                    XCTAssertEqual(first.key, "\(first.meeting)/\(first.question)", label)
                    XCTAssertEqual(first.meetings.first?.meeting, first.meeting, "\(label): the meeting that asks stands first")
                    XCTAssertEqual(first.meetings.map(\.items).reduce(0, +), first.settles, label)
                    XCTAssertNotNil(MeetingsFormat.date(first.start), "\(label): the row says the day")
                }
            case MeetingsAPI.DecisionPlan.name:
                try roundTrip(MeetingsAPI.DecisionPlan.Params.self, params, label)
                if let result { XCTAssertNotNil(try MeetingsService.decode(MeetingsAPI.DecisionPlan.Result.self, result).entry, label) }
            case MeetingsAPI.DecisionApply.name:
                try roundTrip(MeetingsAPI.DecisionApply.Params.self, params, label)
                if let result {
                    let decided = try MeetingsService.decode(MeetingsAPI.DecisionApply.Result.self, result)
                    let entry = try XCTUnwrap(decided.entry, label)
                    XCTAssertEqual(entry.actor.kind, "agent", label)
                    XCTAssertFalse(entry.changes.isEmpty, "\(label): the item before and after decode")
                    let patch = try XCTUnwrap(decided.rows, "\(label): changed rows decode from the additive response")
                    XCTAssertEqual(patch.meeting, entry.meeting)
                    XCTAssertEqual(Set(patch.changes.map(\.id)), Set(entry.changes.map(\.id)))
                }
                if let data = (reply?["error"] as? [String: Any])?["data"] {
                    let refused = try MeetingsService.decode(AlreadyDecided.self, data)
                    XCTAssertEqual(refused.code, "already-decided", label)
                    XCTAssertNotNil(refused.entry, "\(label): the refusal names the entry that decided it")
                }
            case MeetingsAPI.DecisionRevert.name:
                try roundTrip(MeetingsAPI.DecisionRevert.Params.self, params, label)
                if let result { XCTAssertEqual(try MeetingsService.decode(MeetingsAPI.DecisionRevert.Result.self, result).entry?.action.kind, "revert") }
            case MeetingsAPI.JournalRead.name:
                try roundTrip(MeetingsAPI.JournalRead.Params.self, params, label)
                if let result { XCTAssertFalse(try MeetingsService.decode(MeetingsAPI.JournalRead.Result.self, result).entries.isEmpty, label) }
            case MeetingsAPI.MomentPlan.name:
                try roundTrip(MeetingsAPI.MomentPlan.Params.self, params, label)
                if let result {
                    let plan = try MeetingsService.decode(MeetingsAPI.MomentPlan.Result.self, result)
                    XCTAssertTrue(plan.moment != nil || plan.cannot != nil, label)
                    // Two pads (config version 5): the Moment names the after pad, and the playing row's bar, which
                    // draws to `endSec`, ends that long after the heard stretch.
                    if let after = params["padAfterSec"] as? Double, let moment = plan.moment {
                        XCTAssertEqual(moment.padAfterSec, after, label)
                        XCTAssertEqual(ZoomSpan(moment: moment).endSec, moment.toSec + after, accuracy: 0.001, label)
                    }
                }
            case MeetingsAPI.MomentClipCut.name:
                try roundTrip(MeetingsAPI.MomentClipCut.Params.self, params, label)
                if let result { XCTAssertTrue(try MeetingsService.decode(MeetingsAPI.MomentClipCut.Result.self, result).path.hasSuffix(".wav"), label) }
            case MeetingsAPI.MomentSave.name:
                try roundTrip(MeetingsAPI.MomentSave.Params.self, params, label)
                if let result {
                    let saved = try MeetingsService.decode(MeetingsAPI.MomentSave.Result.self, result)
                    XCTAssertEqual(saved.entry.ref, saved.clip.path)
                    XCTAssertTrue(saved.clip.path.contains("/clips/"))
                    XCTAssertNil(saved.clip.moment.tone)
                }
            case MeetingsAPI.TonePreview.name:
                try roundTrip(MeetingsAPI.TonePreview.Params.self, params, label)
                if let result {
                    // A sine answers its own pitch, a named sine the preset's, a sound file hz 0 and its length.
                    let sound = try MeetingsService.decode(MeetingsAPI.TonePreview.Result.self, result).sound
                    switch try MeetingsService.decode(MeetingsAPI.TonePreview.Params.self, params).sound {
                    case .sine(let hz, _, _)?: XCTAssertEqual(sound.hz, hz, label)
                    case .file?: XCTAssertEqual(sound.hz, 0, label)
                    case .preset?, nil: XCTAssertGreaterThan(sound.sec, 0, label)
                    }
                }
            case MeetingsAPI.MeetingAudio.name:
                try roundTrip(MeetingsAPI.MeetingAudio.Params.self, params, label)
                if let result { XCTAssertEqual(try MeetingsService.decode(MeetingsAPI.MeetingAudio.Result.self, result).tracks, 1) }
            case MeetingsAPI.MeetingSpeakers.name:
                try roundTrip(MeetingsAPI.MeetingSpeakers.Params.self, params, label)
                if let result { XCTAssertFalse(try MeetingsService.decode(MeetingsAPI.MeetingSpeakers.Result.self, result).speakers.isEmpty, label) }
            case MeetingsAPI.MeetingTimeline.name:
                try roundTrip(MeetingsAPI.MeetingTimeline.Params.self, params, label)
                if let result { _ = try MeetingsService.decode(ScreenTimeline.self, result) }
            case MeetingsAPI.MeetingScreen.name:
                try roundTrip(MeetingsAPI.MeetingScreen.Params.self, params, label)
                if let result { _ = try MeetingsService.decode(MeetingsAPI.MeetingScreen.Result.self, result) }
            case MeetingsAPI.MeetingWaveform.name:
                try roundTrip(MeetingsAPI.MeetingWaveform.Params.self, params, label)
                if let result { XCTAssertFalse(try MeetingsService.decode(MeetingsAPI.MeetingWaveform.Result.self, result).peaks.isEmpty, label) }
            case MeetingsAPI.Overview.name:
                try roundTrip(MeetingsAPI.Overview.Params.self, params, label)
                if let result { XCTAssertFalse(try MeetingsService.decode(MeetingsAPI.Overview.Result.self, result).meetings.isEmpty, label) }
            case MeetingsAPI.ConfigRead.name:
                try roundTrip(MeetingsAPI.ConfigRead.Params.self, params, label)
                if let result { XCTAssertEqual(try MeetingsService.decode(MeetingsAPI.ConfigRead.Result.self, result).value, .number(30)) }
            case MeetingsAPI.ConfigSet.name:
                try roundTrip(MeetingsAPI.ConfigSet.Params.self, params, label)
                if let result { XCTAssertEqual(try MeetingsService.decode(MeetingsAPI.ConfigSet.Result.self, result).path.last, "longestClipSec") }
            case MeetingsAPI.ConfigUnset.name:
                try roundTrip(MeetingsAPI.ConfigUnset.Params.self, params, label)
                if let result { XCTAssertEqual(try MeetingsService.decode(MeetingsAPI.ConfigUnset.Result.self, result).value, .number(30)) }
            case MeetingsAPI.MeetingRows.name:
                try roundTrip(MeetingsAPI.MeetingRows.Params.self, params, label)
                if let result {
                    let rows = try MeetingsService.decode(MeetingsAPI.MeetingRows.Result.self, result)
                    let row = try XCTUnwrap(rows.rows.first, label)
                    XCTAssertEqual(row.choices.first?.confidence, 0.82, "\(label): the suggested choice's confidence")
                    XCTAssertNil(row.choices.dropFirst().first?.confidence, "\(label): a speaker candidate shows none")
                    XCTAssertEqual(row.decision?.by, "an agent (Claude Code, session 11111111)", label)
                    XCTAssertEqual(try row.choices.required(1).action.decision(on: row), .confirm(["i1"], speaker: "Dana Example"))
                }
            case MeetingsAPI.CommentStage.name:
                try roundTrip(MeetingsAPI.CommentStage.Params.self, params, label)
                if let result { XCTAssertEqual(try MeetingsService.decode(MeetingsAPI.CommentStage.Result.self, result).state, "staged") }
            case MeetingsAPI.CommentList.name:
                try roundTrip(MeetingsAPI.CommentList.Params.self, params, label)
                if let result { XCTAssertFalse(try MeetingsService.decode(MeetingsAPI.CommentList.Result.self, result).listeners.isEmpty, label) }
            case MeetingsAPI.CommentUnstage.name:
                try roundTrip(MeetingsAPI.CommentUnstage.Params.self, params, label)
                if let result { _ = try MeetingsService.decode(MeetingsAPI.CommentUnstage.Result.self, result) }
            case MeetingsAPI.CommentRead.name:
                try roundTrip(MeetingsAPI.CommentRead.Params.self, params, label)
                if let result { XCTAssertNotNil(try MeetingsService.decode(MeetingComment.self, result).readAt) }
            case MeetingsAPI.CommentWithdraw.name:
                try roundTrip(MeetingsAPI.CommentWithdraw.Params.self, params, label)
                if let result { XCTAssertNotNil(try MeetingsService.decode(MeetingComment.self, result).withdrawnAt) }
            case MeetingsAPI.CommentChanged.name:
                let notification = try XCTUnwrap((example["notification"] as? [String: Any])?["params"])
                let changed = try MeetingsService.decode(MeetingsAPI.CommentChanged.self, notification)
                XCTAssertEqual(changed.meeting, Self.design)
            case MeetingsAPI.CommentSend.name:
                try roundTrip(MeetingsAPI.CommentSend.Params.self, params, label)
                if let result { XCTAssertEqual(try MeetingsService.decode(MeetingsAPI.CommentSend.Result.self, result).entry?.action.kind, "comment") }
            case MeetingsAPI.MeetingSourcesNear.name:
                try roundTrip(MeetingsAPI.MeetingSourcesNear.Params.self, params, label)
                if let result {
                    let near = try MeetingsService.decode(MeetingsAPI.MeetingSourcesNear.Result.self, result)
                    XCTAssertEqual(near.meetings.first?.ref, "wisprflow:wf-2041", label)
                    XCTAssertNotNil(near.meetings.first?.linkedTo, "\(label): the record that holds it")
                }
            case MeetingsAPI.MeetingLink.name:
                try roundTrip(MeetingsAPI.MeetingLink.Params.self, params, label)
                if let result { _ = try MeetingsService.decode(MeetingsAPI.MeetingLink.Result.self, result) }
            case MeetingsAPI.RuleNames.name:
                try roundTrip(MeetingsAPI.RuleNames.Params.self, params, label)
                if let result {
                    let names = try MeetingsService.decode(MeetingsAPI.RuleNames.Result.self, result).names
                    XCTAssertEqual(names["E3"], "The call shows who is speaking.", label)
                }
            case MeetingsAPI.JobsList.name:
                try roundTrip(MeetingsAPI.JobsList.Params.self, params, label)
                if let result { _ = try MeetingsService.decode(MeetingsAPI.JobsList.Result.self, result) }
            case MeetingsAPI.JobsLog.name:
                if let result { _ = try MeetingsService.decode(MeetingsAPI.JobsLog.Result.self, result) }
            case MeetingsAPI.JobsStart.name:
                try roundTrip(MeetingsAPI.JobsStart.Params.self, params, label)
                if let result { _ = try MeetingsService.decode(MeetingsAPI.JobsStart.Result.self, result) }
            case MeetingsAPI.JobsCancel.name:
                try roundTrip(MeetingsAPI.JobsCancel.Params.self, params, label)
                if let result { _ = try MeetingsService.decode(MeetingsAPI.JobsCancel.Result.self, result) }
            case MeetingsAPI.JobsSettings.name, MeetingsAPI.ModelsSettings.name:
                try roundTrip(EngineSettingsScope.self, params, label)
                if let result { XCTAssertFalse(try MeetingsService.decode(EngineSettingsReport.self, result).settings.isEmpty, label) }
            case MeetingsAPI.JobsSet.name, MeetingsAPI.ModelsSet.name:
                try roundTrip(EngineSettingChange.self, params, label)
                if let result { XCTAssertFalse(try MeetingsService.decode(EngineSettingsReport.self, result).settings.isEmpty, label) }
            case MeetingsAPI.ModelsCalls.name:
                try roundTrip(MeetingsAPI.ModelsCalls.Params.self, params, label)
                if let result { _ = try MeetingsService.decode(MeetingsAPI.ModelsCalls.Result.self, result) }
            case MeetingsAPI.ModelsCall.name:
                try roundTrip(MeetingsAPI.ModelsCall.Params.self, params, label)
                if let result { _ = try MeetingsService.decode(MeetingsAPI.ModelsCall.Result.self, result) }
            case MeetingsAPI.Summary.name:
                try roundTrip(MeetingsAPI.Summary.Params.self, params, label)
                if let result {
                    let read = try MeetingsService.decode(MeetingsAPI.Summary.Result.self, result)
                    XCTAssertEqual(read.summary == nil, read.state == .none, label)
                    if let summary = read.summary { XCTAssertEqual(summary.asks.first?.owner?.who, .guess("Dana Example", percent: nil), label) }
                }
            case MeetingsAPI.SummaryPreviewed.name:
                try roundTrip(MeetingsAPI.SummaryPreviewed.Params.self, params, label)
                if let result {
                    XCTAssertEqual(try MeetingsService.decode(MeetingsAPI.SummaryPreviewed.Result.self, result).refusal?.code, "no-account", label)
                }
            case MeetingsAPI.SummaryMake.name:
                try roundTrip(MeetingsAPI.SummaryMake.Params.self, params, label)
                if let result { _ = try MeetingsService.decode(MeetingsAPI.SummaryMake.Result.self, result) }
            case MeetingsAPI.jobChanged:
                let notification = try XCTUnwrap((example["notification"] as? [String: Any])?["params"])
                XCTAssertFalse(try MeetingsService.decode(EngineJob.self, notification).sentence.isEmpty, label)
            default:
                // A method the window does not mirror (b-people's people.*): nothing to decode.
                continue
            }
            if let error = reply?["error"] as? [String: Any], (error["code"] as? NSNumber)?.intValue == MeetingsAPI.refusedCode {
                let data = try XCTUnwrap(error["data"], "\(label): a refusal names its code")
                refusals.append(try MeetingsService.decode(MeetingsAPI.ErrorData.self, data).code)
            }
            decoded[method, default: 0] += 1
            if result != nil { succeeded[method, default: 0] += 1 }
        }
        // A success of each, so a drift of what the native people and voice controls read fails here: people.edit
        // adds and removes, meeting.voice answers with and without clusters.
        let successes = [MeetingsAPI.MeetingPeopleEdit.name: 2, MeetingsAPI.Voice.name: 2,
                         MeetingsAPI.AcousticInspect.name: 1, MeetingsAPI.VoiceScore.name: 1, MeetingsAPI.SeatsSuggest.name: 1]
        for (method, count) in successes {
            XCTAssertGreaterThanOrEqual(succeeded[method] ?? 0, count, "the fixture has \(count) successful \(method)")
        }
        for method in [MeetingsAPI.Hello.name, MeetingsAPI.List.name, MeetingsAPI.Show.name, MeetingsAPI.Transcript.name,
                       MeetingsAPI.Revisions.name, MeetingsAPI.Subscribe.name, MeetingsAPI.MeetingChanged.name]
            + Self.wavebMethods + [MeetingsAPI.DecisionApplied.name, MeetingsAPI.DecisionReverted.name, MeetingsAPI.CommentSent.name] {
            XCTAssertGreaterThan(decoded[method] ?? 0, 0, "the fixture has an example of \(method)")
        }
        for code in ["meeting-not-found", "no-transcript-source", "no-hello", "protocol-mismatch", "code-mismatch"] {
            XCTAssertTrue(refusals.contains(code), "the fixture has the refusal \(code): \(refusals)")
        }
    }

    /// G31: a speaker row's candidates carry their typed scores (`ChoiceButton` draws `confidence` for every role), and
    /// a choice without a score decodes as none.
    func testASpeakerRowDecodesTheConfidenceOfEachCandidate() throws {
        let example = try XCTUnwrap(try MeetingsFixture.examples().first {
            $0["method"] as? String == MeetingsAPI.MeetingRows.name && ($0["reply"] as? [String: Any])?["result"] != nil
        })
        var result = try XCTUnwrap((example["reply"] as? [String: Any])?["result"] as? [String: Any])
        var rows = try XCTUnwrap(result["rows"] as? [[String: Any]])
        var row = try XCTUnwrap(rows.first { $0["kind"] as? String == "speaker-range" }, "the fixture has a speaker row")
        row["choices"] = [
            ["value": "Speaker A", "label": "Speaker A", "role": "suggested", "action": ["kind": "confirm"], "confidence": 0.62],
            ["value": "Speaker B", "label": "Speaker B", "role": "candidate", "action": ["kind": "confirm", "speaker": "Speaker B"],
             "confidence": 0.25],
            ["value": "Speaker C", "label": "Speaker C", "role": "candidate", "action": ["kind": "confirm", "speaker": "Speaker C"]],
            ["value": "none of these", "label": "None of these", "role": "none", "action": ["kind": "reject"]],
        ]
        rows = [row]
        result["rows"] = rows
        let decoded = try MeetingsService.decode(MeetingsAPI.MeetingRows.Result.self, result)
        let choices = try XCTUnwrap(decoded.rows.first?.choices)
        XCTAssertEqual(choices.map(\.role), ["suggested", "candidate", "candidate", "none"])
        XCTAssertEqual(choices.map(\.confidence), [0.62, 0.25, nil, nil])
    }

    /// The methods and the event the window uses are the ones the service lists in its hello.
    func testTheServiceListsEveryMethodAndEventTheWindowUses() throws {
        let hello = try MeetingsService.decode(MeetingsAPI.Hello.Result.self, try MeetingsFixture.helloResult())
        for method in [MeetingsAPI.Hello.name, MeetingsAPI.List.name, MeetingsAPI.ListRecords.name, MeetingsAPI.Show.name,
                       MeetingsAPI.Transcript.name, MeetingsAPI.Revisions.name, MeetingsAPI.Subscribe.name] {
            XCTAssertTrue(hello.methods.contains(method), "the service answers \(method): \(hello.methods)")
        }
        for method in Self.wavebMethods {
            XCTAssertTrue(hello.methods.contains(method), "the service answers \(method): \(hello.methods)")
        }
        XCTAssertEqual(Set(hello.events), Set(MeetingsAPI.windowEvents), "the window subscribes to every event the service sends")
        XCTAssertEqual(Set(MeetingsAPI.eventDecoders.keys), Set(MeetingsAPI.windowEvents))
    }

    /// The methods Wave B mirrors.
    private static let wavebMethods = [
        MeetingsAPI.DecisionPlan.name, MeetingsAPI.DecisionApply.name, MeetingsAPI.DecisionRevert.name, MeetingsAPI.JournalRead.name,
        MeetingsAPI.MomentPlan.name, MeetingsAPI.MomentClipCut.name, MeetingsAPI.MomentSave.name, MeetingsAPI.TonePreview.name, MeetingsAPI.MeetingAudio.name,
        MeetingsAPI.MeetingSpeakers.name, MeetingsAPI.MeetingScreen.name, MeetingsAPI.MeetingTimeline.name,
        MeetingsAPI.MeetingWaveform.name, MeetingsAPI.Overview.name, MeetingsAPI.RuleNames.name,
        MeetingsAPI.MeetingSourcesNear.name, MeetingsAPI.MeetingLink.name,
        MeetingsAPI.ConfigRead.name, MeetingsAPI.ConfigSet.name, MeetingsAPI.ConfigUnset.name, MeetingsAPI.MeetingRows.name,
        MeetingsAPI.CommentStage.name, MeetingsAPI.CommentList.name, MeetingsAPI.CommentUnstage.name, MeetingsAPI.CommentSend.name,
    ]

    func testTheWindowsReadsNameTheServiceMethodAndTheSameCommand() {
        let record = MeetingDetailModel.recordRead("m1")
        XCTAssertEqual(record.method, "meeting.show")
        XCTAssertEqual(record.args, ["show", "m1", "--json"])
        let transcript = MeetingDetailModel.transcriptRead("m1")
        XCTAssertEqual(transcript.method, "meeting.transcript")
        XCTAssertEqual(transcript.args, ["transcript", "m1", "--with-suggested", "--format", "json"])
        XCTAssertEqual(transcript.timeoutSeconds, 120)
        let revisions = MeetingDetailModel.revisionsRead("m1")
        XCTAssertEqual(revisions.method, "meeting.revisions")
        XCTAssertEqual(revisions.args, ["revisions", "m1", "--json"])
    }

    // MARK: The client against a service that replays the fixture

    private var fake: FakeMeetingsService!
    private var folder: URL!
    private var commands: CommandLog!

    override func setUp() async throws {
        fake = try FakeMeetingsService()
        try fake.start()
        folder = FileManager.default.temporaryDirectory.appendingPathComponent("meetings-service-\(UUID().uuidString.prefix(8))")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        commands = CommandLog()
    }

    override func tearDown() async throws {
        fake.stop()
        try? FileManager.default.removeItem(at: folder)
    }

    /// service.json as the TypeScript host writes it, naming the fake's socket and a live pid (and the checkout its code
    /// runs from, when given).
    private func writeServiceEntry(sourceRoot: String? = nil, startedAt: String = "2026-11-09T19:00:00.000Z") throws {
        var entry: [String: Any] = ["version": 1, "protocol": 1, "pid": Int(getpid()), "socket": fake.path,
                                    "startedAt": startedAt, "codeStamp": 0]
        entry["sourceRoot"] = sourceRoot
        try JSONSerialization.data(withJSONObject: entry).write(to: folder.appendingPathComponent("service.json"))
    }

    private func makeService(checkout: MeetingsService.Checkout? = nil,
                             callDeadlines: JSONRPCSocketClient.DeadlineScheduler? = nil) -> MeetingsService {
        let log = commands!
        return MeetingsService(folder: folder, timing: .init(helloTimeout: 2, startThrottle: 30, refusedBackoff: 60, idleClose: 60,
                                                             reconnectDelay: 0.05, callDeadlines: callDeadlines),
                               pid: 4242, checkout: checkout, startService: {
                                   log.starts += 1
                                   if let failure = log.startFailure { throw failure }
                               })
    }

    // MARK: Window controls that write the record

    private func writeWindow(store: WindowWriteStore) throws -> MeetingsWindowModel {
        try writeServiceEntry()
        fake.fixtureReply = { [weak server = fake] method, params in
            let hello = server?.received.last { $0["method"] as? String == "hello" }?["params"] as? [String: Any]
            return try store.call(method, params, hello: hello)
        }
        fake.answers["meetings.overview"] = try XCTUnwrap(MeetingsFixture.reply("meetings.overview", params: ["days": 3650]))
        let suite = "meetings.window-writes.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        addTeardownBlock { defaults.removePersistentDomain(forName: suite) }
        defaults.set(MeetingsPreferences.Rows.AskReach.never.rawValue, forKey: MeetingsPreferences.Rows.askReach.key)
        defaults.set(MeetingsPreferences.Rows.AutoplayNext.off.rawValue, forKey: MeetingsPreferences.Rows.autoplayNext.key)
        return MeetingsWindowModel(defaults: defaults, noticeClock: ManualNoticeClock(), service: makeService(), loadDetail: { _ in })
    }

    func testWindowWriteCleanDuplicateCreatesOneEmptyCopyOfTheMenuTarget() async throws {
        guard #available(macOS 14.4, *) else { throw XCTSkip("NSHostingMenu needs macOS 14.4") }
        // Duplicate alone starts a tools process. Use the runner's scratch home if supplied, otherwise this case's.
        let environment = ProcessInfo.processInfo.environment
        let scratchHome = environment[GenesisToolsHome.variable].flatMap { ScratchHome.isDisposable($0) ? $0 : nil } ?? folder.path
        let tools = MeetingsFixture.checkout.appendingPathComponent("tools")
        let overrides = [GenesisToolsHome.variable: scratchHome, "GENESIS_TOOLS_BIN": tools.path]
        defer {
            for key in overrides.keys {
                if let original = environment[key] { setenv(key, original, 1) } else { unsetenv(key) }
            }
        }
        for (key, value) in overrides {
            guard setenv(key, value, 1) == 0 else { throw POSIXError(.EINVAL) }
        }
        guard canonicalHome(GenesisToolsHome.home()) == canonicalHome(scratchHome),
              canonicalHome(ToolsBridge.defaultBinaryPath()) == canonicalHome(tools.path) else {
            return XCTFail("Clean Duplicate must resolve this checkout and the isolated store before it writes")
        }
        let store = WindowWriteStore(home: URL(fileURLWithPath: scratchHome))
        let original = try store.seed([["id": "i1", "kind": "term", "atSec": 0, "heard": "glimmer", "proposed": "Glimmer"]])
        let originalFolder = store.root.appendingPathComponent(original)
        defer { try? FileManager.default.removeItem(at: originalFolder) }
        let initial = try Data(contentsOf: originalFolder.appendingPathComponent("meeting.json"))
        let existing = Set(try FileManager.default.contentsOfDirectory(atPath: store.root.path))
        let model = try writeWindow(store: store)
        defer { model.stopLiveUpdates() }
        model.select("other-selected-row")
        _ = NSApplication.shared
        let menu = NSHostingMenu(rootView: MeetingRowMenu(id: original, model: model))
        menu.update()
        let index = try XCTUnwrap(menu.items.firstIndex { $0.title == "Duplicate clean copy" })
        XCTAssertTrue(menu.items[index].isEnabled)
        menu.performActionForItem(at: index)
        XCTAssertTrue(model.duplicating.contains(original))
        let busyMenu = NSHostingMenu(rootView: MeetingRowMenu(id: original, model: model))
        busyMenu.update()
        XCTAssertFalse(try XCTUnwrap(busyMenu.item(withTitle: "Duplicate clean copy")).isEnabled)
        _ = try await WindowWriteControls.until("the duplicate command to return") { model.duplicating.isEmpty ? true : nil }
        let copyID = try XCTUnwrap(model.renamingMeetingID, model.notices.notices.map(\.text).joined(separator: "\n"))
        let copies = try FileManager.default.contentsOfDirectory(atPath: store.root.path).filter { id in
            !existing.contains(id) && (try? store.record(id).copySource) == original
        }
        defer { for id in copies { try? FileManager.default.removeItem(at: store.root.appendingPathComponent(id)) } }
        XCTAssertEqual(copies, [copyID])
        XCTAssertEqual(model.selectedMeetingID, copyID)
        let copy = try store.record(copyID)
        XCTAssertEqual(copy.title, "\(original) (copy)")
        XCTAssertEqual(copy.items, [])
        XCTAssertEqual(try Data(contentsOf: originalFolder.appendingPathComponent("meeting.json")), initial)
        let notice = try MeetingQuestionPicture.text(NoticeStackView(model.notices), name: "clean-duplicate-notice", native: true)
        XCTAssertTrue(notice.contains("Duplicated as"), notice)
    }

    func testWindowWriteFindingTwiceShowsAlreadyOpenAndKeepsOneTerm() async throws {
        let store = WindowWriteStore(home: folder)
        let id = try store.seed([])
        let model = try writeWindow(store: store)
        model.select(id, tab: .items)
        let detail = try XCTUnwrap(model.detail)
        defer { detail.cancelReads(); model.stopLiveUpdates() }

        /// A form with the term filled in, as a person leaves it before pressing Add.
        func hostForm(onClose: @escaping () -> Void) -> NSWindow {
            let draft = FindingComposerForm.Draft()
            draft.kind = "term"
            draft.from = 0
            draft.heard = "glimmer"
            draft.proposed = "Glimmer"
            let form = FindingComposerForm(detail: detail, draft: draft, onClose: onClose)
            XCTAssertFalse(draft.addDisabled)
            return WindowWriteControls.host(form, width: 430, height: 500)
        }
        /// Presses the form's visible Add button, so the test covers the button's wiring as well as its action.
        func pressAdd(in panel: NSWindow, picture: String) async throws {
            let point = try await WindowWriteControls.until("the Add button") {
                try WindowWriteControls.picture(panel, containing: "Add", named: picture, whole: true)
            }
            try WindowWriteControls.click(point, in: panel)
        }

        var firstCloses = 0
        do {
            let first = hostForm { firstCloses += 1 }
            defer { first.close() }
            try await pressAdd(in: first, picture: "finding-add")
            _ = try await WindowWriteControls.until("the first finding to close the form") { firstCloses > 0 ? true : nil }
        }
        XCTAssertEqual(firstCloses, 1)
        let items = try store.record(id).items
        let term = try XCTUnwrap(items.first)
        XCTAssertEqual(items.count, 1)
        XCTAssertEqual(term.kind, "term")
        XCTAssertEqual(term.heard, "glimmer")
        XCTAssertEqual(term.proposed, "Glimmer")
        XCTAssertEqual(term.atSec, 0)
        XCTAssertEqual(term.evidence?["transcriptLine"], .number(0))

        var duplicateCloses = 0
        let second = hostForm { duplicateCloses += 1 }
        defer { second.close() }
        try await pressAdd(in: second, picture: "finding-add-again")
        let warning = "Already open: \(term.id)"
        _ = try await WindowWriteControls.until(warning) {
            guard duplicateCloses == 0 else { throw NSError(domain: "The duplicate dismissed the finding form", code: 1) }
            return try WindowWriteControls.picture(second, containing: warning, named: "already-open-finding")
        }
        XCTAssertEqual(duplicateCloses, 0)
        XCTAssertEqual(try store.record(id).items, [term])
        XCTAssertEqual(fake.count("decision.apply"), 2)
    }

    private func pressChoice(_ label: String, rowID: String, detail: MeetingDetailModel, picture: String) async throws {
        let rows = try await MeetingDetailModel.rowsRead(detail.id, lowPriority: .show).run(service: detail.service)
        detail.settleDecisionRecord(try await MeetingDetailModel.recordRead(detail.id).run(service: detail.service))
        detail.rows = .loaded(rows)
        let row = try XCTUnwrap(rows.rows.first { $0.id == rowID })
        let panel = WindowWriteControls.host(ReviewRowView(row: row, detail: detail, player: nil, selected: true,
            asksSpeaker: row.isQuestion))
        defer { panel.close() }
        let point = try await WindowWriteControls.until("the \(label) choice") {
            try WindowWriteControls.picture(panel, containing: label, named: picture)
        }
        try WindowWriteControls.click(point, in: panel)
        _ = try await WindowWriteControls.until("the \(label) decision and record refresh to finish") {
            guard !detail.busyItems.contains(rowID), let item = detail.record.value?.items.first(where: { $0.id == rowID }),
                  item.status != "suggested" else { return nil as MeetingItem? }
            return item
        }
    }

    func testWindowWriteRealWordRejectsOnlyTheDisplayedTermOnce() async throws {
        let store = WindowWriteStore(home: folder)
        let id = try store.seed([
            ["id": "i1", "kind": "term", "heard": "glimmer", "proposed": "Glimmer", "atSec": 0],
            ["id": "i2", "kind": "term", "heard": "garden", "proposed": "Garden", "atSec": 5],
        ])
        let model = try writeWindow(store: store)
        model.select(id, tab: .items)
        let detail = try XCTUnwrap(model.detail)
        defer { detail.cancelReads() }
        try await pressChoice("keep as heard", rowID: "i1", detail: detail, picture: "real-word-before-dismissal")
        let items = try store.record(id).items
        XCTAssertEqual(items.map(\.status), ["rejected", "suggested"])
        let entries = try store.journal(id)
        XCTAssertEqual(entries.map(\.action), [.reject(["i1"])])
        XCTAssertEqual(entries.map(\.decided), [["i1"]])
        XCTAssertEqual(fake.count("decision.apply"), 1)
    }

    func testWindowWriteSpeakerAnswerMatchesTheReopenedTerminalRecord() async throws {
        let store = WindowWriteStore(home: folder)
        let items: [[String: Any]] = [
            ["id": "i1", "kind": "speaker-range", "fromSec": 0, "toSec": 5, "label": "Speaker 1", "speaker": "Ari Example"],
            ["id": "i2", "kind": "question", "about": "speaker", "fromSec": 0, "toSec": 5, "question": "Who spoke?",
             "choices": ["Ari Example", "Robin Example"], "decides": ["i1"]],
        ]
        let windowID = try store.seed(items), terminalID = try store.seed(items)
        let model = try writeWindow(store: store)
        model.select(windowID, tab: .items)
        let detail = try XCTUnwrap(model.detail)
        defer { detail.cancelReads() }
        try await pressChoice("Robin Example", rowID: "i2", detail: detail, picture: "speaker-before-answer")
        try await Task.detached {
            _ = try store.call("listen", ["meeting": terminalID, "question": "i2", "answer": "Robin Example"])
        }.value
        let window = try store.record(windowID), terminal = try store.record(terminalID)
        XCTAssertEqual(window.items.map(\.status), ["confirmed", "confirmed"])
        XCTAssertEqual(window.items.first?.speaker, "Robin Example")
        XCTAssertEqual(window.items.last?.answer, "Robin Example")
        XCTAssertEqual(window.items.last?.decides, ["i1"])
        XCTAssertEqual(window.items, terminal.items)
        XCTAssertEqual(window.speakers, terminal.speakers)
        let click = try store.journal(windowID), answer = try store.journal(terminalID)
        XCTAssertEqual(click.map(\.actor.kind), ["window"])
        XCTAssertEqual(answer.map(\.actor.kind), ["listen"])
        let hello = try XCTUnwrap(fake.received.first { $0["method"] as? String == "hello" }?["params"] as? [String: Any])
        XCTAssertEqual(hello["role"] as? String, "window")
        XCTAssertEqual(click.map(\.decided), answer.map(\.decided))
        XCTAssertEqual(click.map(\.settled), answer.map(\.settled))
        XCTAssertEqual(fake.count("decision.apply"), 1)
    }

    /// What a read's command fallback does here: it records the argv and fails, so a test sees whether it ran.
    private func command<Value>() -> ([String], Int) async throws -> Value {
        let log = commands!
        return { args, _ in
            log.runs.append(args)
            throw MeetingsCLI.Failure(sentence: "The command ran.", detail: args.joined(separator: " "))
        }
    }

    func testReturningToALiveWindowRefreshesExternalSettings() async throws {
        try writeServiceEntry()
        let service = makeService()
        let model = MeetingsWindowModel(service: service, loadDetail: { _ in })
        defer { model.stopLiveUpdates() }
        model.receive(.resumed)
        for _ in 0..<100 where fake.count("config.read") == 0 { try await Task.sleep(for: .milliseconds(10)) }
        let previous = fake.count("config.read")
        model.refreshAfterReturn()
        for _ in 0..<100 where fake.count("config.read") == previous { try await Task.sleep(for: .milliseconds(10)) }
        XCTAssertGreaterThan(fake.count("config.read"), previous, "live meeting events do not carry external config changes")
    }

    func testPersonUndoWritesToTheOriginalMeetingAfterItsPaneCloses() async throws {
        try writeServiceEntry()
        let method = MeetingsAPI.MeetingPeopleEdit.name
        let stay = PersonStay(name: "Robin Example", fromSec: 0, toSec: 30, atMic: false, via: nil, stays: 1)
        fake.answers[method] = try XCTUnwrap(MeetingsFixture.reply(method, params: [
            "meeting": Self.design, "action": "remove", "name": stay.name
        ]))
        let service = makeService()
        defer { service.disconnect() }
        let notices = NoticeStackModel(clock: ManualNoticeClock(), announces: false)
        var detail: MeetingDetailModel? = MeetingDetailModel(id: Self.design, window: nil, notices: notices, service: service)
        weak var closedPane = detail
        try await detail?.removePersonStay(stay)
        detail?.cancelReads()
        detail = nil
        try await until("the originating pane is released") { closedPane == nil }

        let notice = try XCTUnwrap(notices.notices.first)
        notices.press(try XCTUnwrap(notice.actions.first), of: notice.id)
        try await until("the Undo replaces the removal notice") {
            notices.notice(notice.id)?.text.hasPrefix("Undone:") == true
        }
        let writes = try fake.received.filter { $0["method"] as? String == method }.map { request in
            try MeetingsService.decode(MeetingsAPI.MeetingPeopleEdit.Params.self, XCTUnwrap(request["params"]))
        }
        XCTAssertEqual(writes, [stay.params(meeting: Self.design, remove: true), stay.params(meeting: Self.design)])
        XCTAssertNil(notices.waiting[notice.id])
    }

    func testAReconnectedWindowRefreshesExternalSettings() async throws {
        try writeServiceEntry()
        let service = makeService()
        let model = MeetingsWindowModel(service: service, loadDetail: { _ in })
        defer { model.stopLiveUpdates() }
        model.receive(.resumed)
        for _ in 0..<100 where fake.count("config.read") == 0 { try await Task.sleep(for: .milliseconds(10)) }
        XCTAssertGreaterThan(fake.count("config.read"), 0, "settings may have changed while disconnected")
    }

    func testAReadGoesThroughTheServiceAfterOneHello() async throws {
        try writeServiceEntry()
        let service = makeService()
        let record = try await MeetingDetailModel.recordRead(Self.design).run(service: service, command: command())
        XCTAssertEqual(record.id, Self.design)
        XCTAssertEqual(record.project, "Atlas")
        let revisions = try await MeetingDetailModel.revisionsRead(Self.design).run(service: service, command: command())
        // The token hashes the record as the fixture's capture wrote it, so it changes when the fixture is captured again.
        let captured = try XCTUnwrap(try MeetingsFixture.examples().first { $0["method"] as? String == "meeting.revisions" })
        let expected = ((captured["reply"] as? [String: Any])?["result"] as? [String: Any])?["show"] as? String
        XCTAssertEqual(revisions.show, try XCTUnwrap(expected))
        let transcript = try await MeetingDetailModel.transcriptRead(Self.design).run(service: service, command: command())
        XCTAssertEqual(transcript.entries.map(\.speaker), ["Dana Example", "Alex Example"])

        XCTAssertEqual(commands.runs, [], "no command ran while the service answered")
        XCTAssertEqual(commands.starts, 0, "a live service is not started again")
        XCTAssertEqual(fake.count("hello"), 1, "one hello per connection")
        let hello = try XCTUnwrap(fake.received.first)
        XCTAssertEqual(hello["method"] as? String, "hello", "the hello comes first")
        let params = try XCTUnwrap(hello["params"] as? [String: Any])
        XCTAssertTrue(NSDictionary(dictionary: params).isEqual(to: ["role": "window", "protocol": 1, "pid": 4242]), "\(params)")
        if case .connected(let methods, _) = service.state {
            XCTAssertTrue(methods.contains("meeting.show"))
        } else {
            XCTFail("the service is connected: \(service.state)")
        }
    }

    func testARefusalIsTheCommandsFailureWithItsCode() async throws {
        try writeServiceEntry()
        let service = makeService()
        do {
            _ = try await MeetingDetailModel.transcriptRead(Self.retro).run(service: service, command: command())
            XCTFail("a meeting without a transcript source read a transcript")
        } catch let failure as MeetingsCLI.Failure {
            XCTAssertEqual(failure.code, NoTranscriptSource.code, "the pane shows its empty state by this code")
            XCTAssertTrue(failure.sentence.hasPrefix("2026-11-03-1400-retro has no source with a transcript."), failure.sentence)
            XCTAssertTrue(failure.sentence.hasSuffix("."))
        }
        do {
            _ = try await MeetingDetailModel.recordRead("nope").run(service: service, command: command())
            XCTFail("an unknown meeting read")
        } catch let failure as MeetingsCLI.Failure {
            XCTAssertEqual(failure.code, "meeting-not-found")
            XCTAssertEqual(failure.sentence, "No meeting \"nope\" in <meetings>. List them: tools meetings list. Look in the other stores: tools meetings locate nope.", "the refusal names the store it searched")
        }
        XCTAssertEqual(commands.runs, [], "a refusal is the answer: the command does not run it again")
    }

    /// The window's hello names no code, so a service started from another checkout can answer it with shapes this
    /// app cannot read. That answer is not the read's answer: the command answers, as with no service, and the window
    /// does not ask that service again before the backoff.
    func testAnAnswerTheWindowCannotDecodeRunsTheCommand() async throws {
        try writeServiceEntry()
        fake.answers["meeting.show"] = ["result": ["id": 7]]
        let service = makeService()
        for _ in 0..<2 {
            do {
                _ = try await MeetingDetailModel.recordRead(Self.design).run(service: service, command: command())
                XCTFail("the fallback fails in this test")
            } catch let failure as MeetingsCLI.Failure {
                XCTAssertEqual(failure.sentence, "The command ran.", "the command answered, not a format error")
            }
        }
        XCTAssertEqual(commands.runs, [["show", Self.design, "--json"], ["show", Self.design, "--json"]])
        XCTAssertEqual(fake.count("meeting.show"), 1, "the service the window cannot read is not asked again before the backoff")
    }

    func testAWriteWithAnUnreadableReplyNeverRunsAgainAsACommand() async throws {
        try writeServiceEntry()
        fake.answers["comment.stage"] = ["result": ["id": "c1"]]
        let service = makeService()
        do {
            _ = try await MeetingsService.write(MeetingsAPI.CommentStage.self,
                                                .init(meeting: Self.design, target: .time(3), text: "Check", quote: nil),
                                                service: service, orRun: ["comments", "stage"], command: command())
            XCTFail("An unreadable mutation reply must surface the uncertainty")
        } catch let failure as MeetingsService.Unavailable {
            XCTAssertFalse(failure.safeToRetry)
        }
        XCTAssertEqual(fake.count("comment.stage"), 1)
        XCTAssertTrue(commands.runs.isEmpty)
    }

    func testNoServiceRunsTheCommandAndStartsOneInTheBackground() async throws {
        let service = makeService()
        for _ in 0..<2 {
            do {
                _ = try await MeetingDetailModel.recordRead(Self.design).run(service: service, command: command())
                XCTFail("the fallback fails in this test")
            } catch let failure as MeetingsCLI.Failure {
                XCTAssertEqual(failure.sentence, "The command ran.")
            }
        }
        XCTAssertEqual(commands.runs, [["show", Self.design, "--json"], ["show", Self.design, "--json"]])
        // The start runs in the background; give it the main queue once.
        try await Task.sleep(nanoseconds: 50_000_000)
        XCTAssertEqual(commands.starts, 1, "one start within the throttle, though two reads found no service")
        XCTAssertEqual(fake.accepted, 0)
    }

    /// A start that keeps failing (a `tools` without `serve`) is tried again only after the longer wait, never per read.
    func testStartsThatKeepFailingWaitTheLongerRetry() async throws {
        commands.startFailure = MeetingsCLI.Failure(sentence: "Unknown command serve.", detail: "")
        let log = commands!
        let service = MeetingsService(folder: folder, timing: .init(startThrottle: 0, maxFailedStarts: 2, failedStartRetry: 60),
                                      pid: 4242, startService: {
                                          log.starts += 1
                                          if let failure = log.startFailure { throw failure }
                                      })
        for _ in 0..<4 {
            _ = try? await MeetingDetailModel.recordRead(Self.design).run(service: service, command: command())
            try await Task.sleep(nanoseconds: 30_000_000)
        }
        XCTAssertEqual(commands.runs.count, 4, "every read ran as the command")
        XCTAssertEqual(commands.starts, 2, "two failed starts, then none within the longer retry")
    }

    /// A service whose code is changing refuses the hello and exits within a minute: the window reads through the
    /// command and does not knock again before the backoff.
    func testACodeMismatchRunsTheCommandAndDoesNotKnockAgainBeforeTheBackoff() async throws {
        try writeServiceEntry()
        fake.helloAnswer = ["error": ["code": 1100, "message": "the meetings service's code changed since it started",
                                      "data": ["code": "code-mismatch"]]]
        let service = makeService()
        for _ in 0..<2 {
            _ = try? await MeetingDetailModel.recordRead(Self.design).run(service: service, command: command())
        }
        XCTAssertEqual(commands.runs.count, 2, "both reads ran as the command")
        XCTAssertEqual(fake.count("hello"), 1, "the second read did not knock again")
        XCTAssertEqual(commands.starts, 0, "a refusing service is not started over")
        XCTAssertEqual(service.state, .idle)
    }

    func testAReplacementServiceBypassesTheRejectedInstancesBackoff() async throws {
        try writeServiceEntry()
        fake.helloAnswer = ["error": ["code": 1100, "message": "code changed",
                                      "data": ["code": "code-mismatch"]]]
        let service = makeService()
        defer { service.disconnect() }
        _ = try? await service.call(MeetingsAPI.Show.self, .init(ref: Self.design))
        XCTAssertEqual(fake.count("hello"), 1)

        // Same socket and PID, new service lifetime. Rewriting the discovery entry happens at service startup.
        fake.helloAnswer = ["result": try MeetingsFixture.helloResult()]
        try writeServiceEntry(startedAt: "2026-11-09T19:01:00.000Z")
        let record = try await service.call(MeetingsAPI.Show.self, .init(ref: Self.design))
        XCTAssertEqual(record.id, Self.design)
        XCTAssertEqual(fake.count("hello"), 2, "a replacement is not held behind the old service's minute-long refusal")
        XCTAssertEqual(commands.starts, 0, "the replacement already runs")
    }

    func testARejectedServiceThatExitedAllowsAStartImmediately() async throws {
        try writeServiceEntry()
        fake.helloAnswer = ["error": ["code": 1100, "message": "code changed",
                                      "data": ["code": "code-mismatch"]]]
        let service = makeService()
        _ = try? await service.call(MeetingsAPI.Show.self, .init(ref: Self.design))
        // Retain the file with a dead PID, as an abruptly exited service can do.
        var entry = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: folder.appendingPathComponent("service.json"))) as? [String: Any])
        entry["pid"] = Int(Int32.max)
        try JSONSerialization.data(withJSONObject: entry).write(to: folder.appendingPathComponent("service.json"))
        XCTAssertEqual(service.discover(), .none)
        _ = try? await service.call(MeetingsAPI.Show.self, .init(ref: Self.design))
        await Task.yield()
        XCTAssertEqual(commands.starts, 1, "a dead rejected instance cannot block recovery")
        XCTAssertEqual(fake.count("hello"), 1, "the dead instance is not contacted again")
    }

    func testAKeptSubscriptionNoticesAReplacementDuringRefusalBackoff() async throws {
        try writeServiceEntry()
        fake.helloAnswer = ["error": ["code": 1100, "message": "code changed",
                                      "data": ["code": "code-mismatch"]]]
        let service = makeService()
        defer { service.unsubscribe() }
        _ = try? await service.subscribe(meeting: Self.design, events: ["meeting.changed"])
        XCTAssertEqual(fake.count("hello"), 1)
        // Give the reconnect loop time to enter its refusal wait before replacing the service.
        try await Task.sleep(for: .milliseconds(100))
        XCTAssertEqual(fake.count("hello"), 1, "do not repeatedly knock on the refused service")
        fake.helloAnswer = ["result": try MeetingsFixture.helloResult()]
        try writeServiceEntry(startedAt: "2026-11-09T19:01:00.000Z")
        for _ in 0..<100 where !service.isSubscribed { try await Task.sleep(for: .milliseconds(10)) }
        XCTAssertTrue(service.isSubscribed, "metadata changes resume the subscription without another read")
        XCTAssertEqual(fake.count("hello"), 2)
        XCTAssertEqual(fake.count("subscribe"), 1)
    }

    func testADroppedConnectionIsOpenedAgainWithANewHello() async throws {
        try writeServiceEntry()
        let service = makeService()
        _ = try await MeetingDetailModel.revisionsRead(Self.design).run(service: service, command: command())
        fake.hangUp()
        // The close reaches the service on the main queue.
        for _ in 0..<50 where service.state != .idle { try await Task.sleep(nanoseconds: 20_000_000) }
        XCTAssertEqual(service.state, .idle, "the dropped connection was noticed")
        let record = try await MeetingDetailModel.recordRead(Self.design).run(service: service, command: command())
        XCTAssertEqual(record.id, Self.design)
        XCTAssertEqual(fake.count("hello"), 2, "the new connection said hello")
        XCTAssertEqual(commands.runs, [])
    }

    func testAMeetingChangedReachesTheSubscriberAndASubscriptionOutlivesAReconnect() async throws {
        try writeServiceEntry()
        let service = makeService()
        let heard = expectation(description: "meeting.changed arrived")
        var changes: [MeetingsAPI.MeetingChanged] = []
        let listening = service.listen { signal in
            guard case .event(.meetingChanged(let changed)) = signal else { return }
            changes.append(changed)
            heard.fulfill()
        }
        defer { listening.cancel() }
        let events = try await service.subscribe(meeting: Self.design, events: ["meeting.changed"])
        XCTAssertEqual(events, ["meeting.changed"])
        try await Task.sleep(nanoseconds: 100_000_000)
        XCTAssertEqual(fake.count("subscribe"), 1, "the first connection subscribes once")
        let notification = try XCTUnwrap(try MeetingsFixture.examples().first { $0["method"] as? String == "meeting.changed" }?["notification"] as? [String: Any])
        fake.send(notification)
        await fulfillment(of: [heard], timeout: 3)
        XCTAssertEqual(changes, [MeetingsAPI.MeetingChanged(meeting: Self.design, parts: ["show", "transcript"])])

        fake.hangUp()
        for _ in 0..<50 where service.state != .idle { try await Task.sleep(nanoseconds: 20_000_000) }
        _ = try await MeetingDetailModel.revisionsRead(Self.design).run(service: service, command: command())
        // The new connection sends the kept subscription on its own, after its hello.
        for _ in 0..<150 where fake.count("subscribe") < 2 { try await Task.sleep(nanoseconds: 20_000_000) }
        XCTAssertEqual(fake.count("subscribe"), 2, "the new connection subscribed again")
    }

    /// F6 drops the 5 s timer and lives on these events, so a kept subscription connects again by itself after the
    /// service hung up (a code change, a crash), with no read to open the connection, and tells the subscriber that
    /// events were missed meanwhile; without a subscription nothing connects.
    func testAKeptSubscriptionConnectsAgainWithoutARead() async throws {
        try writeServiceEntry()
        let service = makeService()
        var resumed = 0
        var lost = 0
        let listening = service.listen { signal in
            if signal == .resumed { resumed += 1 }
            if signal == .lost { lost += 1 }
        }
        defer { listening.cancel() }
        _ = try await service.subscribe(meeting: Self.design, events: ["meeting.changed"])
        XCTAssertEqual(fake.count("hello"), 1)
        XCTAssertEqual(resumed, 0, "the first subscription missed nothing")
        XCTAssertTrue(service.isSubscribed)

        fake.hangUp()
        for _ in 0..<150 where fake.count("subscribe") < 2 || resumed == 0 { try await Task.sleep(nanoseconds: 20_000_000) }
        XCTAssertEqual(fake.count("hello"), 2, "the kept subscription opened a new connection")
        XCTAssertEqual(fake.count("subscribe"), 2, "and subscribed on it")
        XCTAssertEqual(lost, 1, "the listener heard the subscription was lost while no connection was open")
        XCTAssertEqual(resumed, 1, "the subscriber hears that events between the connections were missed")
        XCTAssertTrue(service.isSubscribed)
        XCTAssertEqual(commands.runs, [], "no read ran")

        service.unsubscribe()
        try await Task.sleep(nanoseconds: 300_000_000)
        XCTAssertEqual(fake.count("hello"), 2, "without a subscription nothing connects again")
    }

    /// A subscribe reply that lands after `unsubscribe()` is no live subscription: the window would wait for events
    /// that cannot arrive (70bdca87c1). The reply is read while the main thread is busy, so its continuation runs only
    /// after the unsubscribe, the order a real reply on its way meets.
    func testASubscribeReplyAfterUnsubscribeLeavesTheSubscriptionOff() async throws {
        try writeServiceEntry()
        fake.silent.insert(MeetingsAPI.Subscribe.name)
        let service = makeService()
        let subscribing = Task { try await service.subscribe(meeting: Self.design, events: ["meeting.changed"]) }
        for _ in 0..<150 where fake.count(MeetingsAPI.Subscribe.name) == 0 { try await Task.sleep(nanoseconds: 20_000_000) }
        let request = try XCTUnwrap(fake.received.last { $0["method"] as? String == MeetingsAPI.Subscribe.name })
        let id = try XCTUnwrap(request["id"])
        fake.send(["jsonrpc": "2.0", "id": id, "result": ["events": ["meeting.changed"]]])
        Self.holdMainThread(seconds: 0.5)
        service.unsubscribe()
        _ = try? await subscribing.value
        XCTAssertFalse(service.isSubscribed, "the reply came after the unsubscribe")
    }

    /// Keeps the main thread busy, so work the socket queue sends to it waits.
    private nonisolated static func holdMainThread(seconds: Double) {
        usleep(useconds_t(seconds * 1_000_000))
    }

    func testACancelledReadIsCancelledOnTheWireAndRunsNoCommand() async throws {
        try writeServiceEntry()
        fake.silent = ["meeting.transcript"]
        let service = makeService()
        let read = Task { @MainActor in
            try await MeetingDetailModel.transcriptRead(Self.design).run(service: service, command: self.command())
        }
        // The fake's waits block their thread: they run off the main actor, which the client's callbacks need.
        let fake = self.fake!
        let sent = try await Task.detached { try fake.line { $0["method"] as? String == "meeting.transcript" } }.value
        read.cancel()
        let cancel = try await Task.detached { try fake.line { $0["method"] as? String == "$/cancel" } }.value
        XCTAssertEqual((cancel["params"] as? [String: Any])?["id"] as? NSNumber, sent["id"] as? NSNumber)
        do {
            _ = try await read.value
            XCTFail("a cancelled read answered")
        } catch {
            XCTAssertTrue(error is CancellationError, "\(error)")
        }
        XCTAssertEqual(commands.runs, [], "a cancelled read does not fall back to the command")
    }

    // MARK: Progress of a long call (`$/progress`)

    private static let suggestSteps: [[String: Any]] = [
        ["fraction": 0.25, "label": "Voices: 30 of 120 lines"],
        ["fraction": 0.75, "label": "Voices: 90 of 120 lines"],
        ["label": "Terms"],
    ]

    func testACallHearsEachProgressStepOfTheServiceBeforeItsAnswer() async throws {
        try writeServiceEntry()
        fake.answers["meeting.suggest"] = ["result": ["added": 3, "warnings": [String]()]]
        fake.progress["meeting.suggest"] = Self.suggestSteps
        let service = makeService()
        final class Steps { var seen: [MeetingsCallProgress] = [] }
        let steps = Steps()
        let result = try await service.call(MeetingsAPI.MeetingSuggest.self, .init(meeting: Self.design, attendance: nil)) {
            steps.seen.append($0)
        }
        XCTAssertEqual(result, .init(added: 3, warnings: []))
        XCTAssertEqual(steps.seen, [MeetingsCallProgress(fraction: 0.25, label: "Voices: 30 of 120 lines"),
                                    MeetingsCallProgress(fraction: 0.75, label: "Voices: 90 of 120 lines"),
                                    MeetingsCallProgress(fraction: nil, label: "Terms")],
                       "every step arrives, in order, before the answer")
    }

    func testTheItemsTabShowsTheRunningSuggestsNewestStepAndClearsItAtTheEnd() async throws {
        try writeServiceEntry()
        fake.silent = ["meeting.suggest"]
        fake.progress["meeting.suggest"] = Array(Self.suggestSteps.prefix(2))
        let service = makeService()
        let detail = MeetingDetailModel(id: Self.design, window: nil, service: service)
        detail.suggest()
        XCTAssertTrue(detail.isBusy("suggest"))
        XCTAssertEqual(SuggestRunView.label(detail.suggestProgress), "Starting the rules…", "before the first step")
        let reached = await waitUntil(3) { detail.suggestProgress?.fraction == 0.75 }
        XCTAssertTrue(reached, "the newest step reaches the model: \(String(describing: detail.suggestProgress))")
        XCTAssertEqual(SuggestRunView.label(detail.suggestProgress), "Voices: 90 of 120 lines (75 %)")
        // The service answers: the run ends and its bar goes.
        let fake = self.fake!
        let sent = try await Task.detached { try fake.line { $0["method"] as? String == "meeting.suggest" } }.value
        fake.send(["jsonrpc": "2.0", "id": sent["id"] ?? NSNull(), "result": ["added": 2, "warnings": ["One warning"]]])
        let ended = await waitUntil(3) { !detail.isBusy("suggest") }
        XCTAssertTrue(ended, "the run ends with the answer")
        XCTAssertNil(detail.suggestProgress, "no step stays after the answer")
        XCTAssertEqual(detail.suggestionWarnings, ["One warning"])
    }

    /// w_gu80y4mc: one deadline for every call, and it measures silence. The service repeats a running call's newest
    /// step every 15 s; each `$/progress` starts the wait again, so a call longer than its deadline still ends by its answer.
    func testALongCallOutlivesItsDeadlineWhileTheServiceKeepsSendingSteps() async throws {
        try writeServiceEntry()
        fake.silent = ["meeting.suggest"]
        // The deadlines run on a clock the test moves, so a loaded runner cannot expire a call between two beats.
        let clock = ManualDeadlineClock()
        let service = makeService(callDeadlines: clock.schedule)
        final class Steps { var seen: [MeetingsCallProgress] = [] }
        let steps = Steps()
        let call = Task { @MainActor in
            try await service.call(MeetingsAPI.MeetingSuggest.self, .init(meeting: Self.design, attendance: nil), timeout: 0.6) {
                steps.seen.append($0)
            }
        }
        let fake = self.fake!
        let sent = try await Task.detached { try fake.line { $0["method"] as? String == "meeting.suggest" } }.value
        let id = sent["id"] ?? NSNull()
        // 1.8 s of work, three times the deadline: an empty beat first (before any step), then the newest step again.
        for beat: [String: Any] in [[:], ["fraction": 0.5, "label": "Voices: 60 of 120 lines"], ["fraction": 0.5, "label": "Voices: 60 of 120 lines"],
                                    ["fraction": 0.5, "label": "Voices: 60 of 120 lines"]] {
            clock.advance(by: 0.45)
            let armed = clock.armed
            fake.send(["jsonrpc": "2.0", "method": "$/progress", "params": beat.merging(["id": id]) { $1 }])
            let rearmed = await waitUntil(5) { clock.armed > armed }
            XCTAssertTrue(rearmed, "each beat starts the call's deadline again")
        }
        clock.advance(by: 0.3)
        fake.send(["jsonrpc": "2.0", "id": id, "result": ["added": 1, "warnings": [String]()]])
        let result = try await call.value
        XCTAssertEqual(result, .init(added: 1, warnings: []), "the call answered after 2.1 s of its clock with a 0.6 s deadline")
        XCTAssertGreaterThan(clock.now, 0.6 * 3, "the call outlived its deadline three times over")
        // Control: the same clock ends a call that hears nothing past its deadline, so the beats above kept it alive.
        let before = clock.armed
        let silent = Task { @MainActor in
            try await service.call(MeetingsAPI.MeetingSuggest.self, .init(meeting: Self.design, attendance: nil), timeout: 0.6) { _ in }
        }
        let armedSilent = await waitUntil(5) { clock.armed > before }
        // The fake never answers this call: without an armed deadline, awaiting it would stall the suite.
        guard armedSilent else {
            silent.cancel()
            return XCTFail("the silent call never armed its deadline")
        }
        clock.advance(by: 0.7)
        do {
            _ = try await silent.value
            XCTFail("a call with no beat ends at its deadline")
        } catch {
            XCTAssertTrue("\(error)".contains("meeting.suggest"), "the deadline named the call: \(error)")
        }
        XCTAssertEqual(steps.seen.first, MeetingsCallProgress(fraction: 0.5, label: "Voices: 60 of 120 lines"),
                       "an empty beat keeps the call alive and shows nothing")
        XCTAssertEqual(steps.seen.count, 3)
        XCTAssertEqual(MeetingsService.silenceLimit, 60, "the one deadline of every call")
    }

    func testALongCallWithNoWordFromTheServiceStillFailsAtItsDeadline() async throws {
        try writeServiceEntry()
        fake.silent = ["voices.preview"]
        let service = makeService()
        let started = Date()
        do {
            _ = try await service.call(MeetingsAPI.VoicesPreview.self, .init(meeting: Self.design), timeout: 0.5)
            XCTFail("a silent service ends the call")
        } catch {
            XCTAssertLessThan(Date().timeIntervalSince(started), 5, "it fails at the deadline, not later: \(error)")
            // A connection that failed before the request is not silence: the request reached the service and the
            // call ended on its own deadline, which may have changed data, so the command does not run it again.
            XCTAssertEqual(fake.count("voices.preview"), 1, "the request reached the silent service")
            let silence = JSONRPCSocketClient.Failure.timeout(method: "voices.preview").localizedDescription
            XCTAssertEqual(error as? MeetingsService.Unavailable,
                           .init(reason: "voices.preview: \(silence)", safeToRetry: false), "the silence deadline ended it: \(error)")
        }
    }

    func testTheVoicesPaneShowsAPreviewsStepsThenItsLines() async throws {
        try writeServiceEntry()
        fake.silent = ["voices.preview"]
        fake.progress["voices.preview"] = [["fraction": 0.4, "label": "Voices: 120 of 300 lines"]]
        let service = makeService()
        let detail = MeetingDetailModel(id: Self.design, window: nil, service: service)
        let voices = detail.voices
        voices.runPreview()
        XCTAssertEqual(voices.running, .preview)
        XCTAssertEqual(VoicesRunView.label(.preview, voices.progress), "Reading the voices…", "before the first step")
        let reached = await waitUntil(3) { voices.progress?.fraction == 0.4 }
        XCTAssertTrue(reached, "the step reaches the pane: \(String(describing: voices.progress))")
        XCTAssertEqual(VoicesRunView.label(.preview, voices.progress), "Voices: 120 of 300 lines (40 %)")
        let fake = self.fake!
        let sent = try await Task.detached { try fake.line { $0["method"] as? String == "voices.preview" } }.value
        fake.send(["jsonrpc": "2.0", "id": sent["id"] ?? NSNull(), "result": [
            "meeting": Self.design, "project": "Atlas",
            "lines": [
                ["labeler": "voice", "index": 3, "seat": "call", "fromSec": 12, "toSec": 15, "text": "Hello there.", "current": "Speaker 2",
                 "person": "Bob Example", "score": 0.71, "reason": "named"],
                ["labeler": "voice", "index": 4, "seat": "call", "fromSec": 16, "toSec": 19, "text": "And more.", "current": "Speaker 2",
                 "score": 0.4, "next": ["person": "Dana Example", "score": 0], "reason": "unsampled-present"],
            ],
        ]])
        let ended = await waitUntil(3) { voices.running == nil }
        XCTAssertTrue(ended)
        XCTAssertNil(voices.progress, "no step stays after the answer")
        XCTAssertEqual(voices.preview.value?.headline, "2 lines: 1 named, 1 left open")
        XCTAssertEqual(voices.preview.value?.waiting, ["Dana Example": 1])
        XCTAssertEqual(VoicesPane.waitingText("Dana Example", preview: voices.preview.value),
                       "1 line waits for one. Confirm one line of this person to add a sample.")
    }

    /// w_s12ed97x: Cancel on the progress bar stops the call on the wire (`$/cancel`; the service kills its voice workers
    /// and saves nothing), the bar goes, and the notice says nothing was saved instead of a failure.
    func testCancelStopsARunningSuggestOnTheWireAndSaysNothingWasSaved() async throws {
        try writeServiceEntry()
        fake.silent = ["meeting.suggest"]
        fake.progress["meeting.suggest"] = Array(Self.suggestSteps.prefix(1))
        let service = makeService()
        let detail = MeetingDetailModel(id: Self.design, window: nil, service: service)
        detail.suggest()
        let reached = await waitUntil(3) { detail.suggestProgress != nil }
        XCTAssertTrue(reached, "the run reports its first step")
        detail.cancelSuggest()
        let fake = self.fake!
        let sent = try await Task.detached { try fake.line { $0["method"] as? String == "meeting.suggest" } }.value
        let cancel = try await Task.detached { try fake.line { $0["method"] as? String == "$/cancel" } }.value
        XCTAssertEqual((cancel["params"] as? [String: Any])?["id"] as? Int, sent["id"] as? Int, "the cancel names the call")
        let ended = await waitUntil(3) { !detail.isBusy("suggest") }
        XCTAssertTrue(ended, "the run ends at once")
        XCTAssertNil(detail.suggestProgress)
        XCTAssertEqual(detail.notices.notices.map(\.text), ["Stopped the rules; nothing was saved"])
    }

    func testCancelStopsAVoicesPreviewAndKeepsTheEarlierList() async throws {
        try writeServiceEntry()
        fake.silent = ["voices.preview"]
        let service = makeService()
        let detail = MeetingDetailModel(id: Self.design, window: nil, service: service)
        let voices = detail.voices
        let fake = self.fake!
        voices.runPreview()
        let firstSent = try await Task.detached { try fake.line { $0["method"] as? String == "voices.preview" } }.value
        let firstID = try XCTUnwrap(firstSent["id"] as? Int)
        fake.send(["jsonrpc": "2.0", "id": firstID, "result": [
            "meeting": Self.design, "project": "Atlas",
            "lines": [["labeler": "voice", "index": 3, "seat": "call", "fromSec": 12, "toSec": 15, "text": "Hello there.",
                       "current": "Speaker 2", "person": "Bob Example", "score": 0.71, "reason": "named"]],
        ]])
        let loaded = await waitUntil(3) { voices.running == nil }
        XCTAssertTrue(loaded, "the first preview lands")
        let earlier = try XCTUnwrap(voices.preview.value, "the first preview is the earlier list")

        voices.runPreview()
        let secondSent = try await Task.detached {
            try fake.line { $0["method"] as? String == "voices.preview" && $0["id"] as? Int != firstID }
        }.value
        voices.cancelRun()
        let cancel = try await Task.detached { try fake.line { $0["method"] as? String == "$/cancel" } }.value
        XCTAssertEqual((cancel["params"] as? [String: Any])?["id"] as? Int, secondSent["id"] as? Int, "the cancel names the second call")
        let ended = await waitUntil(3) { voices.running == nil }
        XCTAssertTrue(ended)
        XCTAssertEqual(voices.preview, .loaded(earlier), "a cancelled refresh keeps the earlier list")
        XCTAssertTrue(detail.notices.notices.isEmpty, "a cancel is not a failure")
    }

    func testTheWindowReadsTheRuleSentencesOnceFromTheService() async throws {
        try writeServiceEntry()
        let service = makeService()
        let model = MeetingsWindowModel(service: service, loadDetail: { _ in })
        XCTAssertNil(model.ruleNames)
        model.ensureRuleNames()
        model.ensureRuleNames()
        let read = await waitUntil(3) { model.ruleNames != nil }
        XCTAssertTrue(read, "the sentences arrive")
        XCTAssertEqual(model.ruleNames?["E3"], "The call shows who is speaking.")
        model.ensureRuleNames()
        XCTAssertEqual(fake.count("rules.names"), 1, "one read for the window")
    }

    /// The first rule notice of a cold window waits for the rule sentences, so its text (and what VoiceOver reads) says
    /// what the rule looked at, even when `rules.names` answers late.
    func testTheFirstRuleNoticeWaitsForALateRuleSentenceRead() async throws {
        try writeServiceEntry()
        fake.silent = ["rules.names"]
        let model = MeetingsWindowModel(noticeClock: ManualNoticeClock(), service: makeService(), loadDetail: { _ in })
        let json = #"{"token":"t1","at":"2026-11-09T17:32:38.000Z","meeting":"m","actor":{"kind":"rule","rule":"E3"},"action":{"kind":"confirm","items":["i1"]},"decided":["i1"],"changes":[{"id":"i1","before":{"id":"i1","kind":"term","status":"suggested"},"after":{"id":"i1","kind":"term","status":"confirmed"}}]}"#
        model.noteDecision(try JSONDecoder().decode(JournalEntry.self, from: Data(json.utf8)), meeting: "m")
        let asked = try await Task.detached { [fake] in try fake!.line { $0["method"] as? String == "rules.names" } }.value
        XCTAssertTrue(model.notices.notices.isEmpty, "no notice says only \"a rule\" before the sentences are read")
        fake.send(["jsonrpc": "2.0", "id": try XCTUnwrap(asked["id"]),
                   "result": ["names": ["E3": "The call shows who is speaking."]]])
        let shown = await waitUntil(3) { !model.notices.notices.isEmpty }
        XCTAssertTrue(shown, "the notice comes once the read lands")
        XCTAssertEqual(model.notices.notices.map(\.text), ["m: A rule (the call shows who is speaking) confirmed i1"],
                       "the rule's sentence, with the meeting that is not open named")
    }

    func testALinkCandidateSaysItsSourceTimeAndWhoHoldsIt() {
        let free = MeetingsAPI.MeetingSourcesNear.Candidate(ref: "wisprflow:a", source: "Wispr Flow", title: "Planning",
                                                            start: "2026-11-12T13:15:00.000Z", end: "2026-11-12T14:15:00.000Z",
                                                            hasTranscript: true, linkedTo: nil)
        let facts = LinkSourceSheet.facts(free, start: "2026-11-12T13:17:00.000Z")
        XCTAssertTrue(facts.hasPrefix("Wispr Flow · "), facts)
        XCTAssertTrue(facts.contains("2 min before") && facts.contains("1 h"), facts)
        XCTAssertEqual(LinkSourceSheet.offsetWords("2026-11-12T13:17:20.000Z", from: "2026-11-12T13:17:00.000Z"), "at the same minute")
        let held = MeetingsAPI.MeetingSourcesNear.Candidate(ref: "wisprflow:b", source: "Wispr Flow", title: "Retro",
                                                            start: "2026-11-12T15:00:00.000Z", end: nil, hasTranscript: false,
                                                            linkedTo: .init(id: "m2", title: "Retro notes"))
        let heldFacts = LinkSourceSheet.facts(held, start: "2026-11-12T13:17:00.000Z")
        XCTAssertTrue(heldFacts.contains("no transcript") && heldFacts.contains("linked to “Retro notes”"), heldFacts)
    }

    func testTheSuggestStepReadsAsWords() {
        XCTAssertEqual(SuggestRunView.label(nil), "Starting the rules…")
        XCTAssertEqual(SuggestRunView.label(.init(fraction: 0.404, label: "Voices: 121 of 300 lines")), "Voices: 121 of 300 lines (40 %)")
        XCTAssertEqual(SuggestRunView.label(.init(fraction: nil, label: "Terms")), "Terms")
        XCTAssertEqual(SuggestRunView.label(.init(fraction: 1.2, label: nil)), "100 % done", "a fraction past the end reads as done")
        XCTAssertEqual(SuggestRunView.label(.init(fraction: nil, label: nil)), "Running the rules…")
        XCTAssertEqual(MeetingsRequest.progress("0.4,Voices: 120 of 300 lines"), .init(fraction: 0.4, label: "Voices: 120 of 300 lines"))
        XCTAssertEqual(MeetingsRequest.progress("-,Terms"), .init(fraction: nil, label: "Terms"))
    }

    // MARK: Which service (finding 5 of the Wave A review)

    func testTwoCheckoutPathsAreTheSameFolderWithOrWithoutTheTrailingSlash() throws {
        let root = folder.appendingPathComponent("checkout")
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        let link = folder.appendingPathComponent("link")
        try FileManager.default.createSymbolicLink(at: link, withDestinationURL: root)
        XCTAssertTrue(MeetingsService.Checkout.same(root.path + "/", root.path))
        XCTAssertTrue(MeetingsService.Checkout.same(link.path, root.path + "/"), "a symlink resolves")
        XCTAssertFalse(MeetingsService.Checkout.same(root.path, folder.path))
        let checkout = MeetingsService.Checkout(root: { root.path }, acceptsUnnamed: false)
        XCTAssertTrue(checkout.accepts(root.path + "/"))
        XCTAssertFalse(checkout.accepts("/elsewhere/"))
        XCTAssertFalse(checkout.accepts(nil), "under an override, a service that names no checkout is not used")
        XCTAssertTrue(MeetingsService.Checkout(root: { root.path }, acceptsUnnamed: true).accepts(nil))
    }

    func testAServiceOfAnotherCheckoutIsNotAskedAndTheCommandAnswers() async throws {
        try writeServiceEntry(sourceRoot: "/Users/someone/elsewhere/GenesisTools/")
        let service = makeService(checkout: .init(root: { "/tmp/cc/worktree" }, acceptsUnnamed: true))
        XCTAssertEqual(service.discover(), .otherCheckout("/Users/someone/elsewhere/GenesisTools/"))
        do {
            _ = try await MeetingDetailModel.recordRead(Self.design).run(service: service, command: command())
            XCTFail("the command fallback throws in this test")
        } catch let failure as MeetingsCLI.Failure {
            XCTAssertEqual(failure.sentence, "The command ran.")
        }
        XCTAssertEqual(fake.count("hello"), 0, "the other checkout's service heard nothing")
        XCTAssertEqual(commands.starts, 0, "no second service is started beside it")
        XCTAssertEqual(commands.runs, [["show", Self.design, "--json"]])
    }

    func testAServiceOfTheSameCheckoutAnswersUnderAnOverride() async throws {
        let root = folder.appendingPathComponent("checkout")
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        try writeServiceEntry(sourceRoot: root.path + "/")
        let service = makeService(checkout: .init(root: { root.path }, acceptsUnnamed: false))
        let record = try await MeetingDetailModel.recordRead(Self.design).run(service: service, command: command())
        XCTAssertEqual(record.id, Self.design)
        XCTAssertEqual(fake.count("hello"), 1)
        XCTAssertEqual(commands.runs, [])
    }

    func testAGenericFailedRefusalOfAReadRunsTheCommand() async throws {
        try writeServiceEntry()
        fake.answers["meeting.show"] = ["error": ["code": 1100, "message": "boom", "data": ["code": "failed"]]]
        let service = makeService()
        do {
            _ = try await MeetingDetailModel.recordRead(Self.design).run(service: service, command: command())
            XCTFail("the command fallback throws in this test")
        } catch let failure as MeetingsCLI.Failure {
            XCTAssertEqual(failure.sentence, "The command ran.", "the read ran as the command")
        }
        XCTAssertEqual(commands.runs, [["show", Self.design, "--json"]])
        // A write shows the refusal: `call` throws it as the command's failure with the code.
        do {
            _ = try await service.call(MeetingsAPI.Show.self, .init(ref: Self.design))
            XCTFail("the refusal answered")
        } catch let failure as MeetingsCLI.Failure {
            XCTAssertEqual(failure.code, "failed")
        }
    }

    func testADecisionEventReachesEveryListener() async throws {
        try writeServiceEntry()
        fake.answers["subscribe"] = ["result": ["events": MeetingsAPI.windowEvents]]
        let service = makeService()
        var first: [MeetingsEvent] = []
        var second: [MeetingsEvent] = []
        let heard = expectation(description: "both listeners heard it")
        heard.expectedFulfillmentCount = 2
        let one = service.listen { if case .event(let event) = $0 { first.append(event); heard.fulfill() } }
        let two = service.listen { if case .event(let event) = $0 { second.append(event); heard.fulfill() } }
        defer { one.cancel(); two.cancel() }
        _ = try await service.subscribe(events: MeetingsAPI.windowEvents)
        let notification = try XCTUnwrap(try MeetingsFixture.examples().first { $0["method"] as? String == "decision.applied" }?["notification"] as? [String: Any])
        fake.send(notification)
        await fulfillment(of: [heard], timeout: 3)
        XCTAssertEqual(first.first?.entry?.action, .confirm(["i1"]))
        XCTAssertEqual(first, second)
    }
}

extension MeetingsServiceTests {
    private func libraryAnswers() throws {
        for example in try MeetingsFixture.examples() {
            guard let method = example["method"] as? String,
                  var reply = example["reply"] as? [String: Any], reply["result"] != nil else { continue }
            reply["id"] = nil // The fake assigns the current request's id, not the fixture capture's id.
            if fake.answers[method] == nil { fake.answers[method] = reply }
        }
        // The shared protocol fixture reads one config path, while Settings reads the whole config.
        fake.answers["config.read"] = ["result": ["path": "/fixture/config.json", "value": [
            "global": ["dictionary": ["entries": []], "language": "en",
                       "capture": ["displays": "all", "activeFps": 1, "idleFps": 0.1, "threshold": 0.02, "retentionDays": 30],
                       "assign": ["ask": true, "lookbackHours": 48, "maxProposals": 5, "calendarSlackMin": 15],
                       "suggest": ["applyAbove": 0.5]],
            "projects": ["Harbor": ["labels": [], "match": ["people": [], "title": ["words": []]]]],
            "sources": [:], "languages": ["en": ["ocr": ["en-US"]]]
        ]]]
    }

    private func settingsWithDeniedCommands(_ service: MeetingsService) -> MeetingsSettingsModel {
        let log = commands!
        return MeetingsSettingsModel(service: service, command: { args in
            log.runs.append(args)
            throw MeetingsCLI.Failure(sentence: "Test command denied", detail: args.joined(separator: " "))
        })
    }

    private func waitForSettingsCalls(_ expected: [String], model: MeetingsSettingsModel) async throws {
        for _ in 0..<150 {
            let idle = model.writing.isEmpty && !model.settings.isLoading && !model.preview.isLoading && !model.dictionary.isLoading
            let phraseReady = !expected.contains("dictionary.test") || model.phraseResult != nil
            if (expected.allSatisfy({ fake.count($0) > 0 }) && idle && phraseReady) || commands.runs.count >= expected.count { break }
            try await Task.sleep(for: .milliseconds(10))
        }
        for method in expected { XCTAssertGreaterThan(fake.count(method), 0, "Settings did not call \(method)") }
        XCTAssertEqual(commands.runs, [], "a healthy typed service must not launch a command")
    }

    func testSettingsLibraryReadsUseTheTypedService() async throws {
        try writeServiceEntry()
        try libraryAnswers()
        let model = settingsWithDeniedCommands(makeService())
        model.loadPreview()
        model.loadDictionary()
        model.testPhrase("The Atlass page")
        try await waitForSettingsCalls(["projects.preview", "dictionary.show", "dictionary.test"], model: model)
        XCTAssertNotNil(model.preview.value)
        XCTAssertNotNil(model.dictionary.value)
        XCTAssertNotNil(model.phraseResult)
    }

    func testSettingsLibraryWritesUseTheTypedService() async throws {
        try writeServiceEntry()
        try libraryAnswers()
        let model = settingsWithDeniedCommands(makeService())
        model.addProject("Harbor")
        model.changeLabels("Harbor", add: ["Checkout"])
        model.renameProject("Harbor", to: "Atlas")
        model.removeProject("Unused")
        model.addEntry(type: "term", value: "Harbor", substitution: nil, spoken: ["har bor"], meaning: "A project",
                       replacing: "Old", scope: .some("Harbor"), ifAbsent: true)
        try await waitForSettingsCalls(["projects.add", "projects.labels", "projects.rename", "projects.remove", "dictionary.add"], model: model)
        let add = try XCTUnwrap(fake.received.first { $0["method"] as? String == "dictionary.add" })
        let params = try XCTUnwrap(add["params"] as? [String: Any])
        let entry = try XCTUnwrap(params["entry"] as? [String: Any])
        XCTAssertEqual(params["project"] as? String, "Harbor")
        XCTAssertEqual(params["replace"] as? String, "Old")
        XCTAssertEqual(params["ifAbsent"] as? Bool, true)
        XCTAssertEqual(entry["spoken"] as? [String], ["har bor"])
        XCTAssertEqual(entry["meaning"] as? String, "A project")
        XCTAssertNil(entry["substitution"])
        XCTAssertNil(entry["caseSensitive"], "term entries must fit the strict schema")
    }
}

extension MeetingsServiceTests {
    /// The removal notice's Undo restores the project from the backup the removal answered (`projects.restore`).
    func testAProjectRemovalNoticeUndoesTheRemovalFromItsBackup() async throws {
        try writeServiceEntry()
        try libraryAnswers()
        let model = settingsWithDeniedCommands(makeService())
        model.removeProject("Harbor", unassign: true)
        try await waitForSettingsCalls(["projects.remove"], model: model)
        let removal = try MeetingsService.decode(ProjectRemoval.self,
                                                 try XCTUnwrap(fake.answers["projects.remove"]?["result"]))
        let notice = try XCTUnwrap(model.notices.notices.last { $0.text.hasPrefix("Removed the project Harbor") })
        let undo = try XCTUnwrap(notice.actions.first { $0.label == "Undo" }, "the removal notice offers its Undo")
        undo.perform(notice.id)
        try await waitForSettingsCalls(["projects.restore"], model: model)
        let restore = try XCTUnwrap(fake.received.first { $0["method"] as? String == "projects.restore" })
        XCTAssertEqual((restore["params"] as? [String: Any])?["backup"] as? String, removal.backup)
        let texts = model.notices.notices.map(\.text)
        XCTAssertTrue(texts.contains { $0.hasPrefix("Restored the project Harbor") }, "\(texts)")
        XCTAssertEqual(commands.runs, [], "a healthy typed service must not launch a command")
    }

    func testSettingsBatchRulesAndRemovalsUseTypedParams() async throws {
        try writeServiceEntry()
        try libraryAnswers()
        let model = settingsWithDeniedCommands(makeService())
        model.loadSettings()
        for _ in 0..<150 where model.settings.value == nil { try await Task.sleep(for: .milliseconds(10)) }
        let settings = try XCTUnwrap(model.settings.value)
        let project = try XCTUnwrap(settings.projectNames.first)
        var draft = model.savedRules(project, in: settings)
        draft.titleWords.append("review")
        model.drafts[project] = draft
        model.saveRules(project)
        model.unpair(entry: "entry-1", title: "Review", preview: .init(pairings: 1, projects: 1, leaving: 1))
        model.unpair(person: .init(name: "Alex Example", email: "alex@example.com", pairedBy: []), from: project)
        let entry = try MeetingsService.decode(DictionaryEntry.self,
                                               ["type": "fix", "value": "Atlass", "substitution": "Atlas", "level": "global"])
        model.removeEntry(entry)
        try await waitForSettingsCalls(["config.edit", "projects.unpair", "dictionary.remove"], model: model)
        let request = try XCTUnwrap(fake.received.first { $0["method"] as? String == "config.edit" })
        let params = try MeetingsService.decode(MeetingsAPI.ConfigEdit.Params.self, try XCTUnwrap(request["params"]))
        let change = try XCTUnwrap(params.edits.first)
        XCTAssertEqual(change.path, MeetingsCLI.jsonArgument(["projects", project, "match", "title", "words"]))
        XCTAssertEqual(change.value, .array(draft.titleWords.map(JSONValue.string)))
        XCTAssertNotNil(change.expect, "the atomic write keeps its optimistic concurrency expectation")
    }

    func testSettingsWriteNeverReplaysARefusalOrAnAmbiguousReply() async throws {
        try writeServiceEntry()
        let service = makeService()
        let model = settingsWithDeniedCommands(service)
        fake.answers["projects.add"] = ["error": ["code": 1100, "message": "changed", "data": ["code": "config-stale"]]]
        do {
            _ = try await model.writeLibrary(MeetingsAPI.ProjectsAdd.self, .init(name: "Harbor"), orRun: ["projects", "add", "Harbor"])
            XCTFail("the refusal must be retained")
        } catch let failure as MeetingsCLI.Failure {
            XCTAssertEqual(failure.code, "config-stale")
        }
        fake.answers["projects.add"] = ["result": ["invalid": true]]
        do {
            _ = try await model.writeLibrary(MeetingsAPI.ProjectsAdd.self, .init(name: "Harbor"), orRun: ["projects", "add", "Harbor"])
            XCTFail("an undecodable reply may follow a successful write")
        } catch let failure as MeetingsService.Unavailable {
            XCTAssertFalse(failure.safeToRetry)
        }
        XCTAssertEqual(commands.runs, [])
    }

    func testSettingsWriteFallsBackOnlyBeforeDispatchAndHonorsCancellation() async throws {
        try writeServiceEntry()
        let model = settingsWithDeniedCommands(makeService())
        fake.answers["projects.add"] = ["error": ["code": -32601, "message": "method unavailable"]]
        let args = ["projects", "add", "Harbor"]
        do {
            _ = try await model.writeLibrary(MeetingsAPI.ProjectsAdd.self, .init(name: "Harbor"), orRun: args)
            XCTFail("the injected command denies execution")
        } catch let failure as MeetingsCLI.Failure {
            XCTAssertEqual(failure.sentence, "Test command denied")
        }
        XCTAssertEqual(commands.runs, [args])
        let task = Task { @MainActor in
            withUnsafeCurrentTask { $0?.cancel() }
            return try await model.writeLibrary(MeetingsAPI.ProjectsAdd.self, .init(name: "Harbor"), orRun: args)
        }
        do { _ = try await task.value; XCTFail("cancelled writes must stop") }
        catch is CancellationError {}
        XCTAssertEqual(commands.runs, [args], "cancellation cannot reach compatibility execution")
    }
}

extension MeetingsServiceTests {
    func testLocalSpeakerDecisionPatchRefreshesSpeakersAndSkipsItsOwnEvent() async throws {
        try writeServiceEntry()
        let examples = try MeetingsFixture.examples()
        let example = try XCTUnwrap(examples.first {
            $0["method"] as? String == "decision.apply"
                && (($0["reply"] as? [String: Any])?["result"] as? [String: Any])?["rows"] != nil
        })
        var reply = try XCTUnwrap(example["reply"] as? [String: Any])
        reply["id"] = nil
        let result = try MeetingsService.decode(DecisionResult.self, try XCTUnwrap(reply["result"]))
        let entry = try XCTUnwrap(result.entry)
        let patch = try XCTUnwrap(result.rows)
        let row = try XCTUnwrap(patch.changes.first?.before)
        XCTAssertEqual(row.kind, "speaker-range")
        XCTAssertTrue(entry.changesTranscript)
        fake.answers["decision.apply"] = reply

        let recordObject = try XCTUnwrap((examples.first {
            $0["method"] as? String == "meeting.show"
        }?["reply"] as? [String: Any])?["result"])
        let speakersObject = try XCTUnwrap((examples.first {
            $0["method"] as? String == "meeting.speakers"
        }?["reply"] as? [String: Any])?["result"] as? [String: Any])
        let before = try MeetingsService.decode(MeetingsAPI.MeetingSpeakers.Result.self, speakersObject)
        var changed = speakersObject
        var speakers = try XCTUnwrap(changed["speakers"] as? [[String: Any]])
        XCTAssertFalse(speakers.isEmpty)
        try speakers.change(0) { $0["label"] = "Alex Example" }
        changed["speakers"] = speakers
        let after = try MeetingsService.decode(MeetingsAPI.MeetingSpeakers.Result.self, changed)
        XCTAssertNotEqual(before, after)
        fake.answers["meeting.speakers"] = ["result": speakersObject]

        let detail = MeetingDetailModel(id: patch.meeting, window: nil, service: makeService())
        defer { detail.cancelReads() }
        detail.settleDecisionRecord(try MeetingsService.decode(MeetingRecordView.self, recordObject))
        detail.rows = .loaded(.init(meeting: patch.meeting, rows: [row], hidden: patch.hidden.before))
        detail.readSpeakers(quiet: false)
        for _ in 0..<200 where detail.speakers.value != before { try await Task.sleep(for: .milliseconds(10)) }
        XCTAssertEqual(detail.speakers.value, before)
        let previousReads = fake.count("meeting.speakers")
        fake.answers["meeting.speakers"] = ["result": changed]
        // Keep the transcript unrequested and the model detached from any player: no audio, window or extra reads.
        detail.decide(row, .confirm([row.id]), askReach: false)
        for _ in 0..<200 {
            if !detail.busyItems.contains(row.id), detail.refreshedTokens.contains(entry.token), detail.speakers.value == after { break }
            try await Task.sleep(for: .milliseconds(10))
        }
        XCTAssertFalse(detail.busyItems.contains(row.id))
        XCTAssertTrue(detail.refreshedTokens.contains(entry.token))
        XCTAssertEqual(detail.rows.value?.rows.first?.status, "confirmed", "the response used the row patch")
        XCTAssertEqual(detail.speakers.value, after, "loaded speaker data must refresh even when the row patch succeeds")
        XCTAssertEqual(fake.count("meeting.speakers"), previousReads + 1)

        detail.receive(.decisionApplied(.init(meeting: patch.meeting, entry: entry)))
        await detail.eventRefresh?.value
        XCTAssertEqual(fake.count("meeting.speakers"), previousReads + 1, "the matching own event must not duplicate the refresh")
        XCTAssertEqual(fake.count("meeting.show"), 0, "the successful patch still avoids a full record read")
        XCTAssertEqual(fake.count("meeting.rows"), 0, "the successful patch still avoids a full rows read")
    }
}

extension MeetingsServiceTests {
    func testOnlyAQuestionOffersTheMatchedPersonAndTheLiteralAnswer() throws {
        try writeServiceEntry()
        let person = KnownPerson(id: "alice", name: "Alice Example", sources: [.meetings], rank: .present)
        let typed = "Example Alice"
        fake.answers[MeetingsAPI.PeopleKnown.name] = ["result": [
            "query": typed, "people": [try MeetingsService.paramsObject(person)], "sources": [], "total": 1,
        ] as [String: Any]]
        let service = makeService()
        defer { service.disconnect() }
        let detail = MeetingDetailModel(id: "practice", window: nil, service: service)
        let question = try JSONDecoder().decode(ReviewRow.self, from: Data(#"""
        {"id":"q1","label":"Q1","kind":"question","status":"suggested","what":"Who speaks?","parts":[],
         "choices":[{"value":"Alice Example","label":"Alice Example","role":"suggested","action":{"kind":"answer","answer":"Alice Example"}}],
         "edit":"answer","needs":"listen","sources":[],"target":{"kind":"item","id":"q1"}}
        """#.utf8))
        let answer = QuestionPersonPicker(row: question, detail: detail, name: .constant(typed), confirm: { _ in })
        let shown = try MeetingQuestionPicture.text(answer, name: "I2-question-typed", native: true)
        let words = shown.split { !$0.isLetter }.joined(separator: " ")
        XCTAssertTrue(words.contains("Use Alice Example"), shown)
        // Not the "Use" before the quotation mark: the reader takes that mark for a letter now and then ("UseiExample").
        XCTAssertTrue(words.contains("Example Alice as typed"), shown)
        XCTAssertFalse(words.contains("as new speaker"), shown)

        let contacts = PersonPicker(people: [person], query: .constant(typed), pick: { _ in }, addNew: { _ in })
        let contactText = try MeetingQuestionPicture.text(contacts, name: "I2-contacts-match", native: true)
        XCTAssertTrue(contactText.contains("Use Alice Example"), contactText)
        XCTAssertFalse(contactText.contains("as typed"), contactText)
        XCTAssertFalse(contactText.contains("as new speaker"), contactText)
    }

    /// F10, G-PPL-5: the Contacts view is a place of the window; the open meeting stays open for the way back.
    func testContactsIsAPlaceThatKeepsTheOpenMeeting() async throws {
        try writeServiceEntry()
        try libraryAnswers()
        fake.answers["people.known"] = ["result": ["query": "", "people": [], "total": 0, "sources": []] as [String: Any]]
        let service = makeService()
        defer { service.disconnect() }
        let suite = "meetings.contacts.tests.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let model = MeetingsWindowModel(defaults: defaults, service: service, loadDetail: { _ in })
        model.select("m1")
        model.go(.contacts)
        XCTAssertEqual(model.place, .contacts)
        XCTAssertEqual(model.selectedMeetingID, "m1")
        XCTAssertEqual(model.detail?.id, "m1")
        XCTAssertTrue(model.visibleMeetings.isEmpty)
        XCTAssertEqual(model.people.switches, PeopleSourceSwitches(), "no config read yet: both sources on")
        try await waitForContactsReads(model)
    }

    /// G-KEY-1 and the settings lane's keys: the timeline's zoom, Contacts and the settings panel are menu items, so
    /// they work wherever the keyboard is and the menu names them.
    func testTheViewMenuZoomsTheTimelineOpensContactsAndTogglesTheSettingsPanel() async throws {
        let suite = "meetings.contacts-menu.tests.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        try writeServiceEntry()
        try libraryAnswers()
        fake.answers["people.known"] = ["result": ["query": "", "people": [], "total": 0, "sources": []] as [String: Any]]
        let service = makeService()
        defer { service.disconnect() }
        let bar = MeetingsMenu.build(appName: "GenesisTools")
        func item(_ key: String, _ mask: NSEvent.ModifierFlags = .command) -> NSMenuItem? {
            bar.items.compactMap(\.submenu).flatMap(\.items).first {
                $0.keyEquivalent == key && $0.keyEquivalentModifierMask == mask
            }
        }
        XCTAssertEqual(item("3")?.title, "People")
        XCTAssertEqual(item("+")?.title, "Zoom In on the Timeline")
        XCTAssertEqual(item("-")?.title, "Zoom Out on the Timeline")
        XCTAssertEqual(item("0")?.title, "Fit the Clip")
        let panel = try XCTUnwrap(item("i", [.command, .option]))
        let model = MeetingsWindowModel(defaults: defaults, service: service, loadDetail: { _ in })
        model.remembersPanel = false
        MeetingsMenuTarget.shared.model = model
        defer { MeetingsMenuTarget.shared.model = nil }
        _ = MeetingsMenuTarget.shared.validateMenuItem(panel)
        XCTAssertEqual(panel.title, "Show Settings Panel")
        MeetingsMenuTarget.shared.toggleSidePanel(nil)
        XCTAssertTrue(model.sidePanelOpen)
        _ = MeetingsMenuTarget.shared.validateMenuItem(panel)
        XCTAssertEqual(panel.title, "Hide Settings Panel")
        MeetingsMenuTarget.shared.showContacts(nil)
        XCTAssertEqual(model.place, .contacts)
        MeetingsMenuTarget.shared.zoomOut(nil)
        XCTAssertEqual(model.player.timeline.zoom, .context, "⌘- zooms out; the sound is not touched (R4)")
        MeetingsMenuTarget.shared.fitClip(nil)
        XCTAssertEqual(model.player.timeline.zoom, .clip)
        try await waitForContactsReads(model)
    }

    private func waitForContactsReads(_ model: MeetingsWindowModel) async throws {
        for _ in 0..<150 where model.people.known.value == nil || model.settingsRaw == nil {
            try await Task.sleep(for: .milliseconds(10))
        }
        XCTAssertNotNil(model.people.known.value, "the people directory must load through the fixture")
        XCTAssertNotNil(model.settingsRaw, "the source switches must load through the fixture")
        XCTAssertGreaterThan(fake.count("people.known"), 0)
        XCTAssertGreaterThan(fake.count("config.read"), 0)
    }
}

extension MeetingsServiceTests {
    func testTwoVoicesShowsTheOriginalWordsWithTheTranscriptPaneClosed() throws {
        try writeServiceEntry()
        fake.answers["people.known"] = ["result": ["query": "", "people": [], "total": 0, "sources": []] as [String: Any]]
        let detail = MeetingDetailModel(id: Self.design, window: nil, service: makeService())
        let row = ReviewRow(id: "q1", label: "Q1", kind: "question", status: "suggested", confidence: nil,
                            priority: nil, what: "Who speaks?", parts: [], choices: [], edit: "answer",
                            needs: nil, sources: [], target: .item("q1"))
        let evidence = QuestionDetails(id: row.id, decidedLines: [.init(index: 0, startSec: 5, endSec: 8,
            speaker: "Speaker 1", text: "First original words")], impact: .init(lines: 1, words: 3, sameDoubtLines: 0),
            raisedLines: nil)
        detail.rows = .loaded(.init(meeting: detail.id, rows: [row], hidden: .init(lowPriority: 0, minPriority: 0),
                                    questionDetails: [evidence]))
        let words = try MeetingQuestionPicture.text(ListenVoicesEditor(row: row, detail: detail, close: {}),
                                                    name: "L10-source-words", native: true)
        XCTAssertTrue(words.contains("original words"), words)
        XCTAssertFalse(words.contains("No word boundary"), words)
        XCTAssertEqual(fake.count("meeting.transcript"), 0)
    }

    func testCanonicalVoiceScoresDecodeAndMarkOnlyTheirNamedTranscriptLine() throws {
        let voice = try MeetingsService.decode(MeetingRecordView.Evidence.Voice.Match.self,
            ["model": "fixture", "quality": "matched", "person": "Bob Example", "reason": "gate passed", "candidates": [["person": "Bob Example", "score": 0.8]]])
        XCTAssertEqual(voice.candidates.first?.score, 0.8)
        let scores = try MeetingQuestionPicture.text(ListenVoiceScores(match: voice), name: "L19-voice-scores", native: true)
        XCTAssertTrue(scores.contains("Bob Example"), scores)
        let item = try MeetingsService.decode(MeetingItem.self, ["id": "i1", "kind": "speaker-range", "status": "suggested", "speaker": "Bob Example", "fromSec": 0, "toSec": 0, "rules": ["voice-embedding"]])
        let entry = TranscriptLine(id: "voice-line", startSec: 0, speaker: "Bob Example", text: "A call sentence.")
        XCTAssertTrue(MeetingDetailModel.lineMarks(entries: [entry], hints: [], items: [item], comments: [])[entry.rowID]?.contains(.byVoice) == true)
    }

    func testListenPersonKeysIgnoreAccentsOrderAndAffiliation() {
        XCTAssertEqual(PeopleText.personKey("Éxample Alice (Engineering)"), PeopleText.personKey("alice example"))
    }

    func testLocalListenProbeConservesLinesAndDoesNotAskAlreadyQuestionedLines() {
        let entries = (0..<5).map { index in
            TranscriptLine(id: String(index), startSec: Double(index), speaker: "[Alice Example: 55 %]", text: "one two three four five",
                confidence: 0.55, suggestedSpeaker: "Alice Example", questioned: index == 0, guess: true, band: "guess")
        }
        XCTAssertEqual(ListenTranscriptQuality.probe(entries, percent: 50, minimumWords: 10), .init(applied: 5, guesses: 0, open: 0, questions: 0))
        XCTAssertEqual(ListenTranscriptQuality.probe(entries, percent: 70, minimumWords: 10), .init(applied: 0, guesses: 5, open: 5, questions: 1))
    }

    func testListenMetadataAndExplicitVoiceSegmentsRoundTrip() throws {
        let line = try MeetingsService.decode(TranscriptLine.self, ["startSec": 12, "speaker": "[Alice Example: 55 %]", "text": "A sentence.",
            "confidence": 0.55, "suggestedSpeaker": "Alice Example", "guess": true, "band": "guess"])
        XCTAssertEqual(line.suggestedSpeaker, "Alice Example")
        XCTAssertEqual(line.confidence, 0.55)
        XCTAssertEqual(line.guess, true)
        let action = DecisionAction.answer("i1", "Alice Example, then Bob Example", segments: [
            .init(fromWord: 0, speaker: "Alice Example"), .init(fromWord: 3, speaker: "Bob Example")])
        let encoded = try MeetingsService.paramsObject(action)
        let segments = try XCTUnwrap(encoded["segments"] as? [[String: Any]])
        XCTAssertEqual(segments.count, 2)
        XCTAssertEqual(try segments.required(1)["fromWord"] as? Int, 3)
        XCTAssertEqual(try segments.required(1)["speaker"] as? String, "Bob Example")
    }
}

/// A clock for call deadlines that moves only when a test advances it; due deadlines fire in order of their time.
final class ManualDeadlineClock: @unchecked Sendable {
    private let lock = NSLock()
    private var current: TimeInterval = 0
    private var timers: [(at: TimeInterval, fire: @Sendable () -> Void)] = []
    private var count = 0

    var now: TimeInterval { lock.withLock { current } }
    /// How many deadlines were armed so far.
    var armed: Int { lock.withLock { count } }

    var schedule: JSONRPCSocketClient.DeadlineScheduler {
        { [self] seconds, fire in lock.withLock { timers.append((current + seconds, fire)); count += 1 } }
    }

    func advance(by seconds: TimeInterval) {
        let due: [@Sendable () -> Void] = lock.withLock {
            current += seconds
            let ready = timers.filter { $0.at <= current }.sorted { $0.at < $1.at }
            timers.removeAll { $0.at <= current }
            return ready.map(\.fire)
        }
        for fire in due { fire() }
    }
}

// MARK: Every reply, the sheet of an assignment and the question after an answer

extension MeetingsServiceTests {
    /// Every method the window has a type for.
    private static let windowMethods: [any MeetingsServiceMethod.Type] = [
        MeetingsAPI.AcousticClip.self, MeetingsAPI.AcousticCollect.self, MeetingsAPI.AcousticInspect.self,
        MeetingsAPI.CommentList.self, MeetingsAPI.CommentRead.self, MeetingsAPI.CommentSend.self, MeetingsAPI.CommentStage.self,
        MeetingsAPI.CommentUnstage.self, MeetingsAPI.CommentWithdraw.self, MeetingsAPI.ConfigEdit.self,
        MeetingsAPI.ConfigRead.self, MeetingsAPI.ConfigSet.self, MeetingsAPI.ConfigShowRead.self, MeetingsAPI.ConfigUnset.self,
        MeetingsAPI.DecideRoomDevice.self, MeetingsAPI.DecisionApply.self, MeetingsAPI.DecisionPlan.self,
        MeetingsAPI.DecisionRevert.self, MeetingsAPI.DictionaryAdd.self, MeetingsAPI.DictionaryRemove.self,
        MeetingsAPI.DictionaryShowEntries.self, MeetingsAPI.DictionaryTest.self, MeetingsAPI.Hello.self,
        MeetingsAPI.JobsCancel.self, MeetingsAPI.JobsList.self, MeetingsAPI.JobsLog.self, MeetingsAPI.JobsSet.self,
        MeetingsAPI.JobsSettings.self, MeetingsAPI.JobsStart.self, MeetingsAPI.JournalRead.self, MeetingsAPI.List.self,
        MeetingsAPI.ListRecords.self, MeetingsAPI.ListenPrepare.self, MeetingsAPI.MeetingAudio.self,
        MeetingsAPI.MeetingLink.self, MeetingsAPI.MeetingMode.self, MeetingsAPI.MeetingPeopleEdit.self,
        MeetingsAPI.MeetingRows.self, MeetingsAPI.MeetingScreen.self, MeetingsAPI.MeetingSourcesNear.self,
        MeetingsAPI.MeetingSpeakers.self, MeetingsAPI.MeetingSuggest.self, MeetingsAPI.MeetingTimeline.self,
        MeetingsAPI.MeetingWaveform.self, MeetingsAPI.ModelsCall.self, MeetingsAPI.ModelsCalls.self, MeetingsAPI.ModelsSet.self,
        MeetingsAPI.ModelsSettings.self, MeetingsAPI.MomentClipCut.self, MeetingsAPI.MomentPlan.self,
        MeetingsAPI.MomentSave.self, MeetingsAPI.Overview.self, MeetingsAPI.PeopleAdd.self, MeetingsAPI.PeopleHide.self,
        MeetingsAPI.PeopleKnown.self, MeetingsAPI.PeopleMeetings.self, MeetingsAPI.PeopleMerge.self,
        MeetingsAPI.PeoplePlanMerge.self, MeetingsAPI.PeopleUnmerge.self, MeetingsAPI.PersonDecisionPlan.self,
        MeetingsAPI.ProjectsAdd.self, MeetingsAPI.ProjectsLabels.self, MeetingsAPI.ProjectsMeetingPeople.self,
        MeetingsAPI.ProjectsMode.self, MeetingsAPI.ProjectsPairFromMeetings.self, MeetingsAPI.ProjectsPreview.self,
        MeetingsAPI.ProjectsRemove.self, MeetingsAPI.ProjectsRename.self, MeetingsAPI.ProjectsRestore.self,
        MeetingsAPI.ProjectsSuggestions.self, MeetingsAPI.ProjectsUnpair.self, MeetingsAPI.Revisions.self,
        MeetingsAPI.QuestionsQueue.self,
        MeetingsAPI.RoomDevices.self, MeetingsAPI.RuleNames.self, MeetingsAPI.SeatsSuggest.self, MeetingsAPI.Show.self,
        MeetingsAPI.Sources.self, MeetingsAPI.SpeakerStatsRead.self, MeetingsAPI.Subscribe.self, MeetingsAPI.Summary.self,
        MeetingsAPI.SummaryMake.self, MeetingsAPI.SummaryPreviewed.self, MeetingsAPI.ThresholdPreview.self,
        MeetingsAPI.TonePresets.self, MeetingsAPI.TonePreview.self, MeetingsAPI.Transcript.self, MeetingsAPI.Voice.self,
        MeetingsAPI.VoiceCollect.self, MeetingsAPI.VoiceEnrol.self, MeetingsAPI.VoiceEnroll.self, MeetingsAPI.VoicePrepare.self,
        MeetingsAPI.VoiceScore.self, MeetingsAPI.VoicesApply.self, MeetingsAPI.VoicesJobs.self,
        MeetingsAPI.VoicesJobsCancel.self, MeetingsAPI.VoicesList.self, MeetingsAPI.VoicesMove.self,
        MeetingsAPI.VoicesPreview.self, MeetingsAPI.VoicesReject.self, MeetingsAPI.VoicesRemove.self,
        MeetingsAPI.VoicesRename.self, MeetingsAPI.VoicesSample.self, MeetingsAPI.VoicesUndo.self,
        MeetingsAPI.VoicesWorkers.self, MeetingsAPI.WordTimings.self,
    ]

    /// Methods for the terminal and agents. A method the service adds belongs into one of the two lists.
    private static let methodsWithoutAWindow: Set<String> = [
        "items.recheck", "items.undoRecheck", "jobs.show", "meeting.finish", "meeting.transcribe", "meeting.transcribe.preview",
        "meetings.search", "meetings.sources.check", "sourceAudio.apply", "sourceAudio.plan", "voice.backfill", "voices.apart",
        "voices.corrections", "voices.dedupe", "voices.quality", "voices.recheck", "voices.unknown", "voices.withdraw",
        "unsubscribe",
    ]

    /// nil when the type reads the reply, else why not.
    private static func refusal<M: MeetingsServiceMethod>(_ method: M.Type, _ result: Any) -> String? {
        do {
            _ = try MeetingsService.decode(M.Result.self, result)
            return nil
        } catch {
            return "\(M.self): \(error)"
        }
    }

    func testTheWindowDecodesEveryReplyTheServiceSends() throws {
        let hello = try MeetingsService.decode(MeetingsAPI.Hello.Result.self, try MeetingsFixture.helloResult())
        let known = Set(Self.windowMethods.map { $0.name })
        XCTAssertEqual(Set(hello.methods).subtracting(known), Self.methodsWithoutAWindow, "a method in neither list")
        XCTAssertEqual(known.subtracting(hello.methods).subtracting(["hello"]), [], "the service does not answer it")
        var replies = 0
        for example in try MeetingsFixture.examples() {
            guard let name = example["method"] as? String, let result = (example["reply"] as? [String: Any])?["result"] else { continue }
            // Two types can share a method: `meetings.list` answers with rows or with whole records, by its params.
            let refusals = Self.windowMethods.filter { $0.name == name }.map { Self.refusal($0, result) }
            guard !refusals.isEmpty else { continue }
            XCTAssertTrue(refusals.contains(nil), "\(name): \(example["note"] as? String ?? "") \(refusals.compactMap { $0 })")
            replies += 1
        }
        XCTAssertGreaterThan(replies, 100, "the fixture holds a reply for most methods")
    }

    /// A reply written after the window hung up. Without the flag on the listener the write ends the whole run with
    /// SIGPIPE, because the flag cannot be set on a socket whose other side is gone.
    func testAReplyToAWindowThatIsGoneDoesNotEndTheProcess() throws {
        for sent in 1...18 {
            let client = socket(AF_UNIX, SOCK_STREAM, 0)
            var address = sockaddr_un()
            address.sun_family = sa_family_t(AF_UNIX)
            withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: Array(fake.path.utf8)) }
            let joined = withUnsafePointer(to: &address) {
                $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(client, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) }
            }
            XCTAssertEqual(joined, 0)
            // A request, and gone before its answer: the fake still reads the line and writes the reply to nobody.
            let request = Array(#"{"jsonrpc":"2.0","id":1,"method":"hello"}"#.utf8) + [10]
            XCTAssertEqual(write(client, request, request.count), request.count)
            close(client)
            // Three at a time: the listener holds four that wait.
            guard sent % 3 == 0 else { continue }
            for _ in 0..<300 where fake.count("hello") < sent { usleep(10_000) }
            XCTAssertEqual(fake.count("hello"), sent, "every request was read, so every reply was written")
        }
        usleep(50_000)
    }

    /// One assignment gives the chosen stretch only. The other stretches of the voice wait in the sheet, unticked, and a
    /// person's earlier answer is named before anything is saved.
    func testAnAssignmentAsksAboutOtherStretchesAndGivesOnlyTheChosenOne() async throws {
        try writeServiceEntry()
        let stretches: [[String: Any]] = [
            ["label": "Speaker 2", "fromSec": 40, "toSec": 55, "lines": 3, "why": "present-set"],
            ["label": "Speaker 2", "fromSec": 90, "toSec": 131, "lines": 8, "why": "hint-range", "answered": 2],
        ]
        let warning = "Alice Example answered 00:12 as Robin Example"
        fake.answers["decision.plan"] = ["result": ["skipped": [] as [Any], "warnings": [warning],
                                                    "reach": ["items": [] as [Any], "dictionary": [] as [Any], "stretches": stretches]]]
        fake.answers["decision.apply"] = ["result": ["skipped": [["id": "i1", "reason": "practice"]]]]
        let service = makeService()
        defer { service.disconnect() }
        let suite = "meetings.assign.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let window = MeetingsWindowModel(defaults: defaults, service: service, loadDetail: { _ in })
        window.select(Self.design)
        let detail = try XCTUnwrap(window.detail)
        let stretch = DecisionAction.Stretch(label: "Speaker 2", fromSec: 9, toSec: 21.5)
        detail.startAssign(stretch, to: "Dana Example", email: nil)
        let pending = try await WindowWriteControls.until("the sheet") { window.people.pendingAssign }
        XCTAssertEqual(fake.count("decision.apply"), 0, "nothing is saved before the sheet is answered")
        XCTAssertEqual(pending.more.count, 2)
        XCTAssertEqual(pending.conflicts, [warning])

        XCTAssertEqual(AssignReachSheet.stretches(pending, chosen: []), [stretch], "the default button gives one stretch")
        XCTAssertEqual(AssignReachSheet.giveTitle(pending, chosen: 0), "Just this")
        let ticked = AssignReachSheet.stretches(pending, chosen: [try pending.more.required(1).id])
        XCTAssertEqual(ticked.map(\.fromSec), [9, 90])
        XCTAssertEqual(AssignReachSheet.giveTitle(pending, chosen: 1), "Give 2 stretches")
        let alone = PendingAssign(meeting: Self.design, person: "Dana Example", email: nil, stretch: stretch, more: [], conflicts: [warning])
        XCTAssertEqual(AssignReachSheet.giveTitle(alone, chosen: 0), "Give it anyway")

        let shown = try MeetingQuestionPicture.text(AssignReachSheet(pending: pending, window: window), name: "assign-sheet", native: true)
        for words in ["answered 00:12", "8 lines", "2 stretches", "Just this"] { XCTAssertTrue(shown.contains(words), shown) }
        let host = WindowWriteControls.host(AssignReachSheet(pending: pending, window: window), width: 420, height: 380)
        defer { host.orderOut(nil); host.close() }
        let button = try XCTUnwrap(try WindowWriteControls.picture(host, containing: "Just this", whole: true))
        try WindowWriteControls.click(button, in: host)
        let sent = try await WindowWriteControls.until("the save") {
            fake.received.first { $0["method"] as? String == "decision.apply" }?["params"] as? [String: Any]
        }
        let action = try MeetingsService.decode(DecisionAction.self, try XCTUnwrap(sent["action"]))
        XCTAssertEqual(action.stretches, [stretch])
        XCTAssertNil(window.people.pendingAssign, "the sheet closes")
    }

    /// The service saved a one-word name as a comment and asks who it is. The window asks it once, sends the picked
    /// choice's action whole, and "Keep it as a comment" sends nothing.
    func testAQuestionAfterASavedAnswerOffersItsChoicesAndSendsThePickedOne() async throws {
        try writeServiceEntry()
        let example = try XCTUnwrap(MeetingsFixture.examples().first {
            guard $0["method"] as? String == "decision.apply", let reply = $0["reply"] as? [String: Any],
                  let result = reply["result"] as? [String: Any] else { return false }
            return result["entry"] is [String: Any] && result["rows"] is [String: Any]
        })
        var result = try XCTUnwrap((example["reply"] as? [String: Any])?["result"] as? [String: Any])
        let plain = try MeetingsService.decode(DecisionResult.self, result)
        XCTAssertNil(plain.check, "most answers leave nothing to ask")
        let patch = try XCTUnwrap(plain.rows)
        let row = try XCTUnwrap(patch.changes.first?.before)
        let picked: [String: Any] = ["kind": "answer", "question": row.id, "answer": "Robin", "replaces": "t-1", "newPerson": true,
                                     "splitAtWords": [5], "learn": "none", "lookAlikes": "leave"]
        result["check"] = ["kind": "new-person", "message": "Add Robin as a new person? Nobody in this meeting has that name.",
                           "choices": [["label": "Add Robin as a new person", "action": picked], ["label": "Keep it as a comment"]]] as [String: Any]
        fake.answers["decision.apply"] = ["result": result]
        let service = makeService()
        defer { service.disconnect() }
        let detail = MeetingDetailModel(id: patch.meeting, window: nil, service: service)
        defer { detail.cancelReads() }
        detail.rows = .loaded(.init(meeting: patch.meeting, rows: [row], hidden: patch.hidden.before))
        detail.decide(row, .answer(row.id, "Robin"), askReach: false)
        let asked = try await WindowWriteControls.until("the question") {
            detail.notices.notices.first { $0.text.hasPrefix("Add Robin") }
        }
        XCTAssertEqual(asked.actions.map(\.label), ["Add Robin as a new person", "Keep it as a comment"])
        XCTAssertEqual(asked.lasting, .untilDismissed, "a question does not fade")
        let text = try MeetingQuestionPicture.text(
            NoticeStackView(detail.notices).frame(height: 260, alignment: .bottom), name: "answer-check", native: true)
        XCTAssertTrue(text.contains("Keep it as a comment"), text)

        let sends = fake.count("decision.apply")
        detail.notices.press(try asked.actions.required(1), of: asked.id)
        XCTAssertFalse(detail.notices.notices.contains { $0.id == asked.id })
        XCTAssertEqual(fake.count("decision.apply"), sends, "keeping the answer sends nothing")

        fake.answers["decision.apply"] = ["result": ["skipped": [] as [Any]]]
        let again = detail.notices.push(asked)
        detail.notices.press(try asked.actions.required(0), of: again)
        let sent = try await WindowWriteControls.until("the choice") {
            fake.received.filter { $0["method"] as? String == "decision.apply" }.dropFirst(sends).first?["params"] as? [String: Any]
        }
        XCTAssertEqual(try XCTUnwrap(sent["action"]) as? NSDictionary, picked as NSDictionary, "no member of the action is lost")
    }

    /// A page's rows write through `config.set` on their own path, and a row whose key has no default takes it out.
    func testTheSettingsRowsWriteAndResetTheirOwnPaths() async throws {
        try writeServiceEntry()
        fake.answers["config.read"] = ["result": ["path": "/fixture/config.json", "value": ["global": [:] as [String: Any]]] as [String: Any]]
        for method in ["config.set", "config.unset"] { fake.answers[method] = ["result": ["path": ["p"], "value": 1] as [String: Any]] }
        let service = makeService()
        defer { service.disconnect() }
        let model = settingsWithDeniedCommands(service)
        let raw = JSONValue.object([:])
        let files = MeetingsConfigCatalog.files(raw)
        model.change(try files.rows.required(1), .number(60))
        model.change(try files.rows.required(0), .text("mic"))
        let whole = try XCTUnwrap(MeetingsConfigCatalog.learning(raw.setting(["meetings", "voices", "wholeVoices"], to: .string("off"))).rows.last)
        model.change(whole, .text(""))
        func sent(_ method: String) -> [String: Any] {
            let params = fake.received.filter { $0["method"] as? String == method }.compactMap { $0["params"] as? [String: Any] }
            return Dictionary(params.compactMap { one in (one["path"] as? String).map { ($0, one["value"] ?? "") } }) { $1 }
        }
        _ = try await WindowWriteControls.until("three writes") { sent("config.set").count == 2 && sent("config.unset").count == 1 ? true : nil }
        func key(_ path: String) -> String { MeetingsCLI.jsonArgument(path.split(separator: ".").map(String.init)) }
        XCTAssertEqual(sent("config.set")[key("global.capture.pieceSec")] as? Int, 60)
        XCTAssertEqual(sent("config.set")[key("global.capture.recorders.native.audio.sources")] as? [String], ["mic"],
                       "a list, not the menu's word")
        XCTAssertEqual(Array(sent("config.unset").keys), [key("meetings.voices.wholeVoices")])
    }
}
