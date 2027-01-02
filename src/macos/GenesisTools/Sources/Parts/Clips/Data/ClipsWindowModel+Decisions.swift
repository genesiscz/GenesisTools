import Foundation

// What a person decides about the ideas for a clip, and ⌘Z.
extension ClipsWindowModel {
    // MARK: Decisions

    func decide(proposal id: String, accept: Bool) {
        guard let clipID, let row = clip.value?.proposals.first(where: { $0.id == id }) else { return }
        // An accepted effect can still be taken in another of its versions.
        guard accept ? row.state != .accepted || variant(of: row) != row.variant : row.state == .proposed else { return }
        let title = title(ofEffect: row.effect)
        let following = proposals.drop { $0.id != id }.dropFirst().first { $0.state == .proposed }
        let goesOn = { [self] in
            if ClipsPreferences.nextAfterDecision.value(defaults), selectedProposal == id, let following { pick(proposal: following.id) }
        }
        if accept {
            let reference = reference(row)
            change("Add \(title)") { [weak self, backend] clip in
                let answer = try await backend.call(ClipsAPI.SetProposals.self, .init(clipId: clip, ids: [reference], state: .accepted))
                if let detail = answer.detail { self?.took(detail) }
                self?.notice = Notice(text: answer.warnings.first ?? "\(title) is in the clip.", link: .undo)
                goesOn()
                return answer
            }
            return
        }
        HubMainBusy.measure("clips.proposal.drop")
        Task {
            do {
                let answer = try await backend.call(ClipsAPI.SetProposals.self, .init(clipId: clipID, ids: [id], state: .dropped))
                if let detail = answer.detail { took(detail) }
                steps.append(.dropped(clip: clipID, id: id, title: title))
                undone = []
                notice = Notice(text: answer.warnings.first ?? "\(title) is dropped.", link: .undo)
                goesOn()
            } catch {
                fail(error, "proposal.set")
            }
        }
    }

    func title(ofEffect id: String) -> String { effects.titles[id] ?? ClipsWords.effect(id) }

    // MARK: Back and forth

    /// ⌘Z takes back what was done to the clip on screen: a person never undoes something that he does not see. A clip that
    /// was opened again still knows its last change from the service.
    private var nextBack: Step? { steps.last(where: isHere) ?? known(clip.value?.undo) }
    private var nextForth: Step? { undone.last(where: isHere) ?? known(clip.value?.redo) }
    var undoTitle: String? { nextBack.map { Self.title("Undo", $0.name) } }
    var redoTitle: String? { nextForth.map { Self.title("Redo", $0.name) } }

    /// What an agent did is a sentence and no name: "Undo: wrote “Hello”".
    static func title(_ verb: String, _ name: String) -> String { verb + (name.first?.isLowercase == true ? ": " : " ") + name }

    private func isHere(_ step: Step) -> Bool { clipID == step.clip }

    private func known(_ name: String?) -> Step? {
        guard let clipID, let name else { return nil }
        return .edit(clip: clipID, name: name)
    }

    /// Something newer than every step of this window is in the clip now, and the service has its name.
    func forgetSteps(of clip: String) {
        steps.removeAll { $0.clip == clip }
        undone.removeAll { $0.clip == clip }
    }

    func undo() { goBack(true) }
    func redo() { goBack(false) }

    /// One step back or forth. The step changes its stack at once, so a second press takes the next one; when the
    /// service refuses, it goes back to where it was.
    private func goBack(_ back: Bool) {
        guard let step = back ? nextBack : nextForth else { return }
        HubMainBusy.measure(back ? "clips.edit.undo" : "clips.edit.redo")
        move(step, back)
        switch step {
        case .dropped(let clip, let id, let title):
            Task {
                do {
                    let answer = try await backend.call(ClipsAPI.SetProposals.self, .init(clipId: clip, ids: [id], state: back ? .proposed : .dropped))
                    if let detail = answer.detail { took(detail) }
                    if clipID == clip { selectedProposal = id }
                    notice = Notice(text: back ? "\(title) is open again." : "\(title) is dropped.")
                } catch {
                    move(step, !back)
                    fail(error, "proposal.set")
                }
            }
        case .edit(let clip, let name):
            edit.began()
            let before = changing
            changing = Task { [weak self] in
                await before?.value
                await self?.desk?.saved()
                guard let self else { return }
                do {
                    let answer = back ? try await self.backend.call(ClipsAPI.Undo.self, .init(clipId: clip)) : try await self.backend.call(ClipsAPI.Redo.self, .init(clipId: clip))
                    if let detail = answer.detail { self.took(detail) } else { await self.refreshClip(clip) }
                    self.edit.correction = nil
                    await self.readWords(clip)
                    self.edit.ended(nil)
                    self.deskReads()
                    self.notice = Notice(text: "\(back ? "Undone" : "Done again"): \(name)")
                } catch {
                    self.edit.ended(nil, failed: true)
                    self.move(step, !back)
                    self.fail(error, back ? "clip.undo" : "clip.redo")
                }
            }
        }
    }

    /// From what can be undone to what can be done again, or the other way.
    private func move(_ step: Step, _ back: Bool) {
        if back {
            if let index = steps.lastIndex(of: step) { steps.remove(at: index) }
            undone.append(step)
        } else {
            if let index = undone.lastIndex(of: step) { undone.remove(at: index) }
            steps.append(step)
        }
    }
}

extension ClipsWindowModel.Step {
    var clip: String {
        switch self {
        case .edit(let clip, _), .dropped(let clip, _, _): clip
        }
    }

    var name: String {
        switch self {
        case .edit(_, let name): name
        case .dropped(_, _, let title): "“\(title)”"
        }
    }
}
