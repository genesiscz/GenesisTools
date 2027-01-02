import Foundation

struct LearnRequest: Equatable {
    var recording: String
    var name: String
    var language: VoicesState.Language
    /// As the person saw them: the service refuses more than that.
    var ways: [VoicesState.WayRow]
    var consent: VoiceConsent
    /// The library id, when the recording is one of the library.
    var from: String? = nil
    /// This window recorded it.
    var isFromMicrophone = false
    /// He read the sentences that the window shows.
    var readAloud = false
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
    /// `meetings`: also the people of meetings, which takes time.
    func state(meetings: Bool) async throws -> VoicesState
    func collectFromMeetings(language: VoicesState.Language) async throws -> CollectedRecording
    func removeRecording(_ id: String) async throws
    func learn(_ request: LearnRequest) async throws -> LearnedVoices
    /// Ends the voice that is being made, or the part that is being loaded.
    func stop() async throws
    func sample(id: String, text: String?, language: VoicesState.Language) async throws -> VoiceSample
    /// What the voice can be asked for in its text.
    func cues(of voice: VoicesState.Voice) async throws -> [SpeechCue]
    /// Nil gives the profile the voice back that it had before.
    func use(_ id: String?, for app: String) async throws
    func forget(_ id: String) async throws
    /// As the person saw it: the service refuses to load more than that.
    func load(_ part: VoicesState.Model.Part, of model: VoicesState.Model) async throws
    func remove(_ part: VoicesState.Model.Part, of model: VoicesState.Model) async throws
    /// Speaks with a part that is a choice, or without it.
    func choose(_ part: VoicesState.Model.Part, of model: VoicesState.Model, on: Bool) async throws
    func set(_ service: VoicesState.Service, on: Bool) async throws
    /// What has to be asked before these ways get the recording. Nothing is sent.
    func sendQuestions(for request: LearnRequest) async throws -> [SendQuestion]
    /// The same for a copy on a rented GPU.
    func sendQuestions(voice id: String) async throws -> [SendQuestion]
    /// The press of a person: the service refuses an agent.
    func allowSend(_ question: SendQuestion) async throws
    func takeBack(_ send: VoicesState.Send, subject: String, id: String) async throws
    func gpuCopyPlan(_ id: String) async throws -> GpuCopyPlan
    /// A person pressed it after he read where the voice goes.
    func copyToGpu(_ id: String, name: String, sendsTo: String) async throws -> LearnedVoices.Made
    /// Without `wake` a sleeping GPU is not asked anything.
    func playRented(_ id: String, wake: Bool, text: String?, language: VoicesState.Language) async throws -> RentedPlay
    func stopRented() async throws
    /// Runs until the connection ends.
    func listen(_ hears: VoicesNews) async
}

/// What the service says by itself.
@MainActor
struct VoicesNews {
    /// Read the state again.
    var changed: () async -> Void
    /// How far the voice is that is made now.
    var learning: (VoicesState.Learning) -> Void
    /// How far the part is that is loaded now.
    var loading: (VoicesState.Loading) -> Void
    /// How far the rented GPU is that starts now.
    var waking: (VoicesState.Learning) -> Void
}

@MainActor
struct LiveVoicesClient: VoicesClient {
    var rpc: GenesisToolsRPC = .shared

    private struct Nothing: Decodable {}

    private func wire<Word: RawRepresentable>(_ word: String) throws -> Word where Word.RawValue == String {
        guard let known = Word(rawValue: word) else { throw AreaAnswer.Refusal(message: "This app does not know \"\(word)\". Install the current GenesisTools.") }
        return known
    }

    func state(meetings: Bool) async throws -> VoicesState {
        try AreaAnswer.value(await rpc.voices.state(VoicesStateParams(meetings: meetings)))
    }

    func collectFromMeetings(language: VoicesState.Language) async throws -> CollectedRecording {
        try AreaAnswer.value(await rpc.voices.collectFromMeetings(VoicesCollectFromMeetingsParams(language: try wire(language.rawValue))))
    }

    func removeRecording(_ id: String) async throws {
        let _: Nothing = try AreaAnswer.value(await rpc.voices.removeRecording(VoicesRemoveRecordingParams(id: id)))
    }

    func learn(_ request: LearnRequest) async throws -> LearnedVoices {
        let ways = try request.ways.map { way in
            VoicesLearnParamsWaysItem(id: try wire(way.id.rawValue), loadsBytes: Int(way.missing?.bytes ?? 0), sendsTo: way.sendsTo)
        }
        return try AreaAnswer.value(await rpc.voices.learn(VoicesLearnParams(
            recording: request.recording, name: request.name, language: try wire(request.language.rawValue), ways: ways,
            consent: try wire(request.consent.rawValue), from: request.from,
            source: request.isFromMicrophone ? try wire("microphone") : nil, readAloud: request.readAloud ? true : nil)))
    }

    func stop() async throws { let _: Nothing = try AreaAnswer.value(await rpc.voices.stop(VoicesStopParams())) }

    func sample(id: String, text: String?, language: VoicesState.Language) async throws -> VoiceSample {
        try AreaAnswer.value(await rpc.voices.sample(VoicesSampleParams(id: id, text: text, language: try wire(language.rawValue))))
    }

    func cues(of voice: VoicesState.Voice) async throws -> [SpeechCue] {
        try await SpeechCue.performed(by: voice.provider, model: voice.model, rpc: rpc)
    }

    func use(_ id: String?, for app: String) async throws {
        let _: Nothing = try AreaAnswer.value(await rpc.voices.useFor(VoicesUseForParams(app: app, id: id)))
    }

    func forget(_ id: String) async throws { let _: Nothing = try AreaAnswer.value(await rpc.voices.forget(VoicesForgetParams(id: id))) }

    func load(_ part: VoicesState.Model.Part, of model: VoicesState.Model) async throws {
        let _: Nothing = try AreaAnswer.value(await rpc.voices.loadPart(VoicesLoadPartParams(
            model: model.id, part: part.id, loadsBytes: Int(part.missing?.bytes ?? 0))))
    }

    func remove(_ part: VoicesState.Model.Part, of model: VoicesState.Model) async throws {
        let _: Nothing = try AreaAnswer.value(await rpc.voices.removePart(VoicesRemovePartParams(model: model.id, part: part.id)))
    }

    func choose(_ part: VoicesState.Model.Part, of model: VoicesState.Model, on: Bool) async throws {
        let _: Nothing = try AreaAnswer.value(await rpc.voices.usePart(VoicesUsePartParams(model: model.id, part: part.id, on: on)))
    }

    func set(_ service: VoicesState.Service, on: Bool) async throws {
        let _: Nothing = try AreaAnswer.value(await rpc.voices.setService(VoicesSetServiceParams(provider: try wire(service.provider), on: on)))
    }

    private struct Questions: Decodable { let questions: [SendQuestion] }

    func sendQuestions(for request: LearnRequest) async throws -> [SendQuestion] {
        let ways: [VoicesSendQuestionsParamsWaysItem] = try request.ways.map { try wire($0.id.rawValue) }
        let answer: Questions = try AreaAnswer.value(await rpc.voices.sendQuestions(VoicesSendQuestionsParams(
            recording: request.recording, from: request.from, ways: ways)))
        return answer.questions
    }

    func sendQuestions(voice id: String) async throws -> [SendQuestion] {
        let answer: Questions = try AreaAnswer.value(await rpc.voices.sendQuestions(VoicesSendQuestionsParams(voice: id)))
        return answer.questions
    }

    func allowSend(_ question: SendQuestion) async throws {
        let _: Nothing = try AreaAnswer.value(await rpc.voices.allowSend(VoicesAllowSendParams(
            subject: try wire(question.subject), id: question.id, site: question.site, accountId: question.accountId)))
    }

    func takeBack(_ send: VoicesState.Send, subject: String, id: String) async throws {
        let _: Nothing = try AreaAnswer.value(await rpc.voices.takeBackSend(VoicesTakeBackSendParams(
            subject: try wire(subject), id: id, site: send.site, accountId: send.accountId)))
    }

    func gpuCopyPlan(_ id: String) async throws -> GpuCopyPlan {
        try AreaAnswer.value(await rpc.voices.gpuCopyPlan(VoicesGpuCopyPlanParams(id: id)))
    }

    func copyToGpu(_ id: String, name: String, sendsTo: String) async throws -> LearnedVoices.Made {
        try AreaAnswer.value(await rpc.voices.copyToGpu(VoicesCopyToGpuParams(id: id, name: name, sendsTo: sendsTo)))
    }

    func playRented(_ id: String, wake: Bool, text: String?, language: VoicesState.Language) async throws -> RentedPlay {
        try AreaAnswer.value(await rpc.voices.playRented(VoicesPlayRentedParams(id: id, wake: wake, text: text, language: try wire(language.rawValue))))
    }

    func stopRented() async throws { let _: Nothing = try AreaAnswer.value(await rpc.voices.stopRented(VoicesStopRentedParams())) }

    func listen(_ hears: VoicesNews) async {
        async let changes: Void = hearChanges(hears.changed)
        async let steps: Void = hearProgress(hears.learning)
        async let loads: Void = hearLoading(hears.loading)
        async let wakes: Void = hearWaking(hears.waking)
        _ = await (changes, steps, loads, wakes)
    }

    private func hearWaking(_ waking: @MainActor (VoicesState.Learning) -> Void) async {
        do {
            for try await event in rpc.events.voicesWaking {
                waking(.init(name: event.payload.name, words: event.payload.words, share: event.payload.share))
            }
        } catch { HubPerf.log("voices.waking ended: \(error.localizedDescription)") }
    }

    private func hearLoading(_ loading: @MainActor (VoicesState.Loading) -> Void) async {
        do {
            for try await event in rpc.events.voicesLoading {
                let now = event.payload
                loading(.init(model: now.model, part: now.part, title: now.title, words: now.words, share: now.share))
            }
        } catch { HubPerf.log("voices.loading ended: \(error.localizedDescription)") }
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
