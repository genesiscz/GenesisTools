import Foundation

// The words of the post: the title a person typed and the hook they picked. The service keeps both.
extension ClipsWindowModel {
    func postTitle(of detail: ClipsDetail) -> String {
        titleDrafts[detail.clip.id] ?? detail.post?.title ?? detail.titles?.title?.text ?? ""
    }

    /// Saved a moment after the last letter, so a word is one write.
    func type(title: String, for clip: String) {
        titleDrafts[clip] = title
        unsavedTitles.insert(clip)
        titleSave?.cancel()
        titleSave = Task {
            try? await Task.sleep(for: .milliseconds(500))
            if !Task.isCancelled { await saveTitles() }
        }
    }

    /// Everything typed and not saved yet; also called before the window leaves the clip or closes.
    func saveTitles() async {
        for clip in unsavedTitles {
            guard let text = titleDrafts[clip] else { continue }
            do {
                let post = try await backend.call(ClipsAPI.SetPost.self, .init(clipId: clip, title: text)).post
                // Letters typed meanwhile are saved by their own turn.
                if titleDrafts[clip] == text { unsavedTitles.remove(clip) }
                take(post, of: clip)
            } catch {
                fail(error, "clip.post.set")
            }
        }
    }

    /// Gives the written title back.
    func resetTitle(of clip: String) {
        titleSave?.cancel()
        titleDrafts[clip] = nil
        unsavedTitles.remove(clip)
        Task {
            do { take(try await backend.call(ClipsAPI.SetPost.self, .init(clipId: clip, title: "")).post, of: clip) } catch { fail(error, "clip.post.set") }
        }
    }

    // MARK: The words over the first seconds

    var hookWords: String { edit.hook ?? clip.value?.hook?.text ?? "" }

    /// What Claude wrote for this clip.
    var hookIdeas: [String] {
        let offered = (hook?.variants ?? []).filter { $0.id != "own" }.map(\.title)
        return (offered.isEmpty ? clip.value?.titles?.hooks.map(\.text) ?? [] : offered).reduce(into: []) { if !$0.contains($1) { $0.append($1) } }
    }

    /// Where the words can be read: a moment after they came.
    var hookSecond: Double {
        guard let hook = clip.value?.hook else { return (pieces.first?.fromSec ?? 0) + 0.6 }
        return min(hook.fromSec + 0.6, (hook.fromSec + hook.toSec) / 2)
    }

    /// The picture shows them while he types, and nothing is saved.
    func type(hook words: String) {
        guard isClip, words != hookWords else { return }
        if abs(player.second - hookSecond) > 0.3 || player.isPlaying { show(hookSecond) }
        edit.type(hook: words, at: hookSecond)
    }

    /// Return, another field or another page: one step that Undo takes back.
    func saveHook() {
        guard let typed = edit.hook else { return }
        let words = typed.trimmingCharacters(in: .whitespacesAndNewlines)
        guard words != clip.value?.hook?.text ?? "" else { return edit.leave(hook: typed) }
        guard edit.send(hook: typed) else { return }
        change(words.isEmpty ? "Hook Out" : "Hook") { [weak self, backend] id in
            do {
                let answer = try await backend.call(ClipsAPI.SetHook.self, .init(clipId: id, text: words))
                if let detail = answer.detail { self?.took(detail) }
                self?.edit.leave(hook: typed)
                return answer
            } catch {
                // The field goes back to what the clip has, and the notice says why.
                self?.edit.leave(hook: typed)
                throw error
            }
        }
    }

    func save(hook words: String) {
        guard let id = clipID, clip.value?.post?.hook != words else { return }
        Task {
            do { take(try await backend.call(ClipsAPI.SetPost.self, .init(clipId: id, hook: words)).post, of: id) } catch { fail(error, "clip.post.set") }
        }
    }

    /// The hook that was picked last time. Its words are kept, because new hooks come with the same ids.
    func restoreHook(_ detail: ClipsDetail) {
        guard let words = detail.post?.hook, let hook, hook.state != .accepted,
              let version = hook.variants?.first(where: { $0.title == words }) else { return }
        chosenVariants[hook.id] = version.id
    }

    /// The words of the clip go to Claude: only the button that says so calls this.
    func askClaude(for kind: ClipsAPI.Notes.Kind) {
        guard let id = clipID else { return }
        Task { await startJob(ClipsAPI.Notes.self, .init(clipId: id, kind: kind)) }
    }

    func check(_ claim: ClipsNotes.Claim, isTrue: Bool, source: String) {
        guard let id = clipID else { return }
        Task {
            do {
                let notes = try await backend.call(ClipsAPI.CheckClaim.self, .init(clipId: id, atSec: claim.atSec, claim: claim.claim, verdict: isTrue ? "true" : "false",
                                                                                  source: source)).notes
                guard var shown = clip.value, shown.clip.id == id else { return }
                shown.notes = notes
                clip = .loaded(shown)
                notice = Notice(text: "The stamp waits under + Effect.")
            } catch {
                fail(error, "clip.notes.check")
            }
        }
    }

    private func take(_ post: ClipsDetail.Post, of id: String) {
        guard var shown = clip.value, shown.clip.id == id else { return }
        shown.post = post
        clip = .loaded(shown)
    }
}
