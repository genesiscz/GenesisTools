// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/AssistantParts/Sources/AssistantBorder/ToolTypes.swift at 2027-01-02T02:45:06+01:00 at commit hash 5636863b38e45c89878b67c92a80507c651f2b4c
import Foundation

// A tool as every service can be told of it.

/// A tool in a form that every service can be told: a flat list of parameters.
public struct ToolSpec: Sendable, Equatable {
    public struct Parameter: Sendable, Equatable {
        public enum Kind: Sendable, Equatable { case text, number(ClosedRange<Int>) }
        public var name: String
        /// For the model.
        public var words: String
        public var kind: Kind
        public var isRequired: Bool

        public init(_ name: String, _ words: String, _ kind: Kind = .text, isRequired: Bool = false) {
            self.name = name
            self.words = words
            self.kind = kind
            self.isRequired = isRequired
        }
    }

    public var name: String
    public var words: String
    public var parameters: [Parameter]

    public init(name: String, words: String, parameters: [Parameter]) {
        self.name = name
        self.words = words
        self.parameters = parameters
    }

    /// The words of the tool and of each parameter. A name is never covered, because a call names it.
    public func covered(by cover: (String) -> String) -> ToolSpec {
        var tool = self
        tool.words = cover(words)
        tool.parameters = parameters.map {
            var parameter = $0
            parameter.words = cover($0.words)
            return parameter
        }
        return tool
    }

    /// What is counted of a tool: the choices of a parameter. No kind of parameter has a list of choices here yet.
    public var bytes: Int { 0 }
}

public struct ToolCall: Sendable, Equatable {
    /// As the service gave it. A provider whose service has none makes one up.
    public var id: String
    public var name: String
    /// As the model wrote them. The engine checks them, a provider passes them on also when they are wrong.
    public var arguments: [String: JSONValue]

    public init(id: String, name: String, arguments: [String: JSONValue]) {
        self.id = id
        self.name = name
        self.arguments = arguments
    }
}

/// What a tool found, for the model.
public struct ToolOutput: Sendable, Equatable {
    public var text: String
    /// Everything that the text was made from, in the order of the numbers in it. Empty only when it tells of nothing
    /// that can be erased. There is no default: a tool has to say it.
    public var items: [SourceItem]
    /// Sums and spans that code counted from `items`. They are no sources.
    public var totals: [SourceItem]
    /// The text may not leave this Mac, also when no item says so.
    public var staysHere: Bool
    /// The text was made from these too and gives no number of them, such as the longest window of a sum. An answer goes with
    /// them as with `items`, and the step does not name them.
    public var behind: [SourceItem] = []

    public init(text: String, items: [SourceItem], totals: [SourceItem] = [], staysHere: Bool = false) {
        self.text = text
        self.items = items
        self.totals = totals
        self.staysHere = staysHere
    }
}

/// The call was wrong. The model reads the sentence and can try again. A model outside this Mac reads it too when the plug-in
/// may leave, so it names no thing that stays here.
public struct WrongCall: Error, Sendable, Equatable {
    public let words: String
    public init(_ words: String) { self.words = words }
}

/// Something that a model may ask for. It only reads. What acts is a command.
///
/// What a plug-in is asked runs as its own code: `find`, `candidates`, `items` and `existing` of a `SourceGiving`, `answer`,
/// `run` of a tool, and the calls of its memory. The types do not stop this code from sending something by itself. Who adds a
/// plug-in reads these calls. Text of the chat has to go through the door first: `turn.earlier()`.
public protocol AssistantTool: Sendable {
    var spec: ToolSpec { get }
    /// The title of the step: while it runs, and when it is done.
    func title(of call: ToolCall, isDone: Bool) -> String
    func run(_ call: ToolCall, in turn: any ChatTurn) async throws -> ToolOutput
}
/// The result of a call on its way to the model. The engine makes it, so that the plug-in stands in it. Nil is for words
/// of the engine itself, such as "A card is shown".
public struct ToolResult: RecordedContent, Equatable {
    public var call: ToolCall
    /// For the model, with numbered sources. A wrong call gets one sentence that says what was wrong.
    public var text: String
    public var isError: Bool
    public var origins: Set<PluginID>
    public var sources: Set<SourceRef>
    public var staysHere: Bool
    public package(set) var chat: ChatID?
    public package(set) var model: String?
    /// As in `ChatRequest`.
    package var handed: [SourceItem] = []
    /// Words that stay and that no source names are in the result.
    package var staysOtherwise = false

    public var pieces: [ReleasePiece] { handed.map(Handover.piece).filter { text.contains($0.text) } }
    public var staysFor: Set<SourceRef>? {
        guard staysHere else { return [] }
        let stays = Set(handed.filter(\.staysHere).map(\.ref))
        return staysOtherwise || stays.isEmpty ? nil : stays
    }

    public init(call: ToolCall, output: ToolOutput, of plugin: PluginID?, isError: Bool = false) {
        self.call = call
        text = output.text
        self.isError = isError
        origins = plugin.map { [$0] } ?? []
        sources = Set((output.items + output.behind).map(\.ref))
        staysHere = output.staysHere || (output.items + output.behind + output.totals).contains(where: \.staysHere)
    }

    public var tool: String { "chat." + call.name }
    public var bytes: Int { text.utf8.count }

    public func covered(by cover: (String) -> String) -> ToolResult {
        var result = self
        result.text = cover(text)
        result.handed = handed.map { $0.covered(by: cover) }
        return result
    }
}
