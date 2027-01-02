// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/Voice/ChatDictation.swift at 2027-01-02T03:27:14+01:00 at commit hash af6c73dd48881611d4ebba8326acf015ec7c7246
//
//  ChatDictation.swift
//
//  Press, speak, and the words stand in the field. The press ends it, or two seconds without new words, or the
//  release of the shortcut that was held.
//

import AppKit
import Combine

@MainActor public final class ChatDictation: ObservableObject {
    public enum Phase: Equatable, Sendable { case idle, starting, listening, writing }

    public struct Problem: Equatable, Sendable {
        public var text: String
        public var opensSettings = false

        public init(text: String, opensSettings: Bool = false) {
            self.text = text
            self.opensSettings = opensSettings
        }
    }

    /// The language of the reading to keep. `previous` is the one that was kept the time before.
    public typealias Pick = @MainActor (_ readings: [DictationReading], _ previous: String?) async -> String?

    public nonisolated static let silence: TimeInterval = 2
    /// A microphone that hears nothing closes by itself.
    public nonisolated static let nothing: TimeInterval = 10
    /// A shortcut held this long records until it is released.
    public nonisolated static let held: TimeInterval = 0.4

    /// The language of the longest reading.
    public nonisolated static func longest(of readings: [DictationReading]) -> String? {
        readings.max { $0.text.count < $1.text.count }?.language
    }

    /// The name that the app has in the system settings.
    public nonisolated static var bundleName: String {
        Bundle.main.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String
            ?? Bundle.main.object(forInfoDictionaryKey: "CFBundleName") as? String ?? ProcessInfo.processInfo.processName
    }

    @Published public private(set) var phase = Phase.idle
    /// What was heard so far.
    @Published public private(set) var preview = ""
    @Published public private(set) var problem: Problem?
    /// Something else holds the microphone, so nothing can be dictated.
    @Published public private(set) var isBusy = false

    /// The field that takes the words at its cursor.
    public weak var field: ChatTextView?
    /// Without a field the words go to the end of the draft.
    public var append: (String) -> Void = { _ in }

    private let listener: any DictationListening
    /// So long without new words ends it.
    private let pause: TimeInterval
    private let pick: Pick
    private let microphoneIsBusy: @MainActor () -> Bool
    /// What the person reads while it is busy.
    public let busyWords: String
    private let appName: String
    private let clock: () -> TimeInterval
    private var readings: [DictationReading] = []
    private var previous: String?
    private var changed: TimeInterval = 0
    /// Nil when the shortcut is not down.
    private var downSince: TimeInterval?
    /// Asked to end while it was starting.
    private var endsAtStart = false
    private var reading: Task<Void, Never>?
    private var ticker: Task<Void, Never>?
    private var opening: Task<Void, Never>?
    private var session = 0

    public init(listener: any DictationListening, silence: TimeInterval = ChatDictation.silence,
                pick: @escaping Pick = { readings, _ in ChatDictation.longest(of: readings) },
                isMicrophoneBusy: @escaping @MainActor () -> Bool = { false },
                busyWords: String = String(localized: "The microphone is busy."),
                appName: String = ChatDictation.bundleName,
                clock: @escaping () -> TimeInterval = { ProcessInfo.processInfo.systemUptime }) {
        self.listener = listener
        self.pause = silence
        self.pick = pick
        self.microphoneIsBusy = isMicrophoneBusy
        self.busyWords = busyWords
        self.appName = appName
        self.clock = clock
    }

    public var isActive: Bool { phase != .idle }

    public func refresh() {
        let busy = microphoneIsBusy()
        if busy != isBusy { isBusy = busy }
    }

    public func dismissProblem() { problem = nil }

    /// The button, and a short press of the shortcut.
    public func press() {
        switch phase {
        case .idle: begin()
        case .starting: endsAtStart = true
        case .listening: finish()
        case .writing: break
        }
    }

    public func shortcutDown() {
        guard downSince == nil else { return }
        if isActive { return press() }
        downSince = clock()
        begin()
    }

    /// A shortcut that was held ends with its release. One that was only pressed goes on.
    public func shortcutReleased() {
        guard let since = downSince else { return }
        downSince = nil
        if clock() - since >= Self.held { press() }
    }

    private func begin() {
        problem = nil
        refresh()
        guard !isBusy else {
            problem = Problem(text: busyWords)
            return
        }
        phase = .starting
        preview = ""
        readings = []
        endsAtStart = false
        session += 1
        let token = session
        opening = Task { [weak self] in await self?.open(token) }
    }

    private func open(_ token: Int) async {
        guard await listener.allowed() else {
            guard token == session else { return }
            return fail(Problem(
                text: String(localized: "\(appName) may not use the microphone. Allow it in System Settings, Privacy & Security, Microphone."),
                opensSettings: true))
        }
        guard token == session else { return }
        let stream: AsyncStream<[DictationReading]>
        do {
            stream = try await listener.start()
        } catch {
            guard token == session else { return }
            return fail(Problem(text: Self.words(for: error)))
        }
        // Cancelled while the model loaded.
        guard token == session else { return listener.cancel() }
        phase = .listening
        changed = clock()
        AccessibilityNotification.Announcement(String(localized: "Listening.")).post()
        reading = Task { [weak self] in
            for await next in stream {
                guard let self, token == session else { return }
                take(next)
            }
        }
        ticker = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(200))
                guard let self, token == session else { return }
                check()
            }
        }
        if endsAtStart { finish() }
    }

    private func take(_ next: [DictationReading]) {
        guard next != readings else { return }
        readings = next
        changed = clock()
        preview = next.map { $0.text.trimmingCharacters(in: .whitespacesAndNewlines) }
            .max { $0.count < $1.count } ?? ""
    }

    /// Ends by itself after a silence, and when something else takes the microphone.
    public func check() {
        guard phase == .listening else { return }
        refresh()
        if isBusy {
            cancel()
            problem = Problem(text: busyWords)
        } else if downSince == nil, clock() - changed >= (preview.isEmpty ? Self.nothing : pause) {
            finish()
        }
    }

    private func finish() {
        guard phase == .listening else { return }
        phase = .writing
        ticker?.cancel()
        downSince = nil
        let token = session
        opening = Task { [weak self] in await self?.write(token) }
    }

    private func write(_ token: Int) async {
        await listener.stop()
        await reading?.value
        guard token == session else { return }
        let heard = readings.compactMap { one -> DictationReading? in
            let text = one.text.trimmingCharacters(in: .whitespacesAndNewlines)
            return text.isEmpty ? nil : DictationReading(language: one.language, text: text)
        }
        let chosen = heard.isEmpty ? nil : await pick(heard, previous)
        guard token == session else { return }
        phase = .idle
        preview = ""
        guard let chosen, let words = heard.first(where: { $0.language == chosen })?.text else {
            problem = Problem(text: String(localized: "I heard no words."))
            return
        }
        previous = chosen
        if let field { field.dictate(words) } else { append(words) }
    }

    /// Escape, and a chat that goes away. False: there was nothing to end.
    @discardableResult
    public func cancel() -> Bool {
        guard isActive else { return false }
        session += 1
        ticker?.cancel()
        reading?.cancel()
        listener.cancel()
        phase = .idle
        preview = ""
        downSince = nil
        return true
    }

    private func fail(_ problem: Problem) {
        phase = .idle
        downSince = nil
        self.problem = problem
        AccessibilityNotification.Announcement(problem.text).post()
    }

    public static func words(for error: any Error) -> String {
        (error as? any LocalizedError)?.errorDescription
            ?? String(localized: "The microphone could not be opened: \(error.localizedDescription)")
    }

    /// Returns when the start or the writing that runs is done. For the tests.
    public func settled() async {
        await opening?.value
    }
}

extension ChatTextView {
    /// The words go where the cursor is, with the spaces that they need. One Command-Z takes them back.
    func dictate(_ words: String) {
        let text = string as NSString
        let range = selectedRange()
        let before = range.location > 0 ? text.substring(with: NSRange(location: range.location - 1, length: 1)) : ""
        let end = range.location + range.length
        let after = end < text.length ? text.substring(with: NSRange(location: end, length: 1)) : ""
        var spaced = words
        if let one = before.first, !one.isWhitespace { spaced = " " + spaced }
        if let one = after.first, !one.isWhitespace, !one.isPunctuation { spaced += " " }
        breakUndoCoalescing()
        insertText(spaced, replacementRange: range)
        breakUndoCoalescing()
    }
}

extension ChatDictation {
    /// What the field of a question reads and does.
    public var fieldVoice: ChatFieldVoice {
        ChatFieldVoice(hasField: { self.field != nil }, take: { self.field = $0 },
                       shortcut: { $0 ? self.shortcutDown() : self.shortcutReleased() })
    }
}
