import GenesisKitEditing
import SwiftUI

struct CaptionsInspector: View {
    @Bindable var model: EditorModel

    var body: some View {
        let _ = RenderProbe.hit("recorder.captionsInspector")
        Text("Captions and Shortcuts").font(RecorderSkin.title)
        ShortcutsSection(model: model)
        VStack(alignment: .leading, spacing: 10) {
            if model.hasTranscript {
                CaptionsSwitch(model: model)
                if model.project.captions?.show == true {
                    CaptionsPlace(model: model)
                    // R4 6 karaoke captions
                    CaptionsStyleSection(model: model)
                }
                CaptionLinesList(model: model)
            } else {
                TranscribeRow(model: model)
            }
        }
        // R4 10 progress bar and chapter strip
        ProgressBarSection(model: model)
        // R4 9 intro and end cards
        CardsSection(model: model)
    }
}

/// The ⌘ and ⌃ shortcuts pressed while it recorded, drawn on the picture.
struct ShortcutsSection: View {
    @Bindable var model: EditorModel

    var body: some View {
        let _ = RenderProbe.hit("recorder.shortcutsSection")
        if let track = model.cursor, !track.keys.isEmpty {
            VStack(alignment: .leading, spacing: 10) {
                let keys = model.project.keys
                SwitchRow("Show shortcuts", isOn: Binding(get: { keys?.show == true }, set: { on in
                    model.setLooks { project in
                        var next = project.keys ?? EditProject.Keys()
                        next.show = on
                        project.keys = next
                    }
                }))
                .instantTooltip("Draws the ⌘ and ⌃ shortcuts pressed while recording (\(Plural.count(track.keys.count, "press")))")
                .accessibilityIdentifier("recorder.style.keys")
                if let keys, keys.show {
                    GenSegmentedTabs("Shortcuts position", items: EditProject.CaptionPosition.allCases.map { .init($0, $0.rawValue.capitalized) },
                                     selection: Binding(get: { keys.position }, set: { value in model.setLooks { $0.keys?.position = value } }),
                                     minSegmentWidth: 60, identifier: "recorder.style.keysPosition", fillsWidth: true)
                    InspectorSlider("Shortcut size", words: NumberWords.share, value: keys.size, in: EditLimits.keysSize, step: 1.0 / 1000, aside: sizePixels(keys.size, model, .canvasShort, atLeast: 8),
                                    id: "recorder.style.keysSize") { value in model.setLooks { $0.keys?.size = value } }
                }
            }
        } else {
            VStack(alignment: .leading, spacing: 4) {
                SwitchRow("Show shortcuts", isOn: .constant(false)).disabled(true)
                Text(model.cursor == nil ? "This recording has no cursor track, so it kept no shortcuts."
                                         : "No ⌘ or ⌃ shortcut was pressed while it recorded.")
                    .font(.system(size: 11.5)).foregroundStyle(RecorderPalette.dim)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }
}

struct CaptionsSwitch: View {
    @Bindable var model: EditorModel
    var title = "Captions"

    var body: some View {
        let _ = RenderProbe.hit("recorder.captionsSwitch")
        SwitchRow(title, isOn: Binding(get: { model.project.captions?.show == true }, set: { on in
            model.setLooks { project in
                var next = project.captions ?? EditProject.Captions()
                next.show = on
                project.captions = next
            }
        }))
        .accessibilityLabel("Captions")
        .accessibilityIdentifier("recorder.style.captions")
    }
}

/// Where the captions stand and how large they are.
struct CaptionsPlace: View {
    @Bindable var model: EditorModel

    var body: some View {
        let _ = RenderProbe.hit("recorder.captionsPlace")
        if let captions = model.project.captions {
            GenSegmentedTabs("Captions position", items: EditProject.CaptionPosition.allCases.map { .init($0, $0.rawValue.capitalized) },
                             selection: Binding(get: { captions.position }, set: { value in model.setLooks { $0.captions?.position = value } }),
                             minSegmentWidth: 60, identifier: "recorder.style.captionsPosition", fillsWidth: true)
            InspectorSlider("Text size", words: NumberWords.share, value: captions.size, in: EditLimits.captionsSize, step: 1.0 / 1000, aside: sizePixels(captions.size, model, .canvasShort, atLeast: 8),
                            id: "recorder.style.captionsSize", spoken: "Caption text size") { value in
                model.setLooks { $0.captions?.size = value }
            }
        }
    }
}

/// For a movie without a transcript.
struct TranscribeRow: View {
    @Bindable var model: EditorModel

    var body: some View {
        let _ = RenderProbe.hit("recorder.transcribeRow")
        HStack {
            Text("Captions").font(.system(size: 13))
            Spacer()
            Button(model.isTranscribing ? "Transcribing…" : "Transcribe") { model.transcribe() }
                .buttonStyle(.genHoverPlain())
                .disabled(model.isTranscribing)
                .instantTooltip("Runs tools transcribe once; the spoken lines become captions that follow every cut")
                .accessibilityIdentifier("recorder.style.transcribe")
        }
    }
}

/// The transcript's lines, each editable: a click on the time seeks to it, the words can be corrected (kept in the
/// edit as a fix, so a new transcription keeps them), the scissors cut picked words out of the movie, and the eye hides
/// a line from the captions.
struct CaptionLinesList: View {
    @Bindable var model: EditorModel

    var body: some View {
        let _ = RenderProbe.hit("recorder.captionLinesList")
        VStack(alignment: .leading, spacing: 6) {
            ReplaceWordsRow(model: model)
            FillerCutRow(model: model)
            HStack {
                Text("Lines").font(.system(size: 12.5, weight: .medium))
                Spacer()
                Text(verbatim: CaptionLineRows.count(model)).font(.system(size: 11.5)).foregroundStyle(RecorderPalette.dim)
            }
            CaptionLineRows(model: model)
        }
        .padding(.top, 4)
    }
}

/// Replaces words in every line of the transcript.
struct ReplaceWordsRow: View {
    @Bindable var model: EditorModel
    @State private var find = ""
    @State private var replacement = ""

    var body: some View {
        let _ = RenderProbe.hit("recorder.replaceWordsRow")
        // A name the transcriber got wrong is wrong in every line: one replace fixes them all (one ⌘Z).
        SectionLabel(text: "Replace in every line")
        // AppKit fields: an agent's accessibility write reaches `find`, so Replace all enables for it too.
        PageField("Find words, e.g. a name it misheard", text: $find, label: "Find words", identifier: "recorder.captions.find")
        HStack(spacing: 6) {
            PageField("Replace with", text: $replacement, identifier: "recorder.captions.replace", onSubmit: {
                model.replaceWords(find: find, replace: replacement)
            })
            PageKey("Replace all", symbol: "text.badge.checkmark", tooltip: "Replace these words in every line (whole words, any case; ⌘Z takes it back)",
                    identifier: "recorder.captions.replaceAll") { model.replaceWords(find: find, replace: replacement) }
                .disabled(find.trimmingCharacters(in: .whitespaces).isEmpty)
        }
        .padding(.bottom, 4)
    }
}

/// The caption line that is heard at the playhead. Only the mark of a row reads it, so a playing movie draws two marks
/// at a change of the line and no list.
@Observable final class CaptionLineNow {
    fileprivate(set) var index: Int?

    static func index(in lines: [CaptionTrack.Line], atSourceUs: Int64) -> Int? {
        lines.firstIndex { ($0.fromUs..<max($0.fromUs, $0.toUs)).contains(atSourceUs) }
    }

    /// Reads the clock and draws nothing.
    fileprivate struct Watch: View {
        let model: EditorModel
        let clock: PlayheadClock
        let now: CaptionLineNow

        var body: some View {
            let _ = RenderProbe.hit("recorder.captionLineNowWatch")
            let at = CaptionLineNow.index(in: model.zoom.captionLines, atSourceUs: TimelineMap.sourceTime(atOutput: clock.outUs, in: model.project))
            Color.clear.onChange(of: at, initial: true) { now.index = at }.accessibilityHidden(true)
        }
    }

    fileprivate struct Mark: View {
        let now: CaptionLineNow
        let index: Int
        @Environment(\.editorSkin) private var skin

        var body: some View {
            let _ = RenderProbe.hit("recorder.captionLineNowMark")
            if now.index == index {
                RoundedRectangle(cornerRadius: 6, style: .continuous).fill(skin.colors.text.opacity(0.09))
                    .padding(.horizontal, -6).accessibilityHidden(true)
            }
        }
    }
}

/// The lines of the transcript, one row each.
struct CaptionLineRows: View {
    @Bindable var model: EditorModel
    @State private var now = CaptionLineNow()

    /// "14 lines", or "2 of 14 lines edited"
    static func count(_ model: EditorModel) -> String {
        let lines = Plural.count(model.zoom.captionLines.count, "line"), fixes = model.project.transcript?.fixes ?? [:]
        return fixes.isEmpty ? lines : "\(fixes.count) of \(lines) edited"
    }

    var body: some View {
        let _ = RenderProbe.hit("recorder.captionLineRows")
        let fixes = model.project.transcript?.fixes ?? [:]
        LazyVStack(alignment: .leading, spacing: 4) {
            ForEach(Array(model.zoom.captionLines.enumerated()), id: \.offset) { index, line in
                CaptionLineRow(shown(line, fix: fixes[EditProject.TranscriptSettings.key(line)]), actions: actions(line)) {
                    CaptionLineCutButton(model: model, line: line)
                }
                .background { CaptionLineNow.Mark(now: now, index: index) }
            }
        }
        .background { CaptionLineNow.Watch(model: model, clock: model.clock, now: now) }
    }

    /// A fix without words hides the line, and the row shows what was heard.
    private func shown(_ line: CaptionTrack.Line, fix: String?) -> CaptionLine {
        let plays = TimelineMap.outputTime(ofSource: line.fromUs, in: model.project)
        return .init(time: plays.map { formatClock($0) },
              words: fix == "" ? line.text : fix ?? line.text, heard: fix == nil ? nil : line.text, isHidden: fix == "",
              name: "Caption line at \(plays.map { formatClock($0) } ?? "a part that is cut out")")
    }

    private func actions(_ line: CaptionTrack.Line) -> CaptionLineActions {
        .init(go: {
            if let at = TimelineMap.outputTime(ofSource: line.fromUs, in: model.project) { model.seek(at) }
        }, write: { model.typeCaption(line, text: $0) }, restore: { model.fixCaption(line, text: nil) },
              hide: { model.fixCaption(line, text: $0 ? "" : nil) }, refusal: { EditLimits.captionFix.refusal($0) },
              refuse: { model.show($0, error: true) }, writesLater: model.writesWords != nil)
    }
}
