import AppKit
import GenesisKitEditing
import SwiftUI

/// One click for a common destination: it sets every choice below (format, codec, size, subtitle file, chapters),
/// which stay editable; the preset that matches the current choices shows a check mark.
struct ExportPreset {
    let name: String
    let symbol: String
    let detail: String
    let format: EditProject.ExportFormat?
    let codec: EditProject.Codec
    let maxHeight: Int
    /// The subtitle file it asks for when the movie has a transcript.
    let subtitles: EditProject.SubtitleFormat?
    let chapters: Bool?

    func set(_ settings: inout EditProject.ExportSettings, transcript: Bool) {
        settings.format = format
        settings.codec = codec
        settings.maxHeight = maxHeight
        settings.subtitles = transcript ? subtitles : nil
        settings.chapters = chapters
    }

    func matches(_ settings: EditProject.ExportSettings, transcript: Bool) -> Bool {
        var expected = settings
        set(&expected, transcript: transcript)
        return Self.written(expected) == Self.written(settings)
    }

    /// The export reads "MP4" and "no format", and "chapters" and "not said", as the same; so does the check mark.
    private static func written(_ settings: EditProject.ExportSettings) -> EditProject.ExportSettings {
        var settings = settings
        if settings.format == .mp4 { settings.format = nil }
        if settings.chapters == true { settings.chapters = nil }
        return settings
    }

    static let all: [ExportPreset] = [
        ExportPreset(name: "YouTube", symbol: "play.rectangle",
                     detail: "MP4, H.264 at 1080p, the markers as chapters, and an SRT subtitle file when the movie has a transcript",
                     format: nil, codec: .h264, maxHeight: 1080, subtitles: .srt, chapters: nil),
        ExportPreset(name: "Chat", symbol: "bubble.left", detail: "A small MP4 for Slack, Teams or a mail: H.264 at 720p, no subtitle file, no chapters",
                     format: nil, codec: .h264, maxHeight: 720, subtitles: nil, chapters: false),
        ExportPreset(name: "README GIF", symbol: "photo.on.rectangle", detail: "A GIF for a README or an issue: 10 fps, at most 960 pixels wide, no sound",
                     format: .gif, codec: .h264, maxHeight: 0, subtitles: nil, chapters: false),
        ExportPreset(name: "Archive", symbol: "archivebox", detail: "HEVC at the recording's full size with chapters: the best picture in the smallest file",
                     format: nil, codec: .hevc, maxHeight: 0, subtitles: nil, chapters: nil),
    ]
}

/// What `tools recorder check` found: things to fix first (red), then things to look at; Show moves the playhead there.
struct ExportIssues: View {
    let model: EditorModel

    var body: some View {
        let _ = RenderProbe.hit("recorder.exportIssues")
        if let failure = model.checkFailure {
            FailureInline(message: failure, outcome: "The export could not be checked", action: "Check the edit before an export",
                          area: "recorder", identifier: "recorder.export.check.failure", retry: { model.refreshIssues() })
        } else {
            found
        }
    }

    @ViewBuilder private var found: some View {
        let fixes = model.issues.filter(\.mustFix).count
        VStack(alignment: .leading, spacing: 6) {
            SectionLabel(text: fixes > 0 ? "Fix before you export" : "Look at before you export",
                         value: Plural.count(model.issues.count, "thing"))
            let fixable = model.issues.filter { $0.actionOps != nil }.count
            if fixable > 1 {
                PageKey("Fix all", symbol: "wand.and.stars",
                        tooltip: "Run the \(fixable) fixes below in one step (⌘Z undoes them all)",
                        identifier: "recorder.export.issue.fixAll") { model.fixAll() }
            }
            ForEach(Array(model.issues.enumerated()), id: \.element.id) { index, issue in
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Image(systemName: issue.mustFix ? "exclamationmark.triangle.fill" : "info.circle")
                        .foregroundStyle(issue.mustFix ? Color.red : RecorderPalette.dim)
                        .font(.system(size: 11.5))
                    // The message gets the whole width; its actions sit on a row under it, so two never squeeze it.
                    VStack(alignment: .leading, spacing: 6) {
                        Text(verbatim: issue.message)
                            .font(.system(size: 12))
                            .fixedSize(horizontal: false, vertical: true)
                            .frame(maxWidth: .infinity, alignment: .leading)
                        let shownAt = issue.at.flatMap { TimelineMap.outputTime(ofSource: Int64($0 * 1_000_000), in: model.project) }
                        let removable = issue.mustFix && issue.selection != nil && issue.action == nil
                        let action = issue.actionOps == nil ? nil : issue.action
                        // No empty row (and its gap) under an issue that has nothing to press.
                        if shownAt != nil || removable || action != nil {
                            HStack(spacing: 6) {
                                if let out = shownAt {
                                    PageKey("Show", symbol: "arrow.right.circle", tooltip: "Move the playhead there",
                                            identifier: "recorder.export.issue.show.\(index + 1)") { model.seek(out) }
                                } else if removable {
                                    PageKey("Remove", symbol: "trash", tooltip: "Remove it: it never shows (⌘Z brings it back)",
                                            identifier: "recorder.export.issue.remove.\(index + 1)") { model.remove(issue) }
                                }
                                if let action {
                                    PageKey(action.label, symbol: action.label == "Remove" ? "trash" : "wand.and.stars",
                                            tooltip: "\(issue.fix.map { "Runs \($0)" } ?? action.label) (⌘Z undoes it)",
                                            identifier: "recorder.export.issue.action.\(index + 1)") { model.runAction(issue) }
                                }
                            }
                        }
                    }
                }
                // Contain, not combine: a combined row would read as one element and hide its buttons from VoiceOver.
                .accessibilityElement(children: .contain)
            }
        }
        .padding(10)
        .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(fixes > 0 ? Color.red.opacity(0.07) : RecorderPalette.ink(0.07)))
    }
}

struct ExportInspector: View {
    @Bindable var model: EditorModel

    var body: some View {
        let _ = RenderProbe.hit("recorder.exportInspector")
        VStack(alignment: .leading, spacing: 12) {
            Text("Export").font(RecorderSkin.title).modifier(ExportCheck(model: model))
            if !model.issues.isEmpty || model.checkFailure != nil {
                ExportIssues(model: model)
            }
            SectionLabel(text: "Presets")
            ExportPresets(model: model)
            ExportFormatValues(model: model)
            ExportPartValues(model: model)
            ExportRun(model: model)
        }
    }
}

/// Asks what stands against an export, while its page is open.
struct ExportCheck: ViewModifier {
    let model: EditorModel

    func body(content: Content) -> some View {
        // Once the edit rests for 0.4 s after a save: a drag saves many revisions, and each check is a tools run.
        content.task(id: model.project.revision) {
            try? await Task.sleep(for: .milliseconds(400))
            if !Task.isCancelled { model.refreshIssues() }
        }
    }
}

extension EditorModel {
    /// The export's own size rule: its frame rate, a fixed size and the H.264 budget, so the labels match the file.
    var plannedExport: EditRenderer.OutputPlan {
        EditRenderer.plannedOutput(export: project.export, source: CGSize(width: project.source.width, height: project.source.height),
                                   aspect: project.frame?.aspect, nominalFps: sourceNominalFps)
    }
}

struct ExportPresets: View {
    @Bindable var model: EditorModel

    var body: some View {
        let _ = RenderProbe.hit("recorder.exportPresets")
        let settings = model.project.export
        LazyVGrid(columns: [GridItem(.flexible(), spacing: 8), GridItem(.flexible(), spacing: 8)], spacing: 8) {
            let transcript = !model.zoom.captionLines.isEmpty
            ForEach(ExportPreset.all, id: \.name) { preset in
                let active = preset.matches(settings, transcript: transcript)
                WideButton(title: preset.name, systemImage: active ? "checkmark" : preset.symbol) {
                    model.setExport { preset.set(&$0, transcript: transcript) }
                }
                .instantTooltip(preset.detail + (active ? " (the current settings)" : ""))
                .accessibilityLabel("\(preset.name) preset\(active ? ", active" : "")")
                .accessibilityIdentifier("recorder.export.preset.\(preset.name)")
            }
        }
    }
}

/// One choice of the file: beside its name in the colourful look, and under it over the whole width in the classic one.
private struct FileChoice<Tabs: View>: View {
    let title: String
    @ViewBuilder let tabs: (_ fillsWidth: Bool) -> Tabs

    var body: some View {
        let _ = RenderProbe.hit("recorder.exportFileChoice")
        if RecorderSkin.isCutout {
            ToolLine(title) { tabs(false) }
        } else {
            SectionLabel(text: title)
            tabs(true)
        }
    }
}

/// The file: its format, its codec, its size, and what goes with it.
struct ExportFormatValues: View {
    @Bindable var model: EditorModel
    private let heights: [Int] = [0, 2160, 1440, 1080, 720]

    var body: some View {
        let _ = RenderProbe.hit("recorder.exportFormatValues")
        let settings = model.project.export, plan = model.plannedExport
        FileChoice(title: "Format") { fills in
            GenSegmentedTabs("Format", items: EditProject.ExportFormat.allCases.map { .init($0, $0.title) },
                             selection: Binding(get: { settings.format ?? .mp4 }, set: { format in model.setExport { $0.format = format == .mp4 ? nil : format } }),
                             minSegmentWidth: 70, identifier: "recorder.export.format", fillsWidth: fills)
        }
        if let format = settings.format, format != .mp4 {
            Text(format == .gif ? "A GIF is 10 fps and at most 960 pixels wide, without sound." : "WebM is VP9 with Opus sound.")
                .font(.system(size: 11.5)).foregroundStyle(RecorderPalette.dim)
                .fixedSize(horizontal: false, vertical: true)
        }
        // A GIF has its own size and both converted formats their own codec, so those choices show for MP4 only.
        if (settings.format ?? .mp4) == .mp4 {
            FileChoice(title: "Codec") { fills in
                GenSegmentedTabs("Codec", items: [.init(EditProject.Codec.h264, "H.264"), .init(.hevc, "HEVC")],
                                 selection: Binding(get: { settings.codec }, set: { codec in model.setExport { $0.codec = codec } }),
                                 minSegmentWidth: fills ? 110 : 70, identifier: "recorder.export.codec", fillsWidth: fills)
            }
        }
        if settings.format != .gif {
            // A size at or above the recording's own is the same as Source, so it is not offered.
            let side = EditRenderer.canvasSide(source: CGSize(width: model.project.source.width, height: model.project.source.height),
                                               aspect: model.project.frame?.aspect)
            let offered = heights.filter { $0 == 0 || CGFloat($0) < side || $0 == settings.maxHeight }
            if offered.count > 1 {
                FileChoice(title: "Size") { fills in
                    GenSegmentedTabs("Size", items: offered.map { .init($0, $0 == 0 ? "Source" : ($0 == 2160 ? "4K" : "\($0)p")) },
                                     selection: Binding(get: { settings.maxHeight }, set: { value in model.setExport { $0.maxHeight = value } }),
                                     minSegmentWidth: 36, identifier: "recorder.export.size", fillsWidth: fills)
                }
            } else {
                // A small movie has no smaller size, and one key alone is no choice.
                FileChoice(title: "Size") { _ in Text("As recorded").font(.system(size: 12.5, weight: .semibold)).foregroundStyle(RecorderPalette.text) }
            }
            // A fixed size (the exportSettings op) wins over Size and the presets, so it says so and can be cleared.
            if let fixed = settings.size, fixed.width != nil || fixed.height != nil {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text(verbatim: "The edit asks for exactly \(Int(plan.canvas.width)) × \(Int(plan.canvas.height)); that wins over Size and the presets.")
                        .font(.system(size: 11)).foregroundStyle(RecorderPalette.dim)
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 0)
                    IconButton(systemName: "xmark.circle.fill", tooltip: "Clear the fixed size: Size and the presets decide again", size: 12) {
                        model.setExport { $0.size = nil }
                    }
                    .accessibilityIdentifier("recorder.export.clearSize")
                }
            }
        }
        // A GIF has no sound and no player for subtitles or chapters; WebM players read WebVTT; only an MP4 carries chapters.
        if settings.format != .gif {
            FileChoice(title: "Subtitle file") { fills in
                GenSegmentedTabs("Subtitle file", items: [.init(Optional<EditProject.SubtitleFormat>.none, "None"), .init(.srt, "SRT"), .init(.vtt, "WebVTT")],
                                 selection: Binding(get: { settings.subtitles }, set: { format in model.setExport { $0.subtitles = format } }),
                                 minSegmentWidth: 60, identifier: "recorder.export.subtitles", fillsWidth: fills)
                    .instantTooltip("A subtitle file beside the movie, from the transcript with your fixes, in the movie's time")
            }
        }
        if !model.markers.isEmpty && (settings.format ?? .mp4) == .mp4 {
            SwitchRow("Chapters from the markers", isOn: Binding(get: { settings.chapters != false }, set: { on in
                model.setExport { $0.chapters = on ? nil : false }
            }))
            .accessibilityIdentifier("recorder.export.chapters")
            .instantTooltip("An MP4 lists the recording's \(Plural.count(model.markers.count, "marker")) as chapters (QuickTime: View → Chapters)")
        }
        if settings.subtitles != nil, settings.format != .gif, model.zoom.captionLines.isEmpty {
            Text("This movie has no transcript yet. Transcribe it under Captions, or the export writes no subtitles.")
                .font(.system(size: 11.5)).foregroundStyle(RecorderPalette.dim)
                .fixedSize(horizontal: false, vertical: true)
        }
    }
}

/// How much of the edit is written, and what comes out of it.
struct ExportPartValues: View {
    @Bindable var model: EditorModel

    var body: some View {
        let _ = RenderProbe.hit("recorder.exportPartValues")
        let settings = model.project.export, plan = model.plannedExport
        let size = plan.canvas
        let movie = (settings.format ?? .mp4) == .mp4
        let part = model.exportPart
        let length = part.map { $0.toUs - $0.fromUs } ?? model.durationUs
        // A whole export plays its intro and end cards around the movie (a part has none). The file size estimate
        // keeps the movie's length: card frames are about 5 % of the file.
        let cards = part == nil ? CardSpans.cardsNote(model.project) : nil
        let fileLength = part == nil ? CardSpans.exportLengthUs(model.project) : length
        HStack {
            SectionLabel(text: "Part", value: part.map { formatClockRange($0.fromUs, $0.toUs) }
                ?? "Everything (\(formatClock(model.durationUs, tenths: true))\(cards == nil ? "" : " + cards"))")
            if part != nil {
                IconButton(systemName: "xmark.circle.fill", tooltip: "Export the whole edit again", size: 12) { model.clearPart() }
                    .accessibilityIdentifier("recorder.export.clearPart")
            }
        }
        if part == nil {
            HStack(spacing: 8) {
                WideButton(title: "Set In (I)") { model.markIn() }
                    .accessibilityIdentifier("recorder.export.markIn")
                WideButton(title: "Set Out (O)") { model.markOut() }
                    .accessibilityIdentifier("recorder.export.markOut")
            }
            Text("A part from In to Out exports alone; the edit stays whole.")
                .font(.system(size: 11)).foregroundStyle(RecorderPalette.dim)
                .fixedSize(horizontal: false, vertical: true)
        }
        let played = formatClock(fileLength, tenths: true)
        SectionLabel(text: "Output", value: movie ? "\(Int(size.width)) × \(Int(size.height)) · \(played)" : played).padding(.top, 6)
        if let cards {
            // On its own line: beside the size it broke the value in two.
            Text(verbatim: "With \(cards)").font(.system(size: 11)).foregroundStyle(RecorderPalette.dim).frame(maxWidth: .infinity, alignment: .trailing)
        }
        if movie {
            let bytes = EditExporter.estimatedBytes(size: size, lengthUs: length, codec: settings.codec, fps: plan.fps)
            SectionLabel(text: "File size", value: "about \(ByteFormat.file(bytes))")
                .instantTooltip("From screen exports of this kind (about 0.08 bits per pixel and frame, at the export's \(Int(plan.fps)) fps, HEVC 40 % less); a busy movie can be twice as large")
            if bytes > 25_000_000 {
                Text("Many chats take 25 MB at most: the Chat preset (720p) or a part from In to Out makes it smaller.")
                    .font(.system(size: 11)).foregroundStyle(Color.orange)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        if plan.budgetCapped && movie {
            Text(verbatim: "H.264 at \(Int(plan.fps)) fps stops at \(Int(size.width)) × \(Int(size.height)). HEVC keeps \(Int(plan.unbudgeted.width)) × \(Int(plan.unbudgeted.height)).")
                .font(.system(size: 11))
                .foregroundStyle(RecorderPalette.dim)
                .fixedSize(horizontal: false, vertical: true)
        }
    }
}

/// Where the file goes, what happens after it, and the key that starts it.
struct ExportRun: View {
    @Bindable var model: EditorModel
    /// Opinionated, so a setting: an export reveals its file in Finder by default (Finder then comes to the front).
    @AppStorage(EditorModel.revealAfterExportKey) private var revealAfterExport = true
    @AppStorage(EditorModel.copyAfterExportKey) private var copyAfterExport = false

    var body: some View {
        let _ = RenderProbe.hit("recorder.exportRun")
        let settings = model.project.export
        ExportFileRow(model: model, url: EditExporter.outputURL(for: model.project, format: settings.format ?? .mp4))
        if let progress = model.exportProgress {
            ProgressView(value: progress).progressViewStyle(.linear)
            HStack {
                Text(verbatim: "Exporting… \(Int(progress * 100))%").font(.system(size: 12).monospacedDigit()).foregroundStyle(RecorderPalette.dim)
                Spacer()
                if model.canCancelExport {
                    PageKey("Cancel", symbol: "xmark.circle", tooltip: "Stop the export; no file is written (Esc)",
                            identifier: "recorder.export.cancel") { model.cancelExport() }
                        .keyboardShortcut(.cancelAction)
                }
            }
        } else {
            SwitchRow("Copy to clipboard when done", isOn: $copyAfterExport)
                .instantTooltip("Puts the exported file on the clipboard, ready to paste into a chat or a mail")
                .accessibilityIdentifier("recorder.export.copy")
            SwitchRow("Show in Finder when done", isOn: $revealAfterExport)
                .accessibilityIdentifier("recorder.export.reveal")
            Button { model.export() } label: {
                Text(verbatim: "\((settings.format ?? .mp4) == .mp4 ? "Export movie" : "Export \(settings.format?.title ?? "")")   ⌘E")
                    .frame(maxWidth: .infinity, minHeight: 22)
            }
            .buttonStyle(.genPrimary())
            .keyboardShortcut("e", modifiers: .command)
            .accessibilityIdentifier("recorder.export.start")
        }
    }
}

/// Where the export goes: the file's name in full, its folder dim under it, Reveal, and Change… (a save panel).
private struct ExportFileRow: View {
    @Bindable var model: EditorModel
    let url: URL

    var body: some View {
        let _ = RenderProbe.hit("recorder.exportFileRow")
        HStack(alignment: .center, spacing: 8) {
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: url.lastPathComponent).font(.system(size: 12.5, weight: .medium)).lineLimit(2)
                PathLabel(path: url.deletingLastPathComponent().path, font: .system(size: 11), showIcons: false, color: RecorderPalette.dim)
            }
            Spacer(minLength: 4)
            IconButton(systemName: "folder", tooltip: "Show the folder in Finder", size: 12) {
                PathOpener.finder(url.deletingLastPathComponent().path)
            }
            PageKey("Change…", tooltip: "Another name or another folder", identifier: "recorder.export.change") { model.chooseExportFile() }
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Exports to \(url.path)")
    }
}
