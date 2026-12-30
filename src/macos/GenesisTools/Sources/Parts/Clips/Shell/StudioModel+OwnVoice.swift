import AVFoundation
import Foundation
import UniformTypeIdentifiers

/// A voice of his own, learned from a recording on this Mac. The sheet asks whose voice it is; the service learns it as a
/// job that goes on when the sheet or the video is closed. The path of the recording goes to the service and nowhere else.
extension StudioModel {
    /// What a person has put into the sheet.
    struct OwnVoiceDraft: Equatable {
        var file: URL?
        var seconds: Double?
        var name = ""
        var way = "fingerprint"
        /// "own-voice" or "written-consent". Nothing is chosen until he says it.
        var consent: String?
        var ways: [ClipsAPI.StudioOwnVoice.Way] = []
        /// Why nothing can be learned here.
        var blocked: String?
        var failure: String?

        var chosen: ClipsAPI.StudioOwnVoice.Way? { ways.first { $0.id == way } }
    }

    var canLearnVoices: Bool { can(ClipsAPI.StudioOwnVoice.name) && can(ClipsAPI.StudioLearnVoice.name) }

    /// The job that learns a voice, while it runs.
    var ownRunning: ClipsJob? { ownJob.flatMap { $0.isOpen ? $0 : nil } }

    /// The name of the voice that is being learned.
    var learningName: String? { ownAsked ?? ownRunning?.target.url }

    var canMakeVoice: Bool {
        guard let draft = ownDraft, draft.file != nil, draft.consent != nil, draft.blocked == nil, draft.chosen != nil else { return false }
        return !draft.name.trimmingCharacters(in: .whitespaces).isEmpty && learningName == nil && canLearnVoices
    }

    /// The key says what it loads, when something has to be loaded.
    var makeVoiceTitle: String {
        ownDraft?.chosen?.missing.map { "Load \($0.size) and make the voice" } ?? "Make the voice"
    }

    func openOwnVoice() {
        guard canLearnVoices else { return tell("A voice from a recording needs the next update of GenesisTools.", true) }
        HubMainBusy.measure("clips.studio.ownVoice")
        (ownDraft, ownFailure) = (OwnVoiceDraft(), nil)
        Task { await readOwnVoice() }
    }

    func readOwnVoice() async {
        let span = HubPerf.begin("clips.studio.ownVoice", awaits: true)
        defer { span.end() }
        do {
            let state = try await backend.call(ClipsAPI.StudioOwnVoice.self, .init())
            ownDraft?.ways = state.ways
            ownDraft?.blocked = state.ready ? nil : state.why
        } catch {
            ownDraft?.failure = ClipsService.failure(error, of: ClipsAPI.StudioOwnVoice.name).sentence
        }
    }

    /// A file that was chosen or let go over the sheet.
    func takeRecording(_ url: URL) {
        guard learningName == nil, ownDraft != nil else { return }
        let type = UTType(filenameExtension: url.pathExtension)
        guard url.isFileURL, type?.conforms(to: .audio) == true || type?.conforms(to: .movie) == true else {
            ownDraft?.failure = "“\(url.lastPathComponent)” is not a recording."
            return
        }
        ownDraft?.file = url
        ownDraft?.seconds = nil
        ownDraft?.failure = nil
        Task {
            let length = try? await AVURLAsset(url: url).load(.duration).seconds
            if ownDraft?.file == url { ownDraft?.seconds = length.flatMap { $0.isFinite ? $0 : nil } }
        }
    }

    /// Only the key of the sheet calls this: his consent and the size that the key shows go with it.
    func makeVoice() {
        guard canMakeVoice, let draft = ownDraft, let file = draft.file, let consent = draft.consent, let way = draft.chosen else { return }
        let name = draft.name.trimmingCharacters(in: .whitespaces)
        let params = ClipsAPI.StudioLearnVoice.Params(
            recording: file.path, name: name, language: String(language.prefix { $0 != "-" }), way: way.id, consent: consent,
            loadsBytes: Int(way.missing?.bytes ?? 0))
        (ownAsked, ownMade, ownFailure) = (name, nil, nil)
        ownDraft?.failure = nil
        HubMainBusy.measure("clips.studio.learnVoice")
        Task {
            do {
                let span = HubPerf.begin("clips.studio.learnVoice", way.id, awaits: true)
                defer { span.end() }
                let id = try await backend.call(ClipsAPI.StudioLearnVoice.self, params).jobId
                // The job may have said something already, and it may have ended.
                if ownJob?.id != id, !ended.contains(id) {
                    ownJob = ClipsJob(id: id, kind: "voice.learn", label: "", progress: nil, state: .queued, message: nil,
                                      target: .init(vodId: nil, clipId: nil, url: name), result: nil)
                }
            } catch {
                let sentence = ClipsService.failure(error, of: ClipsAPI.StudioLearnVoice.name).sentence
                if ownDraft != nil { ownDraft?.failure = sentence } else { ownFailure = sentence }
                // What has to be loaded may be another size now.
                await readOwnVoice()
            }
            ownAsked = nil
        }
    }

    func stopOwnVoice() {
        guard let job = ownRunning else { return }
        HubMainBusy.measure("clips.studio.stopOwnVoice")
        Task {
            do { _ = try await backend.call(ClipsAPI.CancelJob.self, .init(jobId: job.id)) } catch { say(error, of: ClipsAPI.CancelJob.name) }
        }
    }

    func heardOwnVoice(_ job: ClipsJob) {
        ownAsked = nil
        ownJob = job
        guard !job.isOpen else { return }
        ended.insert(job.id)
        ownJob = nil
        if job.state == .failed {
            let sentence = job.message ?? "The voice could not be made."
            if ownDraft != nil { ownDraft?.failure = sentence } else { ownFailure = sentence }
            Task { await readOwnVoice() }
        } else if job.state == .done {
            ownMade = job.result?.voice
            ownDraft = nil
            Task { await readVoices() }
        }
    }

    /// The video speaks with a new voice only after a click: this one, or the one in the menu.
    func useMadeVoice() {
        guard let made = ownMade else { return }
        HubMainBusy.measure("clips.studio.useVoice")
        ownMade = nil
        speak(with: made.voice)
    }

    func forgetVoice(_ choice: ClipsStudio.VoiceChoice) {
        guard can(ClipsAPI.StudioForgetVoice.name) else { return }
        HubMainBusy.measure("clips.studio.forgetVoice")
        Task {
            do {
                let span = HubPerf.begin("clips.studio.forgetVoice", awaits: true)
                defer { span.end() }
                _ = try await backend.call(ClipsAPI.StudioForgetVoice.self, .init(id: choice.voice.name))
                if ownMade?.voice == choice.voice { ownMade = nil }
                await readVideo()
            } catch {
                say(error, of: ClipsAPI.StudioForgetVoice.name)
            }
        }
    }
}

extension ClipsAPI {
    enum StudioOwnVoice: ClipsMethod {
        static let name = "studio.ownVoice"
        typealias Params = None
        struct Way: Decodable, Equatable, Identifiable {
            struct Missing: Decodable, Equatable { let bytes: Double; let size: String }
            let id: String
            let title: String
            let note: String?
            let missing: Missing?
        }
        struct Result: Decodable { let ways: [Way]; let ready: Bool; let why: String? }
    }

    /// The consent of a person and his yes to the size. Only the key of the sheet sends it.
    enum StudioLearnVoice: ClipsMethod {
        static let name = "studio.learnVoice"
        struct Params: Encodable { let recording: String; let name: String; let language: String; let way: String; let consent: String; let loadsBytes: Int; var confirmed = true }
        struct Result: Decodable { let jobId: String }
    }

    enum StudioForgetVoice: ClipsMethod {
        static let name = "studio.forgetVoice"
        struct Params: Encodable { let id: String; var confirmed = true }
        struct Result: Decodable {}
    }
}
