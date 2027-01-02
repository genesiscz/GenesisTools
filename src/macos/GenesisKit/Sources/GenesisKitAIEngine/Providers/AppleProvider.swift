// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/AssistantParts/Sources/AssistantEngineParts/Providers/AppleProvider.swift at 2027-01-02T01:14:03+01:00 at commit hash fcebc443bb5992b55a4bf1b0c9b43ab433b175b8
#if canImport(FoundationModels)
import Foundation
import FoundationModels
import GenesisKitAIBorder

/// The model of macOS, which runs on this Mac. For a single answer it has no tools: it gets the question
/// and the sources that were found. In a chat it says what a question means and writes the sentences, and the app reads
/// its sources between the two. A session lives for one question.
///
/// This is never `PrivateCloudComputeLanguageModel`, which runs on Apple's servers. That one would be a provider
/// of its own.
@available(macOS 26, *)
public struct AppleProvider: AnswerProvider {
    public static let about = ProviderAbout(
        id: "apple", name: String(localized: "Apple Intelligence"),
        summary: String(localized: "The model that comes with macOS. It writes a few short sentences. It does not know every language, for example not Czech."),
        place: .thisMac)

    let words: ProviderWords

    public init(values: [String: String] = [:], server: ServerClient) {
        words = server.words
    }

    public var about: ProviderAbout { Self.about }

    /// It has no fields.
    public func filled(with values: [String: String]) -> Self { self }

    public func recipient() throws(ProviderProblem) -> Receiver { .thisMac }

    public func traits() async throws(ProviderProblem) -> ModelTraits {
        let model = SystemLanguageModel.default
        switch model.availability {
        case .available: break
        case .unavailable(.appleIntelligenceNotEnabled):
            throw ProviderProblem(words: String(localized: "Apple Intelligence is turned off."))
        case .unavailable(.modelNotReady):
            throw ProviderProblem(words: String(localized: "The Mac's model is not ready yet."))
        case .unavailable:
            throw ProviderProblem(words: String(localized: "This Mac has no model that can answer."))
        }
        return ModelTraits(languages: Set(model.supportedLanguages.compactMap { $0.languageCode?.identifier }),
                           contextTokens: model.contextSize, isSmall: true)
    }

    public func write(_ prompt: Released<ModelPrompt>) -> AsyncThrowingStream<ModelReply, any Error> {
        let instructions = prompt.value.instructions, body = prompt.value.body
        let moments = max(prompt.value.numbered, 1)
        let kind = prompt.value.kind, most = prompt.value.mostLines, name = prompt.value.sourceName
        return AsyncThrowingStream { continuation in
            let task = Task.detached {
                do {
                    let session = LanguageModelSession(instructions: instructions)
                    let stream = session.streamResponse(
                        to: body, schema: try Self.schema(moments: moments, called: name, kind: kind, most: most),
                        options: GenerationOptions(temperature: 0, maximumResponseTokens: kind == .answer ? 500 : 700))
                    for try await snapshot in stream {
                        continuation.yield(Self.reply(snapshot.content, called: name))
                    }
                    continuation.finish()
                } catch {
                    continuation.finish(throwing: error)
                }
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }

    /// Guided generation: the reply can only have this form, and a source can only be one that exists.
    /// A group of a day has the same form as a sentence: words, and the numbers they stand for.
    private static func schema(moments: Int, called name: WordPair, kind: ModelPrompt.Kind, most: Int) throws -> GenerationSchema {
        let isHeadings = kind == .headings, isLines = kind == .lines
        let sentence = DynamicGenerationSchema(name: "Sentence", properties: [
            .init(name: "text", description: isHeadings ? "The name of the group: at most five words that say what the person was doing"
                    : isLines ? "One line, as the instructions ask for it"
                    : "One short sentence that states one fact from the \(name.many)",
                  schema: DynamicGenerationSchema(type: String.self)),
            .init(name: name.many, description: isHeadings ? "The numbers of the lines of this group"
                    : "The numbers of the \(name.many) that state this fact",
                  schema: DynamicGenerationSchema(arrayOf: DynamicGenerationSchema(type: Int.self,
                                                                                   guides: [.range(1...moments)]),
                                                  minimumElements: isHeadings ? 1 : 0,
                                                  maximumElements: isHeadings ? moments : 4)),
        ])
        let answer = DynamicGenerationSchema(name: "Answer", properties: [
            .init(name: "found", description: "True only when the \(name.many) answer the question",
                  schema: DynamicGenerationSchema(type: Bool.self)),
            .init(name: "sentences", description: isHeadings ? "The groups" : isLines ? "The lines, in order"
                    : "The answer. Empty when found is false",
                  schema: DynamicGenerationSchema(arrayOf: DynamicGenerationSchema(referenceTo: "Sentence"),
                                                  minimumElements: isHeadings ? min(2, moments) : 0,
                                                  maximumElements: most)),
        ])
        return try GenerationSchema(root: answer, dependencies: [sentence])
    }

    private static func reply(_ content: GeneratedContent, called name: WordPair) -> ModelReply {
        let found = try? content.value(Bool.self, forProperty: "found")
        let sentences = (try? content.value([GeneratedContent].self, forProperty: "sentences")) ?? []
        return ModelReply(found: found, lines: sentences.map {
            ModelLine(text: (try? $0.value(String.self, forProperty: "text")) ?? "",
                      items: (try? $0.value([Int].self, forProperty: name.many)) ?? [])
        })
    }
}
#endif
