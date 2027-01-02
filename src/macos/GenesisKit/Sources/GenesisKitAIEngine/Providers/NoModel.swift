import GenesisKitAIBorder

/// Stands in an app that gave no model. It is never offered, and a question to it ends with the words of the app.
struct NoModel: AnswerProvider {
    let words: String

    var about: ProviderAbout { ProviderAbout(id: "none", name: "No model", place: .thisMac) }
    func filled(with values: [String: String]) -> Self { self }
    func recipient() throws(ProviderProblem) -> Receiver { .thisMac }
    func traits() async throws(ProviderProblem) -> ModelTraits { throw ProviderProblem.unsent(words) }
    func write(_ prompt: Released<ModelPrompt>) -> AsyncThrowingStream<ModelReply, any Error> {
        AsyncThrowingStream { $0.finish(throwing: ProviderProblem.unsent(words)) }
    }
    func isOffered() -> Bool { false }
}
