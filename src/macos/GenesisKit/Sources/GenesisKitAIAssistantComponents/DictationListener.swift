// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/Voice/DictationListener.swift at 2027-01-02T03:27:14+01:00 at commit hash af6c73dd48881611d4ebba8326acf015ec7c7246
//
//  DictationListener.swift
//
//  The microphone as the dictation sees it, behind a protocol: the app opens it and runs the speech models. Nothing that
//  comes from the microphone is stored or sent.
//

/// What the model of one language has heard so far.
public nonisolated struct DictationReading: Equatable, Sendable {
    public var language: String
    public var text: String

    public init(language: String, text: String) {
        self.language = language
        self.text = text
    }
}

/// An error that it throws says in `errorDescription` what the person reads.
@MainActor public protocol DictationListening: AnyObject {
    /// Asks for the microphone when it was never asked.
    func allowed() async -> Bool
    /// Opens the microphone. Each element is everything heard so far, one reading for each language. It ends after
    /// `stop`.
    func start() async throws -> AsyncStream<[DictationReading]>
    /// Closes the microphone. The last words still come.
    func stop() async
    /// Closes it and drops what was heard.
    func cancel()
    /// How loud the microphone hears now, from 0 to 1.
    var level: Double { get }
}

extension DictationListening {
    public var level: Double { 0 }
}
