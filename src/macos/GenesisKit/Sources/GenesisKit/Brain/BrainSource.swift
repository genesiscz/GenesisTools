import Foundation
import GenesisKitBase

/// One passage of an answer to a question, with the place it comes from.
public struct BrainPassage: Decodable, Equatable, Sendable, Identifiable {
    public var n: Int
    public var source: String
    public var title: String
    public var text: String
    public var by: String?
    public var at: String?
    public var project: String?
    public var url: String?
    public var command: String?
    /// Other people can have written it.
    public var outside: Bool
    public var id: Int { n }

    public init(n: Int, source: String, title: String, text: String, by: String? = nil, at: String? = nil,
                project: String? = nil, url: String? = nil, command: String? = nil, outside: Bool = false) {
        self.n = n; self.source = source; self.title = title; self.text = text; self.by = by; self.at = at
        self.project = project; self.url = url; self.command = command; self.outside = outside
    }
}

/// What one place did for a question: searched, or why not.
public struct BrainSearched: Decodable, Equatable, Sendable, Identifiable {
    public var id: String
    public var label: String
    public var state: String
    public var found: Int
    public var note: String
    public init(id: String, label: String, state: String, found: Int, note: String) {
        self.id = id; self.label = label; self.state = state; self.found = found; self.note = note
    }
}

public struct BrainAnswers: Decodable, Equatable, Sendable {
    public var question: String
    public var passages: [BrainPassage]
    public var sources: [BrainSearched]
    public var weak: Bool
    public init(question: String, passages: [BrainPassage], sources: [BrainSearched] = [], weak: Bool = false) {
        self.question = question; self.passages = passages; self.sources = sources; self.weak = weak
    }
}

/// The answer a model wrote from the passages; `text` is nil when it had none that they carry.
public struct BrainWritten: Decodable, Equatable, Sendable {
    public var text: String?
    public var enough: Bool
    public var by: String?
    public var note: String?
    /// Says how many sources no model may read, when the answer left some out.
    public var closed: String?
    public init(text: String?, enough: Bool = true, by: String? = nil, note: String? = nil, closed: String? = nil) {
        self.text = text; self.enough = enough; self.by = by; self.note = note; self.closed = closed
    }
}

/// One place a question reads, and what the owner opened.
public struct BrainSourceRow: Decodable, Equatable, Sendable, Identifiable {
    public var id: String
    public var label: String
    public var reads: String
    public var on: Bool
    public var models: Bool
    public init(id: String, label: String, reads: String, on: Bool, models: Bool) {
        self.id = id; self.label = label; self.reads = reads; self.on = on; self.models = models
    }
}

public struct BrainNote: Decodable, Equatable, Sendable, Identifiable {
    public var name: String
    public var path: String
    public var text: String
    public var id: String { path }
    public init(name: String, path: String, text: String) { self.name = name; self.path = path; self.text = text }
}

public struct BrainNotes: Decodable, Equatable, Sendable {
    public var folder: String?
    public var notes: [BrainNote]
    /// Notes that still hold their first text.
    public var empty: [String]
    /// Notes that did not fit.
    public var left: [String]
    /// The owner turned his notes off.
    public var off: Bool?
    public init(folder: String?, notes: [BrainNote], empty: [String] = [], left: [String] = [], off: Bool? = nil) {
        self.folder = folder; self.notes = notes; self.empty = empty; self.left = left; self.off = off
    }
}

/// A call that did nothing, with the reason in words and what helps.
public struct BrainError: LocalizedError, Equatable, Sendable {
    public var message: String
    public var fix: String?
    public init(_ message: String, fix: String? = nil) { self.message = message; self.fix = fix }
    public var errorDescription: String? { fix.map { "\(message) \($0)" } ?? message }
}

/// Where the Ask page reads and writes. Tests give a fake; the app gives LiveBrainSource. The tool decides what is
/// read, by whom and with which account.
@MainActor
public protocol BrainSource: AnyObject {
    func ask(_ question: String) async throws -> BrainAnswers
    func answer(_ question: String) async throws -> (found: BrainAnswers, written: BrainWritten)
    func notes() async throws -> BrainNotes
    func sources() async throws -> [BrainSourceRow]
    /// Turns one source on or off, or lets a model read it; only what is not nil changes.
    func use(_ source: String, on: Bool?, models: Bool?) async throws -> BrainSourceRow
    /// Makes the folder with the four notes.
    func start() async throws
}

/// The `brain` area through the generated client.
@MainActor
public final class LiveBrainSource: BrainSource {
    private let rpc: GenesisToolsRPC

    public init(rpc: GenesisToolsRPC? = nil) {
        self.rpc = rpc ?? .shared
    }

    public func ask(_ question: String) async throws -> BrainAnswers {
        try Self.read(await rpc.brain.ask(BrainAskParams(question: question)))
    }

    public func answer(_ question: String) async throws -> (found: BrainAnswers, written: BrainWritten) {
        struct Both: Decodable { var found: BrainAnswers; var answer: BrainWritten }
        let both: Both = try Self.read(await rpc.brain.answer(BrainAnswerParams(question: question)))
        return (both.found, both.answer)
    }

    public func notes() async throws -> BrainNotes {
        try Self.read(await rpc.brain.notes(BrainNotesParams()))
    }

    public func sources() async throws -> [BrainSourceRow] {
        try Self.read(await rpc.brain.sources(BrainSourcesParams()))
    }

    public func use(_ source: String, on: Bool?, models: Bool?) async throws -> BrainSourceRow {
        guard let known = BrainUseParamsSource(rawValue: source) else {
            throw BrainError("This build does not know the source \(source).")
        }
        return try Self.read(await rpc.brain.use(BrainUseParams(source: known, on: on, models: models)))
    }

    public func start() async throws {
        struct Made: Decodable { var folder: String }
        let _: Made = try Self.read(await rpc.brain.start(BrainStartParams()))
    }

    private struct Outcome<D: Decodable>: Decodable {
        struct Reply: Decodable { var ok: Bool; var data: D?; var error: String?; var fix: String? }
        struct Skipped: Decodable { var reason: String }
        var value: Reply?
        var skipped: [Skipped]?
    }

    /// An action outcome around the tool's reply, read into the page's own models.
    nonisolated static func read<D: Decodable, E: Encodable>(_ result: E) throws -> D {
        let outcome = try JSONDecoder().decode(Outcome<D>.self, from: JSONEncoder().encode(result))
        guard let reply = outcome.value else {
            throw BrainError(outcome.skipped?.first?.reason ?? "The brain service could not answer")
        }
        guard reply.ok, let data = reply.data else {
            throw BrainError(reply.error ?? "The brain refused the call", fix: reply.fix)
        }
        return data
    }
}
