import Foundation

/// "Let Claude write it" and "A second look": one job of the service at a time, its steps, its stop, and what Claude wrote as
/// one step of Undo.
extension StudioModel {
    /// The job of Claude that runs for the open video.
    struct Writing: Equatable {
        enum Kind: String { case write = "studio.write", judge = "studio.judge" }
        let kind: Kind
        /// Nil until the service has named it.
        var jobId: String?
        var words: String
        var share: Double?
        /// The sentences that the Undo of what it writes brings back.
        var before: [StudioScene]
    }

    var canWrite: Bool { can(ClipsAPI.StudioWrite.name) }
    var canJudge: Bool { can(ClipsAPI.StudioJudge.name) }

    /// A video with sentences is asked about first, because Claude writes them anew.
    func askWrite() {
        guard canWrite else { return tell(.init(.newerService("Writing with Claude"))) }
        guard writing == nil else { return }
        (draft, bill, question, writerFailure) = (nil, nil, nil, nil)
        if rows.isEmpty { ask(.write, again: false) } else { asksRewrite = true }
    }

    /// The yes under the sentences, to a video that has some.
    func writeAnew() {
        guard asksRewrite else { return }
        ask(.write, again: true)
    }

    func judge() {
        guard canJudge, writing == nil, !rows.isEmpty else { return }
        writerFailure = nil
        ask(.judge, again: false)
    }

    private func ask(_ kind: Writing.Kind, again: Bool) {
        guard let id = openId, let studio else { return }
        (asksRewrite, writerFailure) = (false, nil)
        writing = Writing(kind: kind, words: kind == .write ? "Asking Claude" : "Asking for a second look", before: studio.video.scenes)
        HubMainBusy.measure("clips.studio.claude")
        Task {
            // What was typed is saved first, so that Claude reads it and the Undo goes back to it.
            await settled()
            guard openId == id, writing?.kind == kind else { return }
            writing?.before = self.studio?.video.scenes ?? []
            do {
                let span = HubPerf.begin("clips.studio.claude", kind.rawValue, awaits: true)
                defer { span.end() }
                let job = switch kind {
                case .write: try await backend.call(ClipsAPI.StudioWrite.self, .init(videoId: id, again: again ? true : nil)).jobId
                case .judge: try await backend.call(ClipsAPI.StudioJudge.self, .init(videoId: id)).jobId
                }
                // It may have ended already.
                if openId == id, writing?.kind == kind, !ended.contains(job) { writing?.jobId = job }
            } catch {
                guard openId == id else { return }
                writing = nil
                writerFailure = ClipsService.failure(error, of: kind.rawValue)
            }
        }
    }

    /// The Stop key. Every step of the writer is saved, so a stop loses nothing.
    func stopWriting() {
        guard let job = writing?.jobId else { return }
        HubMainBusy.measure("clips.studio.stopClaude")
        Task {
            do { _ = try await backend.call(ClipsAPI.CancelJob.self, .init(jobId: job)) } catch { say(error, of: ClipsAPI.CancelJob.name) }
        }
    }

    /// After a video is opened, or the connection came back: a job of Claude for it may run, and it shows with its stop.
    func findWriting() async {
        guard canWrite || canJudge, let id = openId, let studio, writing == nil,
              let jobs = try? await backend.call(ClipsAPI.Jobs.self, .init()).jobs, openId == id, writing == nil,
              let job = jobs.first(where: { $0.isOpen && Writing.Kind(rawValue: $0.kind) != nil && $0.target.clipId == studio.clipId }),
              let kind = Writing.Kind(rawValue: job.kind) else { return }
        writing = Writing(kind: kind, jobId: job.id, words: "", before: studio.video.scenes)
        heardWriter(job)
    }

    func heardWriter(_ job: ClipsJob) {
        guard let kind = Writing.Kind(rawValue: job.kind), let now = writing, now.kind == kind, now.jobId == nil || now.jobId == job.id else { return }
        if job.isOpen {
            writing?.jobId = job.id
            writing?.share = job.progress
            writing?.words = job.message ?? (kind == .write ? "Claude is writing" : "Claude is reading the pages")
            return
        }
        ended.insert(job.id)
        writing = nil
        if job.state == .failed {
            let told = PlainWords.failed(job)
            writerFailure = ClipsFailure(sentence: told.sentence, detail: told.detail ?? "")
        }
        // Also after a stop: the pages and the facts that it found are kept, and so are sentences that it saved before the stop.
        let id = openId
        Task {
            await readVideo()
            if kind == .write, openId == id { wrote(after: now.before) }
        }
    }
}
