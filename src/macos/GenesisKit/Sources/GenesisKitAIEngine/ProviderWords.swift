import Foundation

/// What the sentences of a provider say about the app that asks. Each has a value that fits any app, and an app gives
/// its own, as it gives its name to `ServerClient`.
public struct ProviderWords: Sendable, Equatable {
    /// Where a person enters a key, as it reads after "under".
    public var settings: String
    /// What no service gets without a yes of the person, as it reads after "has no access to".
    public var content: String
    /// For the model of macOS: one word of a source, the words of a question, and the wish to see a source. A small
    /// model answers differently with other words, so an app sets all three with care.
    public var sourceWord: String
    public var askedWords: String
    public var wantsToSee: String
    /// What the choice without a model says of itself.
    public var lineSummary: String

    public init(settings: String = "the settings of the app", content: String = "your data",
                sourceWord: String = "One single word that a source holds",
                askedWords: String = "Names and nouns that must stand in a source",
                wantsToSee: String = "True when the person wants to see a source or a picture",
                lineSummary: String = String(localized: "No model. It shows the line of a source that fits best, word for word, in every language. It cannot write a sentence of its own.")) {
        self.settings = settings
        self.content = content
        self.sourceWord = sourceWord
        self.askedWords = askedWords
        self.wantsToSee = wantsToSee
        self.lineSummary = lineSummary
    }
}
