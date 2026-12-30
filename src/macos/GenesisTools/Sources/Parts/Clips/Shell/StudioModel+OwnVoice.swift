import AVFoundation
import Foundation
import UniformTypeIdentifiers

/// A voice of his own, learned from a recording. The sheet asks whose voice it is; the Clips service learns it as a job that
/// goes on when the sheet or the video is closed. The path of the recording goes to that service and nowhere else.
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
        var failure: ClipsFailure?

        var chosen: ClipsAPI.StudioOwnVoice.Way? { ways.first { $0.id == way } }
    }

    var canLearnVoices: Bool { can(ClipsAPI.StudioOwnVoice.name) && can(ClipsAPI.StudioLearnVoice.name) }

    /// The job that learns a voice, while it runs.
    var ownRunning: ClipsJob? { ownJob.flatMap { $0.isOpen ? $0 : nil } }

    /// The name of the voice that is being learned.
    var learningName: String? { ownAsked ?? ownRunning?.target.url }

    /// What is done now, and how far a load is.
    var makingWords: String? {
        guard let name = learningName else { return nil }
        let share = ownRunning?.progress.map { ", \(Int($0 * 100)) %" } ?? ""
        let step = ownRunning?.message.map { " \($0)\(share)." } ?? ""
        return "Making the voice \(name).\(step)"
    }

    var canMakeVoice: Bool {
        guard let draft = ownDraft, draft.file != nil, draft.consent != nil, let chosen = draft.chosen, chosen.why == nil else { return false }
        return !draft.name.trimmingCharacters(in: .whitespaces).isEmpty && learningName == nil && canLearnVoices
    }

    /// The key says that the recording leaves this Mac, or what it loads, when that is so.
    var makeVoiceTitle: String {
        if ownDraft?.chosen?.sendsTo != nil { return "Send and make the voice" }
        return ownDraft?.chosen?.missing.map { "Load \($0.size) and make the voice" } ?? "Make the voice"
    }

    func openOwnVoice() {
        guard canLearnVoices else { return tell("A voice from a recording needs the next update of GenesisTools.", true) }
        HubMainBusy.measure("clips.studio.ownVoice")
        (ownDraft, ownFailure) = (OwnVoiceDraft(ways: ownWays), nil)
        Task { await readOwnVoice() }
    }

    func readOwnVoice() async {
        let span = HubPerf.begin("clips.studio.ownVoice", awaits: true)
        defer { span.end() }
        do {
            let answer = try await backend.call(ClipsAPI.StudioOwnVoice.self, .init())
            (ownWays, ownFiles) = (answer.ways, answer.learningFiles)
            ownDraft?.ways = ownWays
            // The way that was chosen may be turned off by now.
            if let draft = ownDraft, draft.chosen == nil, let first = ownWays.first { ownDraft?.way = first.id }
        } catch {
            ownDraft?.failure = ClipsService.failure(error, of: ClipsAPI.StudioOwnVoice.name)
        }
    }

    /// A file that was chosen or let go over the sheet.
    func takeRecording(_ url: URL) {
        guard learningName == nil, ownDraft != nil else { return }
        let type = UTType(filenameExtension: url.pathExtension)
        guard url.isFileURL, type?.conforms(to: .audio) == true || type?.conforms(to: .movie) == true else {
            ownDraft?.failure = ClipsFailure(sentence: "“\(url.lastPathComponent)” is not a recording.")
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

    /// Only the key of the sheet calls this: his consent, the site and the size that he read go with it.
    func makeVoice() {
        guard canMakeVoice, let draft = ownDraft, let file = draft.file, let consent = draft.consent, let way = draft.chosen else { return }
        let name = draft.name.trimmingCharacters(in: .whitespaces)
        let params = ClipsAPI.StudioLearnVoice.Params(
            recording: file.path, name: name, language: String(language.prefix { $0 != "-" }), way: way.id, consent: consent,
            sendsTo: way.sendsTo, loadsBytes: Int(way.missing?.bytes ?? 0))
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
                notMade(ClipsService.failure(error, of: ClipsAPI.StudioLearnVoice.name))
                // What has to be loaded may be another size now.
                await readOwnVoice()
            }
            ownAsked = nil
        }
    }

    /// Said where he is: in the sheet, or on the line under the voice when the sheet is closed.
    private func notMade(_ failure: ClipsFailure) {
        if ownDraft != nil { ownDraft?.failure = failure } else { ownFailure = failure }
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
            notMade(ClipsFailure(sentence: job.message ?? "The voice could not be made.", detail: job.details ?? ""))
        } else if job.state == .done {
            ownMade = job.result?.voice
            ownDraft = nil
            Task { await readVoices() }
        }
        // Its files may be here now, also after a stop.
        Task { await readOwnVoice() }
    }

    var canRemoveLearningFiles: Bool { ownFiles != nil && learningName == nil && can(ClipsAPI.StudioRemoveLearningFiles.name) }

    /// The learned voices stay and speak; the next voice loads the files again.
    func removeLearningFiles() {
        guard canRemoveLearningFiles else { return }
        HubMainBusy.measure("clips.studio.removeLearningFiles")
        Task {
            do {
                let span = HubPerf.begin("clips.studio.removeLearningFiles", awaits: true)
                defer { span.end() }
                _ = try await backend.call(ClipsAPI.StudioRemoveLearningFiles.self, .init())
                await readOwnVoice()
            } catch {
                say(error, of: ClipsAPI.StudioRemoveLearningFiles.name)
            }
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
                _ = try await backend.call(ClipsAPI.StudioForgetVoice.self, .init(id: choice.learned?.id ?? choice.voice.name))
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
        struct Size: Decodable, Equatable { let bytes: Double; let size: String }
        struct Way: Decodable, Equatable, Identifiable {
            let id: String
            let title: String
            let note: String?
            /// What a good recording is, and where it goes.
            let hint: String
            /// The site that gets the recording; nil when it stays on this Mac.
            let sendsTo: String?
            let missing: Size?
            /// Why this way cannot learn here.
            let why: String?
        }
        struct Result: Decodable {
            let ways: [Way]
            /// What is loaded only to learn; nil when nothing is.
            let learningFiles: Size?
        }
    }

    /// The consent of a person and his yes to the size. Only the key of the sheet sends it.
    enum StudioLearnVoice: ClipsMethod {
        static let name = "studio.learnVoice"
        struct Params: Encodable { let recording: String; let name: String; let language: String; let way: String; let consent: String; let sendsTo: String?; let loadsBytes: Int; var confirmed = true }
        struct Result: Decodable { let jobId: String }
    }

    enum StudioRemoveLearningFiles: ClipsMethod {
        static let name = "studio.removeLearningFiles"
        struct Params: Encodable { var confirmed = true }
        struct Result: Decodable {}
    }

    enum StudioForgetVoice: ClipsMethod {
        static let name = "studio.forgetVoice"
        struct Params: Encodable { let id: String; var confirmed = true }
        struct Result: Decodable {}
    }
}
