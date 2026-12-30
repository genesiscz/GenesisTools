import Foundation

struct LearnRequest: Equatable {
    var recording: String
    var name: String
    var language: VoicesState.Language
    /// As the person saw them: the service refuses more than that.
    var ways: [VoicesState.WayRow]
    var consent: VoiceConsent
}

enum VoiceConsent: String, CaseIterable, Identifiable {
    case own = "own-voice", written = "written-consent"

    var id: String { rawValue }
    var title: String {
        switch self {
        case .own: "This is my own voice"
        case .written: "Somebody else speaks, and I have the written consent"
        }
    }
}

/// The window's way to the `voices` area; a test and a picture pass a fake.
@MainActor
protocol VoicesClient {
    func state() async throws -> VoicesState
    func learn(_ request: LearnRequest) async throws -> LearnedVoices
    func stopLearning() async throws
    func sample(id: String, text: String?, language: VoicesState.Language) async throws -> VoiceSample
    /// Nil gives the profile the voice back that it had before.
    func use(_ id: String?, for app: String) async throws
    func forget(_ id: String) async throws
    func removeLearningFiles() async throws
    func set(_ service: VoicesState.Service, on: Bool) async throws
    /// Runs until the connection ends. `changed`: read the state again. `progress`: how far the voice is that is made now.
    func listen(changed: @escaping @MainActor () async -> Void, progress: @escaping @MainActor (VoicesState.Learning) -> Void) async
}

@MainActor
struct LiveVoicesClient: VoicesClient {
    var rpc: GenesisToolsRPC = .shared

    private struct Nothing: Decodable {}

    private func wire<Word: RawRepresentable>(_ word: String) throws -> Word where Word.RawValue == String {
        guard let known = Word(rawValue: word) else { throw AreaAnswer.Refusal(message: "This app does not know \"\(word)\". Install the current GenesisTools.") }
        return known
    }

    func state() async throws -> VoicesState { try AreaAnswer.value(await rpc.voices.state(VoicesStateParams())) }

    func learn(_ request: LearnRequest) async throws -> LearnedVoices {
        let ways = try request.ways.map { way in
            VoicesLearnParamsWaysItem(id: try wire(way.id.rawValue), loadsBytes: Int(way.missing?.bytes ?? 0), sendsTo: way.sendsTo)
        }
        return try AreaAnswer.value(await rpc.voices.learn(VoicesLearnParams(
            recording: request.recording, name: request.name, language: try wire(request.language.rawValue), ways: ways,
            consent: try wire(request.consent.rawValue))))
    }

    func stopLearning() async throws { let _: Nothing = try AreaAnswer.value(await rpc.voices.stopLearning(VoicesStopLearningParams())) }

    func sample(id: String, text: String?, language: VoicesState.Language) async throws -> VoiceSample {
        try AreaAnswer.value(await rpc.voices.sample(VoicesSampleParams(id: id, text: text, language: try wire(language.rawValue))))
    }

    func use(_ id: String?, for app: String) async throws {
        let _: Nothing = try AreaAnswer.value(await rpc.voices.useFor(VoicesUseForParams(app: app, id: id)))
    }

    func forget(_ id: String) async throws { let _: Nothing = try AreaAnswer.value(await rpc.voices.forget(VoicesForgetParams(id: id))) }

    func removeLearningFiles() async throws {
        let _: Nothing = try AreaAnswer.value(await rpc.voices.removeLearningFiles(VoicesRemoveLearningFilesParams()))
    }

    func set(_ service: VoicesState.Service, on: Bool) async throws {
        let _: Nothing = try AreaAnswer.value(await rpc.voices.setService(VoicesSetServiceParams(provider: try wire(service.provider), on: on)))
    }

    func listen(changed: @escaping @MainActor () async -> Void, progress: @escaping @MainActor (VoicesState.Learning) -> Void) async {
        async let changes: Void = hearChanges(changed)
        async let steps: Void = hearProgress(progress)
        _ = await (changes, steps)
    }

    private func hearChanges(_ changed: @MainActor () async -> Void) async {
        do { for try await _ in rpc.events.voicesChanged { await changed() } } catch { HubPerf.log("voices.changed ended: \(error.localizedDescription)") }
    }

    private func hearProgress(_ progress: @MainActor (VoicesState.Learning) -> Void) async {
        do {
            for try await event in rpc.events.voicesProgress {
                progress(.init(name: event.payload.name, words: event.payload.words, share: event.payload.share))
            }
        } catch { HubPerf.log("voices.progress ended: \(error.localizedDescription)") }
    }
}
