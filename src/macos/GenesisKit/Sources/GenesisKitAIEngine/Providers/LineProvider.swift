// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/AssistantParts/Sources/AssistantEngineParts/Providers/LineProvider.swift at 2027-01-02T01:14:03+01:00 at commit hash fcebc443bb5992b55a4bf1b0c9b43ab433b175b8
import Foundation
import GenesisKitAIBorder

/// No model at all: the line of a source that fits the question best, word for word, and beside it the line with the
/// amount or the date when the question asks for one. It invents nothing and answers in every language, so it also
/// answers when the chosen model cannot.
public struct LineProvider: AnswerProvider {
    public static let about = ProviderAbout(
        id: "line", name: String(localized: "The recorded line"),
        summary: ProviderWords().lineSummary,
        place: .thisMac, writes: .quotes)

    private let summary: String

    public init(values: [String: String] = [:], server: ServerClient) { summary = server.words.lineSummary }

    public var about: ProviderAbout {
        ProviderAbout(id: Self.about.id, name: Self.about.name, summary: summary, place: .thisMac, writes: .quotes)
    }

    /// It has no fields.
    public func filled(with values: [String: String]) -> Self { self }

    public func recipient() throws(ProviderProblem) -> Receiver { .thisMac }

    public func traits() async throws(ProviderProblem) -> ModelTraits {
        ModelTraits(languages: nil, contextTokens: 1_000_000)
    }

    public func write(_ prompt: Released<ModelPrompt>) -> AsyncThrowingStream<ModelReply, any Error> {
        let reply = Self.reply(to: prompt.value.question, from: prompt.value.items)
        return AsyncThrowingStream { continuation in
            continuation.yield(reply)
            continuation.finish()
        }
    }

    static func reply(to question: String, from items: [PromptItem]) -> ModelReply {
        let asked = SubjectWords.of(question).map { String(WordRules.fold($0).prefix(4)) }
        let cue = cue(of: question)
        func score(_ text: String) -> Int {
            let words = text.split { !$0.isLetter && !$0.isNumber }.map { WordRules.fold(String($0)) }
            return asked.count { beginning in words.contains { $0.hasPrefix(beginning) } }
        }
        func hasCue(_ line: String) -> Bool {
            cue.map { line.range(of: $0, options: [.regularExpression, .caseInsensitive]) != nil } ?? false
        }
        // The sources come best first, so a later one wins only when a line of it fits better.
        var best: (moment: Int, lines: [String], line: Int, value: Int)?
        for (moment, item) in items.enumerated() {
            let lines = pieces(item.quote)
            guard !lines.isEmpty, score(item.title + " " + item.quote) > 0
            else { continue }
            let scores = lines.map(score)
            // At the same fit, the line that holds what is asked for.
            let line = lines.indices.max {
                (scores[$0], hasCue(lines[$0]) ? 1 : 0, -$0) < (scores[$1], hasCue(lines[$1]) ? 1 : 0, -$1)
            } ?? 0
            let value = scores[line] * 2 + (hasCue(lines[line]) || lines.contains(where: hasCue) ? 1 : 0)
            if value > (best?.value ?? -1) { best = (moment, lines, line, value) }
        }
        guard let best else { return ModelReply(found: false, lines: []) }
        var chosen = [best.line]
        if cue != nil, !hasCue(best.lines[best.line]),
           let other = best.lines.indices.filter({ hasCue(best.lines[$0]) })
               .min(by: { abs($0 - best.line) < abs($1 - best.line) }) {
            chosen.append(other)
        }
        return ModelReply(found: true, lines: chosen.sorted().map {
            ModelLine(text: best.lines[$0], items: [best.moment + 1])
        })
    }

    /// The lines of an excerpt, and the sentences of a long line, without the marks of a cut.
    private static func pieces(_ excerpt: String) -> [String] {
        excerpt.split(whereSeparator: \.isNewline)
            .flatMap { Sentences.split(String($0)) }
            .map { $0.trimmingCharacters(in: CharacterSet(charactersIn: "… ")) }
            .filter { !$0.isEmpty }
    }

    /// What the asked value looks like, in Czech and English.
    private static func cue(of question: String) -> String? {
        let question = WordRules.fold(question)
        func asks(_ pattern: String) -> Bool { question.range(of: pattern, options: .regularExpression) != nil }
        if asks(#"\bv kolik|\bkdy\b|\bwhen\b|what time|due|splat"#) {
            return #"\d{1,2}:\d{2}|\d{1,2}\.\s?\d{1,2}\.|\d{1,2}\.?\s?(ledna|února|března|dubna|května|června|července|srpna|září|října|listopadu|prosince|january|february|march|april|may|june|july|august|september|october|november|december)|pondělí|úterý|středa|čtvrtek|pátek|sobota|neděle|monday|tuesday|wednesday|thursday|friday|saturday|sunday"#
        }
        if asks(#"\bkolik|\bcena|stoj|how much|cost|price|total|ucet|amount"#) {
            return #"\d[\d .,  ]*\s?(kč|czk|eur|€|usd|\$|korun|kg\b|g\b|ks\b|hodin)|total|celkem|úhrad"#
        }
        if asks(#"telefon|phone|cislo"#) { return #"\+?\d[\d ]{7,}"# }
        return nil
    }
}
