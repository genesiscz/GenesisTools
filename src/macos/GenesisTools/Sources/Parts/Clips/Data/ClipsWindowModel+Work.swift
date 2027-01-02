import AppKit

// The jobs a person starts: find effects, words, hooks, check, export.
extension ClipsWindowModel {
    // MARK: Work

    func findEffects() {
        guard let detail = clip.value else { return }
        let id = detail.clip.id
        if detail.facts.scanned {
            lookedAgain = (id, Set(detail.proposals.map(\.id)))
            Task { await startJob(ClipsAPI.Propose.self, .init(clipId: id)) }
        } else {
            look(at: id)
        }
    }

    /// A look that finds nothing says so, else a person presses the key again and again.
    func tellLookedAgain(_ id: String) async {
        guard let before = lookedAgain?.ideas else { return }
        lookedAgain = nil
        await refreshClip(id)
        guard clipID == id else { return }
        let new = blocks.filter { !isIn($0) && !before.contains($0.id) }
        notice = Notice(text: new.isEmpty ? "Looked again. Nothing new fits this clip." : "Looked again. New: \(new.map { "“\(title(ofEffect: $0.effect))”" }.joined(separator: ", ")).")
    }

    /// The clips that can stand beside the open one.
    var pairable: [ClipsOverview.ClipRow] { (overview.value?.clips ?? []).filter { clipID != $0.id } }

    func pair(with others: [String], as kind: ClipsAPI.Pair.Kind) {
        asksForPair = false
        guard let id = clipID, !others.isEmpty else { return }
        beforePair = Set((clip.value?.proposals ?? []).map(\.id))
        pairedAs = kind
        Task { await startJob(ClipsAPI.Pair.self, .init(clipId: id, others: others, as: kind)) }
    }

    /// A job of a post is over: what the site has now, in the words of its row. A planned one went nowhere yet.
    func tellPosted(_ job: ClipsJob) async {
        guard let clip = job.target.clipId, let platform = job.target.url else { return }
        let post = try? await backend.call(ClipsAPI.PostStatus.self, .init(clipId: clip)).posts.first { $0.platform == platform }
        guard let words = post?.title else { return }
        notice = Notice(text: "\(ClipsWords.site(platform)): \(words)")
    }

    /// What two clips side by side made possible: the first new idea is on screen at once. When nothing came, why.
    func tellPaired(_ id: String) async {
        await refreshClip(id)
        guard clipID == id, let detail = clip.value else { return notice = Notice(text: "The clips are paired.", link: .clip(id), stays: true) }
        let ways: Set<String> = pairedAs == .earlier ? ["before-after"] : ["call-split", "two-sides", "everyone-reacts"]
        let new = detail.proposals.filter { ways.contains($0.effect) && $0.state != .dropped && !beforePair.contains($0.id) }.sorted { $0.score > $1.score }
        if let first = new.first {
            pick(proposal: first.id)
            let names = new.map { "“\(title(ofEffect: $0.effect))”" }.joined(separator: ", ")
            notice = Notice(text: "Paired. New in this clip: \(names). Return puts it in.", stays: true)
        } else {
            let read = detail.effects == nil ? try? await backend.call(ClipsAPI.Chances.self, .init(clipId: id)).effects : detail.effects
            let why = read?.first { ways.contains($0.effect) && !$0.came }?.why
            notice = Notice(text: ["Paired, but nothing new fits this clip.", why].compactMap { $0 }.joined(separator: " "), stays: true)
        }
    }

    enum AfterScan: Equatable { case change(String), layouts(at: Double) }

    /// The clip was scanned. The service has put the waiting change in already; it is a step that can be taken back.
    func goOn(_ id: String) {
        guard let next = afterScan.removeValue(forKey: id) else { return }
        notice = nil
        switch next {
        case .change(let name):
            steps.append(.edit(clip: id, name: name))
            undone = []
        case .layouts(let second):
            Task {
                await refreshClip(id)
                if clipID == id { openLayouts(at: second) }
            }
        }
    }

    /// The scan failed, or only the change that waited for it. A clip whose face is known goes on to its effects, or it would
    /// stay the bare stream.
    func goOnWithoutChange(_ id: String) {
        afterScan[id] = nil
        guard proposeAfterScan.remove(id) != nil else { return }
        Task {
            guard let detail = try? await backend.call(ClipsAPI.GetClip.self, .init(clipId: id)), detail.facts.scanned else { return }
            await startJob(ClipsAPI.Propose.self, .init(clipId: id))
        }
    }

    /// Scans the clip; its proposals follow by themselves.
    func look(at id: String) {
        proposeAfterScan.insert(id)
        Task { await startJob(ClipsAPI.Scan.self, .init(clipId: id)) }
    }

    func askForWords(_ id: String) async {
        guard let answer = try? await backend.call(ClipsAPI.Transcribe.self, .init(clipId: id)), answer.status == "confirm",
              clipID == id else { return }
        wordsQuestion = WordsQuestion(clip: id, seconds: answer.durationSec ?? 0, reason: answer.reason ?? "")
    }

    /// Only the button under the question calls this: it is the person's yes.
    func confirmTranscription() {
        guard let question = wordsQuestion else { return }
        wordsQuestion = nil
        Task {
            do {
                if let job = try await backend.call(ClipsAPI.Transcribe.self, .init(clipId: question.clip, confirmed: true)).job { heard(job) }
            } catch {
                wordsQuestion = question
                fail(error, "clip.transcribe")
            }
        }
    }

    /// Only the button under the sentence about broken words calls this. The service asks with the time first, as for a
    /// clip without words, and the yes goes through the same button.
    func hearAgain() {
        guard let id = clipID else { return }
        Task {
            do {
                let answer = try await backend.call(ClipsAPI.Transcribe.self, .init(clipId: id))
                if let job = answer.job {
                    heard(job)
                } else if answer.status == "present" {
                    await refreshClip(id)
                } else if answer.status == "confirm", clipID == id {
                    wordsQuestion = WordsQuestion(clip: id, seconds: answer.durationSec ?? 0, reason: answer.reason ?? "")
                }
            } catch { fail(error, "clip.transcribe") }
        }
    }

    func runCheck(caption: String?) {
        guard let id = clipID, let channel = checkChannel else { return }
        check = .loading
        Task {
            do {
                let result = try await backend.call(ClipsAPI.Check.self, .init(clipId: id, channelId: channel, caption: caption))
                if clipID == id { check = .loaded(result) }
            } catch {
                if clipID == id { check = .failed(ClipsService.failure(error, of: "clip.check")) }
            }
        }
    }

    @discardableResult
    func publish(platform: String, address: String?) -> Task<Bool, Never> {
        guard let id = clipID, let channel = checkChannel else { return Task { false } }
        return Task {
            do {
                _ = try await backend.call(ClipsAPI.AddPublication.self, .init(clipId: id, channelId: channel, platform: platform, url: address))
                notice = Notice(text: "Saved as published on \(ClipsWords.site(platform)).")
                await loadOverview()
                return true
            } catch {
                fail(error, "publication.add")
                return false
            }
        }
    }

    enum ViewCount: Equatable {
        case counted
        /// The site answered without a number, in a sentence for the field beside it.
        case gaveNone(String)
        case failed(ClipsFailure)
    }

    /// Reads the views of one post now.
    func countViews(of item: ClipsPublication) async -> ViewCount {
        do {
            let answer = try await backend.call(ClipsAPI.CountViews.self, .init(clipId: item.clipId, platform: item.platform))
            await loadOverview()
            return answer.counted ? .counted : .gaveNone("\(ClipsWords.site(item.platform)) gave no number. Write the one on the post.")
        } catch {
            HubPerf.log("clips: publication.count failed: \(error)")
            return .failed(ClipsService.failure(error, of: ClipsAPI.CountViews.name))
        }
    }

    func writeViews(of item: ClipsPublication, count: Int) {
        Task {
            do {
                _ = try await backend.call(ClipsAPI.WriteViews.self, .init(clipId: item.clipId, platform: item.platform, count: count))
                await loadOverview()
            } catch {
                fail(error, ClipsAPI.WriteViews.name)
            }
        }
    }

    /// The words of the clip go to Claude: only the button that says so calls this.
    func writeHooks(again: Bool) {
        guard let id = clipID else { return }
        Task { await startJob(ClipsAPI.Titles.self, .init(clipId: id, again: again ? true : nil)) }
    }

    func export() {
        guard !isPartOfVideo() else { return }
        guard let id = clipID else { return }
        HubMainBusy.measure("clips.clip.export")
        Task {
            await startJob(ClipsAPI.Export.self, .init(clipId: id))
            let waits = jobs.contains { $0.kind == "clip.export" && $0.target.clipId == id && $0.state == .queued }
            if isHeld, waits { notice = Notice(text: "You stopped all work, so the export waits.", link: .goOn, stays: true) }
        }
    }

    func openInEditor() {
        guard let movie = clip.value?.clip.movie else { return }
        wentToEditor = true
        openInEditor(movie: movie)
    }

    func openInEditor(movie: String) {
        HubMainBusy.measure("clips.clip.openEditor")
        player.pause()
        openEditor(movie) { [weak self] error in
            self?.fail(ClipsFailure(sentence: "The editor did not open.", detail: error.localizedDescription), "recorder --edit")
        }
    }

    /// The window has the keyboard again. What was changed in the editor shows in the clip.
    func returned() {
        onReturn()
        guard wentToEditor, let id = clipID else { return }
        wentToEditor = false
        Task { await refreshClip(id) }
    }

    func cancel(_ job: ClipsJob) {
        Task {
            do { heard(try await backend.call(ClipsAPI.CancelJob.self, .init(jobId: job.id)).job) } catch { fail(error, "job.cancel") }
        }
    }

    func follow(_ link: Notice.Link) {
        switch link {
        case .undo: undo()
        case .clip(let id): open(clip: id)
        case .reveal(let path): PathOpener.reveal(path)
        case .look(let id): look(at: id)
        case .goOn: goOn()
        case .writeOver:
            notice = nil
            writeOver?()
            writeOver = nil
        }
    }

    func startJob<M: ClipsMethod>(_ method: M.Type, _ params: M.Params) async where M.Result == ClipsAPI.JobAnswer {
        do { heard(try await backend.call(method, params).job) } catch { fail(error, M.name) }
    }

    func fail(_ error: Error, _ method: String) {
        let failure = ClipsService.failure(error, of: method)
        HubPerf.log("clips: \(method) failed: \(failure.detail)")
        notice = Notice(failure, kind: method)
    }
}
