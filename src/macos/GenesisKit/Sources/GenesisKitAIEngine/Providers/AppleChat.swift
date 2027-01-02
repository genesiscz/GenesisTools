// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/AssistantParts/Sources/AssistantEngineParts/Providers/AppleChat.swift at 2027-01-02T01:14:03+01:00 at commit hash fcebc443bb5992b55a4bf1b0c9b43ab433b175b8
#if canImport(FoundationModels)
import Foundation
import FoundationModels
import GenesisKitAIBorder

/// A conversation with the model of macOS. It is small, so the engine asks it for one thing at a time: what a
/// question means, then the sentences. Each is a session of its own, and guided generation gives both a form that the
/// model cannot leave.
@available(macOS 26, *)
extension AppleProvider: ChatProvider {
    public func plan(_ request: Released<ChatRequest>) async throws -> ChatPlan {
        let request = request.value
        let session = LanguageModelSession(instructions: request.system)
        do {
            let answer = try await session.respond(to: Self.body(request), schema: try Self.planSchema(words),
                                                   options: GenerationOptions(temperature: 0, maximumResponseTokens: 220))
            return Self.plan(answer.content, asked: request.question)
        } catch {
            throw Self.known(error)
        }
    }

    public func chat(_ request: Released<ChatRequest>,
                     run: @escaping @Sendable (ToolCall) async throws -> Released<ToolResult>)
        -> AsyncThrowingStream<ChatEvent, any Error> {
        let request = request.value
        return AsyncThrowingStream { continuation in
            let task = Task.detached {
                do {
                    let session = LanguageModelSession(instructions: request.system)
                    var written = ""
                    func give(_ text: String) {
                        // A snapshot holds everything so far.
                        guard text.count > written.count, text.hasPrefix(written) else { return }
                        continuation.yield(.text(String(text.dropFirst(written.count))))
                        written = text
                    }
                    if let lines = request.lines {
                        let stream = session.streamResponse(
                            to: Self.body(request), schema: try Self.lineSchema(lines, called: request.blockName),
                            options: GenerationOptions(temperature: 0, maximumResponseTokens: 120 * lines.most + 80))
                        var last: GeneratedContent?
                        for try await snapshot in stream {
                            last = snapshot.content
                            give(Self.text(snapshot.content, lines, called: request.blockName, isComplete: false))
                        }
                        if let last { give(Self.text(last, lines, called: request.blockName, isComplete: true)) }
                    } else {
                        let stream = session.streamResponse(
                            to: Self.body(request), options: GenerationOptions(temperature: 0, maximumResponseTokens: 600))
                        for try await snapshot in stream { give(snapshot.content) }
                    }
                    continuation.finish()
                } catch {
                    continuation.finish(throwing: Self.known(error))
                }
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }

    static func body(_ request: ChatRequest) -> String {
        var parts = request.history.map { "Earlier question: \($0.question)\nYour earlier answer: \($0.answer)" }
        let blocks = request.blockName.many.prefix(1).uppercased() + request.blockName.many.dropFirst()
        if !request.found.isEmpty { parts.append("\(blocks):\n" + request.found) }
        parts.append("Question: \(request.question)")
        return parts.joined(separator: "\n\n")
    }

    // MARK: - What a question means

    public func otherWords(_ request: Released<ChatRequest>) async throws -> [String] {
        let session = LanguageModelSession(instructions: request.value.system)
        let words = DynamicGenerationSchema(name: "Words", properties: [
            .init(name: "words", description: self.words.sourceWord,
                  schema: DynamicGenerationSchema(arrayOf: DynamicGenerationSchema(type: String.self), minimumElements: 4, maximumElements: 6)),
        ])
        do {
            let answer = try await session.respond(to: request.value.question, schema: try GenerationSchema(root: words, dependencies: []),
                                                   options: GenerationOptions(temperature: 0, maximumResponseTokens: 80))
            return try answer.content.value([String].self, forProperty: "words")
        } catch {
            throw Self.known(error)
        }
    }

    private static func planSchema(_ said: ProviderWords) throws -> GenerationSchema {
        let plan = DynamicGenerationSchema(name: "Plan", properties: [
            .init(name: "question", description: "The question in English, clear without the chat",
                  schema: DynamicGenerationSchema(type: String.self)),
            .init(name: "kind", description: "What the question needs",
                  schema: DynamicGenerationSchema(name: "Kind", anyOf: ChatPlan.Kind.allCases.map(\.rawValue))),
            .init(name: "words", description: said.askedWords,
                  schema: DynamicGenerationSchema(arrayOf: DynamicGenerationSchema(type: String.self),
                                                  minimumElements: 0, maximumElements: 5)),
            .init(name: "shows", description: said.wantsToSee,
                  schema: DynamicGenerationSchema(type: Bool.self)),
        ])
        return try GenerationSchema(root: plan, dependencies: [])
    }

    private static func plan(_ content: GeneratedContent, asked: String) -> ChatPlan {
        let kind = (try? content.value(String.self, forProperty: "kind")).flatMap(ChatPlan.Kind.init)
        let question = (try? content.value(String.self, forProperty: "question")) ?? ""
        return ChatPlan(kind: kind ?? .history, question: question.isEmpty ? asked : question,
                        words: (try? content.value([String].self, forProperty: "words")) ?? [],
                        shows: (try? content.value(Bool.self, forProperty: "shows")) ?? false)
    }

    // MARK: - Statements with their sources

    private static func lineSchema(_ lines: SmallReading.Lines, called block: WordPair) throws -> GenerationSchema {
        let line = DynamicGenerationSchema(name: "Statement", properties: [
            .init(name: "text", description: "One short sentence. Amounts stand as digits. No numbers in brackets",
                  schema: DynamicGenerationSchema(type: String.self)),
            .init(name: block.many, description: "The numbers of the \(block.many) that say it",
                  schema: DynamicGenerationSchema(
                    arrayOf: DynamicGenerationSchema(type: Int.self, guides: [
                        .range((lines.numbers.min() ?? 1)...(lines.numbers.max() ?? 1))]),
                    minimumElements: 0, maximumElements: 3)),
        ])
        let answer = DynamicGenerationSchema(name: "Answer", properties: [
            .init(name: "statements", schema: DynamicGenerationSchema(
                arrayOf: DynamicGenerationSchema(referenceTo: "Statement"), minimumElements: 1, maximumElements: lines.most)),
        ])
        return try GenerationSchema(root: answer, dependencies: [line])
    }

    /// The numbers of a statement are written when the next one began, because they come after its text.
    private static func text(_ content: GeneratedContent, _ lines: SmallReading.Lines, called block: WordPair, isComplete: Bool)
        -> String {
        let statements = (try? content.value([GeneratedContent].self, forProperty: "statements")) ?? []
        var text = ""
        for (index, statement) in statements.enumerated() {
            var words = ((try? statement.value(String.self, forProperty: "text")) ?? "")
                .split(whereSeparator: \.isNewline).joined(separator: " ")
            guard let first = words.first else { break }
            words = first.uppercased() + words.dropFirst()
            // The same statement once more says nothing.
            if index > 0, isComplete || index < statements.count - 1, text.contains(words) { continue }
            if index > 0 { text += lines.isList ? (index == 1 ? "\n\n- " : "\n- ") : " " }
            let isLast = index == statements.count - 1
            guard isComplete || !isLast else {
                // Its last sign stands behind the numbers, so it waits for them.
                return text + (words.last.map { ".!?".contains($0) } == true ? String(words.dropLast()) : words)
            }
            let notes = ((try? statement.value([Int].self, forProperty: block.many)) ?? []).filter(lines.numbers.contains)
            var seen = Set<Int>()
            let numbers = notes.filter { seen.insert($0).inserted }
            // "… the plan [2]."
            let isEnded = words.last.map { ".!?".contains($0) } == true
            let end = isEnded ? String(words.last!) : lines.isList && index > 0 ? "" : "."
            text += (isEnded ? String(words.dropLast()) : words)
                + (numbers.isEmpty ? "" : " [" + numbers.map(String.init).joined(separator: ", ") + "]") + end
        }
        return text
    }

    /// What the engine must tell apart from a failure.
    private static func known(_ error: any Error) -> any Error {
        // The error type of macOS 27 is in the SDK of Xcode 27 and later.
        #if compiler(>=6.4)
        if #available(macOS 27, *), let error = error as? LanguageModelError, case .contextSizeExceeded = error {
            return ChatContextExceeded()
        }
        #endif
        if case .exceededContextWindowSize? = error as? LanguageModelSession.GenerationError {
            return ChatContextExceeded()
        }
        return error
    }
}
#endif
