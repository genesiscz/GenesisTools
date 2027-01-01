import Foundation

// The preparation of clips from a recording or a folder, and the way to the text of a post.
extension ClipsWindowModel {
    /// The preparation to tell about: the one that runs, else the newest one when it did not end well, else one that waits for a yes.
    var prepareRun: ClipsPrepareRun? {
        prepareRuns.first { $0.state == .running }
            ?? prepareRuns.first.flatMap { $0.state != .finished || $0.words != nil ? $0 : nil }
            ?? prepareRuns.first { $0.words != nil }
    }

    func heard(_ run: ClipsPrepareRun) {
        let before = prepareRuns.first { $0.id == run.id }
        // A clip counts as finished only after its last step was saved, which is later than the step's own signal.
        if before?.ready != run.ready || before?.state != run.state { Task { await loadOverview() } }
        // A run of this service replaces what an earlier one left under its source.
        prepareRuns.removeAll { $0.id != run.id && $0.sourceId != nil && $0.sourceId == run.sourceId }
        if let index = prepareRuns.firstIndex(where: { $0.id == run.id }) {
            prepareRuns[index] = run
        } else {
            prepareRuns.insert(run, at: 0)
        }
    }

    func readPrepareRuns() async {
        if let runs = try? await backend.call(ClipsAPI.PrepareStatus.self, .init()).runs { prepareRuns = runs }
    }

    /// A streamer's slug or the address of a recording. A stopped preparation goes on where it was.
    func prepare(_ source: String, count: Int? = nil) {
        HubMainBusy.measure("clips.prepare.start")
        asksToPrepare = false
        Task {
            do { heard(try await backend.call(ClipsAPI.Prepare.self, .init(source: source, count: count)).run) } catch { fail(error, "prepare.start") }
        }
    }

    func stop(_ run: ClipsPrepareRun) {
        Task {
            do { heard(try await backend.call(ClipsAPI.StopPrepare.self, .init(runId: run.id)).run) } catch { fail(error, "prepare.stop") }
        }
    }

    /// Only the button that names the length of the sound calls this: it is the person's yes.
    func confirmWords(of run: ClipsPrepareRun) {
        guard let source = run.sourceId else { return }
        Task {
            do {
                if let next = try await backend.call(ClipsAPI.PrepareWords.self, .init(sourceId: source, confirmed: true)).run { heard(next) }
            } catch {
                fail(error, "prepare.words")
            }
        }
    }

    /// The page of the text belongs to the window around it.
    func publish() {
        guard !isPartOfVideo() else { return }
        guard let id = clipID, clip.value != nil else { return }
        player.pause()
        goToPost?(id)
    }
}
