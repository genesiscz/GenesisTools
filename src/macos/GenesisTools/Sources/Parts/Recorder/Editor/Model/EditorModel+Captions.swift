import SwiftUI

/// The transcript and its corrections.
extension EditorModel {
    /// Corrects a caption line's words (nil drops the fix, "" hides the line): the `fixLine` op.
    func fixCaption(_ line: CaptionTrack.Line, text: String?) {
        if let writesWords { return writesWords(.line(atSec: Double(line.fromUs) / 1_000_000, text: (text ?? line.text).trimmingCharacters(in: .whitespacesAndNewlines))) }
        let from = EditOpDiff.seconds(line.fromUs)
        if let text {
            edit([.fixLine(EditOp.FixLine(from: from, text: String(text.prefix(300)).trimmingCharacters(in: .whitespacesAndNewlines)))])
        } else {
            edit([.unfixLine(EditOp.UnfixLine(from: from))])
        }
    }

    /// Typing in a caption line goes through change(), as the Text tab's words do: the keystrokes are one gesture and
    /// one "Caption Fix" undo step, and EditOpDiff sends fixLine or unfixLine from the gesture's mark. Empty words keep
    /// the last fix (only the eye button hides a line), and the transcript's own words take the fix back.
    func typeCaption(_ line: CaptionTrack.Line, text: String) {
        guard writesWords != nil else { return change { $0.transcript = Self.typedCaption($0.transcript, line: line, text: text) } }
        // The other writer gets a line when the hands rest, and not with every letter.
        typing?.cancel()
        // Another line that still waits goes now, or typing here would drop it.
        if let waiting = typedLine, waiting.line.fromUs != line.fromUs { flushTyping() }
        typedLine = (line, text)
        typing = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(700))
            guard !Task.isCancelled else { return }
            self?.flushTyping()
        }
    }

    /// Hands the typed words that still wait to their writer now: a save and a close must not lose them.
    func flushTyping() {
        typing?.cancel()
        typing = nil
        guard let waiting = typedLine else { return }
        typedLine = nil
        guard !waiting.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        fixCaption(waiting.line, text: waiting.text)
    }

    nonisolated static func typedCaption(_ transcript: EditProject.TranscriptSettings?, line: CaptionTrack.Line,
                                         text: String) -> EditProject.TranscriptSettings? {
        guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return transcript }
        var settings = transcript ?? .init()
        let key = EditProject.TranscriptSettings.key(line)
        if text == line.text { settings.fixes.removeValue(forKey: key) } else { settings.fixes[key] = text }
        return settings.fixes.isEmpty ? nil : settings
    }

    struct ApplyFailure: Error {
        let reason: String
    }

    /// Cuts every still and silent stretch with `tools recorder apply … removeIdle` (ffmpeg's freeze and silence
    /// detection run there); the file watcher brings the result in, one ⌘Z away like any agent edit.
    /// Transcribes the movie once into `<stem>.transcript.json` (the cache the REPL's transcript() reads too) and
    /// turns the captions on. The first run may ask for the AI vault key in this app.
    func transcribe() {
        guard !isTranscribing else { return }
        HubMainBusy.measure("recorder.captions.transcribe")
        isTranscribing = true
        show("Transcribing the movie…", error: false)
        // `tools recorder transcribe` is movie.transcript(): it hears the tracks the export plays, on the movie's clock.
        movie("transcript", argv: ["recorder", "transcribe", store.url.path], timeout: 60 * 60) { [weak self] result, _ in
            guard let self else { return }
            self.isTranscribing = false
            if case let .failure(failure) = result {
                self.show("The transcription failed: \(failure.reason)", error: true)
                return
            }
            self.reloadTranscript()
            guard self.hasTranscript else {
                self.show("The transcription failed: no transcript was written", error: true)
                return
            }
            self.setLooks { $0.captions = $0.captions ?? EditProject.Captions() }
            self.show("Captions are on.", error: false)
        }
    }

    /// The transcript cache changed on disk. It is read once the writer rests for 0.15 s, because a file written in
    /// pieces fires an event per piece.
    func transcriptWritten() {
        transcriptReload?.cancel()
        let work = DispatchWorkItem { [weak self] in self?.reloadTranscript() }
        transcriptReload = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.15, execute: work)
    }

    /// Draws the cached transcript as it is now: its captions, its words read again at the next pick, and the music's
    /// ducking under speech. Nothing changes when the lines are the same. The window's own Transcribe reads the file
    /// when it ends, so the events of its writes wait for that.
    func reloadTranscript() {
        guard !isTranscribing else { return }
        let before = zoom.captionLines
        let has = zoom.reloadCaptions()
        if has != hasTranscript { hasTranscript = has }
        guard zoom.captionLines != before else { return }
        awaitedWords = pickedSeconds
        lineWords = nil
        refreshFrame()
        if Self.transcriptAffectsSound(project) { rebuild() }
    }

    /// Replaces a word or phrase in every caption line (the REPL's replaceWords on the service, else
    /// `tools recorder replace-words`), one ⌘Z away.
    func replaceWords(find: String, replace: String) {
        let find = find.trimmingCharacters(in: .whitespaces)
        guard !find.isEmpty else { return }
        if let writesWords { return writesWords(.everywhere(find: find, replace: replace)) }
        movie("replaceWords", ["find": find, "replace": replace],
              argv: ["recorder", "replace-words", store.url.path, "--find", find, "--replace", replace]) { [weak self] result, _ in
            guard let self else { return }
            switch result {
            case let .success(value):
                let count = ((value as? [String: Any])?["replaced"] as? [Any])?.count
                self.show("“\(find)” → “\(replace)”: \(count.map { Plural.count($0, "line") + " changed" } ?? "replaced").", error: false)
            case let .failure(failure): self.show(failure.reason, error: true)
            }
        }
    }
}
