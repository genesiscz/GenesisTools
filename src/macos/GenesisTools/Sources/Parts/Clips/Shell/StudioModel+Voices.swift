import Foundation

/// The voices of this Mac that a video can speak with, and the load of a model that is not here yet. A load is asked for
/// with its size, runs as a job of the service, and goes on when the person leaves the video.
extension StudioModel {
    /// What the line under the voice says.
    enum VoiceLine: Equatable {
        /// A voice of the system: for a try only.
        case tryOnly(String)
        case missing(model: String, size: String, failure: ClipsFailure?)
        /// Nobody knows whether the voice can speak, because the list did not come.
        case unread(ClipsFailure)
        /// The share is nil until the job says how far it is.
        case loading(model: String, share: Double?)
        /// What a post says about this voice.
        case note(String)
        /// The voice of the video cannot speak on this Mac.
        case unusable(String)
        case making(name: String)
        /// A new voice that nothing speaks with yet.
        case made(name: String)
        case notMade(ClipsFailure)
    }

    var voiceChoice: ClipsStudio.VoiceChoice? {
        guard let voice = studio?.video.series.voice else { return nil }
        return voiceChoices.first { $0.names(voice) }
    }

    /// The sentences cannot be spoken before the model of their voice is on this Mac.
    var voiceNeedsLoad: Bool { voiceChoice?.missing != nil && speechWaits }

    /// A sentence that is not spoken yet waits for the voice. What is spoken already needs no voice any more.
    private var speechWaits: Bool { studio?.needs.contains { $0.waitsForModel == true } == true }

    /// Why nothing can be made with this voice, for the large key.
    var voiceStops: String? { voiceNeedsLoad ? "Load the voice first. The key is beside its size." : speechWaits ? studio?.voiceProblem : nil }

    private func key(_ choice: ClipsStudio.VoiceChoice) -> String { "\(choice.voice.provider)/\(choice.voice.model)" }

    var voiceLine: VoiceLine? { newVoiceLine ?? chosenVoiceLine }

    /// The voice of the video has to be loaded, and the line above is about a new voice: the key of the load has a line of its own.
    var loadLine: VoiceLine? {
        guard newVoiceLine != nil else { return nil }
        switch chosenVoiceLine {
        case .missing, .loading: return chosenVoiceLine
        default: return nil
        }
    }

    /// A voice that is being made, is ready, or was not made.
    private var newVoiceLine: VoiceLine? {
        guard let voice = studio?.video.series.voice else { return nil }
        if let making = learningName { return .making(name: making) }
        if let made = ownMade, !made.names(voice) { return .made(name: ownName(made)) }
        if let ownFailure, ownDraft == nil { return .notMade(ownFailure) }
        return nil
    }

    /// The voice of the video.
    private var chosenVoiceLine: VoiceLine? {
        guard let voice = studio?.video.series.voice else { return nil }
        if let problem = studio?.voiceProblem { return .unusable(problem) }
        if voice.isOfThisMac { return .tryOnly("\(voice.short) is a voice of this Mac, for a try only. A post with it is stopped.") }
        guard let choice = voiceChoice else { return voicesFailure.map { .unread($0) } }
        if let missing = choice.missing {
            if let job = voiceLoads[key(choice)] { return .loading(model: missing.model, share: job.progress) }
            if voiceAsked == key(choice) { return .loading(model: missing.model, share: nil) }
            return .missing(model: missing.model, size: missing.size, failure: voiceFailure)
        }
        return choice.note.map { .note($0) }
    }

    /// "Alice, ZONOS3-Mini" is Alice.
    private func ownName(_ choice: ClipsStudio.VoiceChoice) -> String { choice.title.components(separatedBy: ", ").dropLast().joined(separator: ", ") }

    /// The job of the load that is on the line, so that "Stop" can end it.
    var voiceJob: ClipsJob? { voiceChoice.flatMap { voiceLoads[key($0)] }.flatMap { $0.isOpen ? $0 : nil } }

    func readVoices() async {
        guard can(ClipsAPI.StudioVoiceList.name), let id = openId else { return }
        let span = HubPerf.begin("clips.studio.voices", language, awaits: true)
        defer { span.end() }
        do {
            let voices = try await backend.call(ClipsAPI.StudioVoiceList.self, .init(language: language)).voices
            guard id == openId else { return }
            (voiceChoices, voicesFailure) = (voices, nil)
        } catch {
            guard id == openId else { return }
            voicesFailure = ClipsService.failure(error, of: ClipsAPI.StudioVoiceList.name)
            return
        }
        if canLearnVoices, ownWays.isEmpty { await readOwnVoice() }
        // A window that opens while a model loads or a voice is made shows how far it is.
        guard canLearnVoices || voiceChoices.contains(where: { $0.missing != nil }), can(ClipsAPI.Jobs.name) else { return }
        do {
            for job in try await backend.call(ClipsAPI.Jobs.self, .init()).jobs where job.isOpen {
                if job.kind == "voice.learn" { ownJob = job }
                if job.kind == "voice.load", let url = job.target.url { voiceLoads[url] = job }
            }
        } catch where id == openId {
            // The key stays: a load that runs already answers it with its own job.
            voiceFailure = ClipsService.failure(error, of: ClipsAPI.Jobs.name)
        } catch {}
    }

    func readVoicesAgain() {
        HubMainBusy.measure("clips.studio.readVoices")
        Task { await readVoices() }
    }

    /// Only the key beside the size calls this.
    func loadVoice() {
        guard let choice = voiceChoice, choice.missing != nil, voiceAsked == nil, voiceJob == nil, can(ClipsAPI.StudioLoadVoice.name) else { return }
        let asked = key(choice)
        (voiceAsked, voiceFailure) = (asked, nil)
        HubMainBusy.measure("clips.studio.loadVoice")
        Task {
            do {
                let span = HubPerf.begin("clips.studio.loadVoice", asked, awaits: true)
                defer { span.end() }
                let id = try await backend.call(ClipsAPI.StudioLoadVoice.self, .init(provider: choice.voice.provider, model: choice.voice.model)).jobId
                // The job may have said something already, and it may have ended.
                if voiceAsked == asked, voiceLoads[asked] == nil, !ended.contains(id) {
                    voiceLoads[asked] = ClipsJob(id: id, kind: "voice.load", label: "", progress: nil, state: .queued, message: nil,
                                                 target: .init(vodId: nil, clipId: nil, url: asked), result: nil)
                }
            } catch {
                voiceFailure = ClipsService.failure(error, of: ClipsAPI.StudioLoadVoice.name)
            }
            voiceAsked = nil
        }
    }

    func stopVoice() {
        guard let job = voiceJob else { return }
        HubMainBusy.measure("clips.studio.stopVoice")
        Task {
            do { _ = try await backend.call(ClipsAPI.CancelJob.self, .init(jobId: job.id)) } catch { say(error, of: ClipsAPI.CancelJob.name) }
        }
    }

    func heardVoice(_ job: ClipsJob) {
        guard let url = job.target.url else { return }
        voiceAsked = nil
        voiceLoads[url] = job
        guard !job.isOpen else { return }
        ended.insert(job.id)
        if job.state != .done {
            voiceLoads[url] = nil
            if job.state == .failed { voiceFailure = ClipsFailure(sentence: job.message ?? "The voice model did not load.", detail: job.details ?? "") }
            return
        }
        // The line keeps the finished load until the service says that the model is here, so it never says "not here" in between.
        Task {
            await readVideo()
            if voiceLoads[url]?.id == job.id { voiceLoads[url] = nil }
        }
    }
}
