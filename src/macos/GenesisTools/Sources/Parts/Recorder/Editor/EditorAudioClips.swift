import AppKit
import SwiftUI
import UniformTypeIdentifiers

// R4 voiceover clips, 8 music ducking: the Audio tab's voiceover list and the dip of the music under speech.

extension EditorModel {
    /// A sound file played from the playhead's source time (the `voiceover` op, which measures its length); one undo.
    func addVoiceover() {
        let panel = NSOpenPanel()
        panel.allowedContentTypes = [.audio]
        panel.canChooseDirectories = false
        panel.message = "A voiceover to play from the playhead"
        guard panel.runModal() == .OK, let url = panel.url else { return }
        let atUs = TimelineMap.sourceTime(atOutput: clock.outUs, in: project)
        let op: [String: Any] = ["op": "voiceover", "at": Double(atUs) / 1_000_000, "file": url.path,
                                 "label": url.deletingPathExtension().lastPathComponent]
        let json = (try? JSONSerialization.data(withJSONObject: op, options: [.sortedKeys])).map { String(decoding: $0, as: UTF8.self) } ?? "{}"
        applyOps(json) { [weak self] result in
            guard let self else { return }
            switch result {
            case .success: self.show("Added \(url.lastPathComponent) at \(formatClock(self.clock.outUs, tenths: true)). ⌘Z takes it back.", error: false)
            case let .failure(failure): self.show("The voiceover was not added: \(failure.reason)", error: true)
            }
        }
    }

    func removeVoiceover(_ id: String) {
        applyOps(#"{"id":"\#(id)","op":"unvoiceover"}"#) { [weak self] result in
            guard let self else { return }
            if case let .failure(failure) = result { self.show("The voiceover was not removed: \(failure.reason)", error: true) }
        }
    }

    /// The dB dip of the music; nil goes back to the music's older share.
    func setDucking(_ change: ((inout EditProject.Ducking) -> Void)?) {
        setAudio { audio in
            guard let change else {
                audio.ducking = nil
                return
            }
            var ducking = audio.ducking ?? EditProject.Ducking()
            change(&ducking)
            audio.ducking = ducking
        }
    }
}

/// How far the music drops under speech, in dB, and under what (the `ducking` op). Off keeps the share slider above.
struct DuckingSection: View {
    static let fadePresets = [0, 150, 300, 600, 1000]

    /// The dip-time tabs: the presets, and the stored value in its place when it is none of them (an agent's 3 s), so
    /// the tabs show the value the export uses instead of the nearest preset.
    static func fadeValues(_ fadeMs: Int) -> [Int] {
        fadePresets.contains(fadeMs) ? fadePresets : (fadePresets + [fadeMs]).sorted()
    }

    static func fadeLabel(_ fadeMs: Int) -> String {
        switch fadeMs {
        case 0: "Cut"
        case 1000: "1 s"
        default: fadeMs % 100 == 0 ? String(format: "%.1f s", Double(fadeMs) / 1000) : String(format: "%.2f s", Double(fadeMs) / 1000)
        }
    }

    @Bindable var model: EditorModel
    @GenReduceMotion private var reduceMotion

    var body: some View {
        let _ = RenderProbe.hit("recorder.duckingSection")
        let ducking = model.project.audio.ducking
        VStack(alignment: .leading, spacing: 8) {
            SwitchRow("Set the dip in dB", isOn: Binding(get: { ducking != nil }, set: { on in
                model.setDucking(on ? { _ in } : nil)
            }).disclosing(reduceMotion: reduceMotion))
            .instantTooltip("The music drops by a set number of decibels under speech, with its own fade time and sources")
            .accessibilityIdentifier("recorder.audio.ducking")
            if let ducking {
                VStack(alignment: .leading, spacing: 8) {
                InspectorSlider("Quieter by", words: { $0 == 0 ? "Off" : "\(Int($0.rounded())) dB" }, value: ducking.db, in: EditLimits.duckingDb,
                                id: "recorder.audio.ducking.db", spoken: "Music quieter under speech, in decibels") { value in
                    model.setDucking { $0.db = value.rounded() }
                }
                SectionLabel(text: "Dip and return", value: Self.fadeLabel(ducking.fadeMs))
                GenSegmentedTabs("Dip time", items: Self.fadeValues(ducking.fadeMs).map { GenSegmentedTabs<Int>.Item($0, Self.fadeLabel($0)) },
                                 selection: Binding(get: { ducking.fadeMs }, set: { value in model.setDucking { $0.fadeMs = value } }),
                                 minSegmentWidth: 40, identifier: "recorder.audio.ducking.fade", fillsWidth: true)
                SwitchRow("Under the transcript's lines", isOn: Binding(get: { ducking.transcript }, set: { on in model.setDucking { $0.transcript = on } }))
                    .accessibilityIdentifier("recorder.audio.ducking.transcript")
                SwitchRow("Under the voiceovers", isOn: Binding(get: { ducking.voiceovers }, set: { on in model.setDucking { $0.voiceovers = on } }))
                    .accessibilityIdentifier("recorder.audio.ducking.voiceovers")
                }
                .transition(.genReveal)
            }
        }
        .clipped()
    }
}

/// The voiceover clips: each with its time, where it plays, its volume and a remove button; one add button.
struct VoiceoverSection: View {
    @Bindable var model: EditorModel

    var body: some View {
        let _ = RenderProbe.hit("recorder.voiceoverSection")
        let clips = model.project.audio.voiceovers ?? []
        VStack(alignment: .leading, spacing: 8) {
            SectionLabel(text: "Voiceovers", value: clips.isEmpty ? nil : "\(clips.count)")
            ForEach(clips) { clip in
                VoiceoverRow(model: model, clip: clip)
            }
            WideButton(title: "Add a voiceover at the playhead…", systemImage: "waveform.badge.plus") {
                model.addVoiceover()
            }
            .instantTooltip("A narration file (mp3, wav, aiff) that plays from here; the music drops under it")
            .accessibilityIdentifier("recorder.audio.voiceover.add")
        }
    }
}

private struct VoiceoverRow: View {
    let model: EditorModel
    let clip: EditProject.Voiceover
    @State private var missing = false

    var body: some View {
        let _ = RenderProbe.hit("recorder.voiceoverRow")
        let plays = TimelineMap.outputTime(ofSource: clip.atUs, in: model.project)
        // A card's line plays where the export lays it: a card that went away or got shorter under it plays nothing.
        let cards = CardSpans(project: model.project, enabled: true)
        let hasCard = clip.card.map { $0 == .intro ? cards.intro != nil : cards.end != nil } ?? false
        let cardPlays = clip.card != nil && VoiceoverMix.exportPlacements(model.project, cards: cards)
            .contains { $0.clip.id == clip.id }
        let name = clip.label ?? URL(fileURLWithPath: clip.file).deletingPathExtension().lastPathComponent
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 6) {
                Image(systemName: missing ? "exclamationmark.triangle.fill" : "waveform")
                    .foregroundStyle(missing ? Color.orange : RecorderPalette.dim)
                    .accessibilityHidden(true)
                if missing {
                    Text(verbatim: name).lineLimit(1).truncationMode(.middle)
                        .instantTooltip("\(clip.file) is gone; it does not play")
                } else {
                    PathLabel(path: clip.file, font: .body, showIcons: false, title: name, color: Color.primary)
                }
                Spacer()
                if let card = clip.card {
                    // Round 3 (2026-11-08): a card's line plays only in the export, over its card.
                    Text(verbatim: hasCard
                        ? "\(card.rawValue) card +\(formatClock(clip.atUs, tenths: true))"
                        : "no \(card.rawValue) card")
                        .font(.system(size: 11.5).monospacedDigit())
                        .foregroundStyle(cardPlays ? RecorderPalette.dim : Color.orange)
                        .instantTooltip(!hasCard
                            ? "The edit has no \(card.rawValue) card, so it does not play"
                            : cardPlays
                                ? "Plays over the \(card.rawValue) card in the export; the preview has no cards"
                                : "It starts after the \(card.rawValue) card ends, so it does not play")
                } else {
                    Text(verbatim: plays.map { formatClock($0, tenths: true) } ?? "cut")
                        .font(.system(size: 11.5).monospacedDigit()).foregroundStyle(plays == nil ? Color.orange : RecorderPalette.dim)
                        .instantTooltip(plays == nil ? "Its start is in a cut part, so it does not play" : "Where it starts in the edited movie")
                }
                IconButton(systemName: "trash", tooltip: "Remove this voiceover") {
                    model.removeVoiceover(clip.id)
                }
                .accessibilityIdentifier("recorder.audio.voiceover.remove.\(clip.id)")
            }
            InspectorSlider("Volume", words: NumberWords.percent, value: clip.volume, in: 0...2, step: 0.01, spoken: "\(name) volume") { value in
                model.setAudio { audio in
                    guard let index = audio.voiceovers?.firstIndex(where: { $0.id == clip.id }) else { return }
                    audio.voiceovers?[index].volume = value
                }
            }
        }
        .accessibilityElement(children: .contain)
        .liveRow()
        .fileMissing(clip.file, into: $missing)
    }
}
