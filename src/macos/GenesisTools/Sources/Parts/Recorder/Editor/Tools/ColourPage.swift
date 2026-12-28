import AppKit
import CoreImage
import Observation
import SwiftUI

/// Colour: ready grades on the frame that stands there, then the five numbers, for the whole movie or for a stretch of it.
struct ColourPage: View {
    @Bindable var model: EditorModel
    let context: ToolContext

    @State private var pictures = GradePictures()
    @State private var keys = CompareKey()

    var body: some View {
        let stretches = model.project.grade?.stretches ?? []
        let stretch = context.chosen("colour").flatMap { id in stretches.first { $0.id == id } }
        let values = stretch?.values ?? model.project.grade?.all ?? .neutral
        ToolPage(.colour, says: stretch.map(Self.when) ?? Self.name(values)) {
            ToolTiles(GradePreset.all, chosen: GradePreset.all.first { $0.values == values }?.id, height: 54, title: \.title,
                      pick: { write($0.values, stretch?.id) }) { preset in
                if let picture = pictures.graded[preset.id] { TransitionPicture.fill(picture) } else { Image(systemName: "camera.filters").foregroundStyle(.white.opacity(0.4)) }
            }
        } chosen: {
            ToolSection {
                FittedLine("Colour for") {
                    GenSegmentedTabs("Colour for", items: [.init(false, "All of it"), .init(true, "A stretch")], selection: Binding(get: { stretch != nil }, set: { scope($0) }),
                                     minSegmentWidth: 64, identifier: "recorder.colour.scope")
                }
                CompareButton(model: model)
            }
            ToolSection {
                ForEach(GradeValues.fields, id: \.id) { field in
                    let isShare = field.id != "exposure"
                    ToolSlider(field.title, values[keyPath: field.path], in: field.range, step: 0.01, id: "recorder.colour.\(field.id)", help: field.help,
                               shownTimes: isShare ? 100 : 1, words: isShare ? NumberWords.percent : { "\(NumberWords.plain($0, 2)) EV" }) { next in
                        var changed = values
                        changed[keyPath: field.path] = next
                        write(changed, stretch?.id)
                    }
                }
            } trailing: {
                if values != .neutral {
                    Button("As recorded") { write(.neutral, stretch?.id) }.buttonStyle(.genHoverPlain()).instantTooltip("Every number back to nothing")
                        .accessibilityIdentifier("recorder.colour.reset")
                }
            }
            if let stretch {
                StretchTimes(model: model, stretch: stretch)
                ToolSection {
                    Button(role: .destructive) { model.deleteSelection() } label: { Label("Take the stretch out", systemImage: "trash") }
                        .buttonStyle(EditorKeyStyle(height: 34, fills: true)).instantTooltip("It plays with the colour of the whole movie (⌫)")
                        .accessibilityIdentifier("recorder.colour.delete")
                        .padding(.bottom, 4)
                }
            }
        }
        .task(id: GradePictures.Subject(model)) { await pictures.show(model) }
        .onAppear { keys.install(model) }
        .onDisappear {
            keys.remove()
            model.showAsRecorded(false)
        }
    }

    /// The whole movie, or one stretch: the one under the playhead, or a new one over the chosen time or clip.
    private func scope(_ isStretch: Bool) {
        guard isStretch else { return model.selection = .none }
        let now = TimelineMap.sourceTime(atOutput: model.clock.outUs, in: model.project)
        if let here = model.project.grade?.stretches?.last(where: { now >= $0.startUs && now < $0.endUs }) { return model.selection = .colour(here.id) }
        let span: (Int64, Int64)
        if let range = model.timelineRange {
            span = (TimelineMap.sourceTime(atOutput: range.fromUs, in: model.project), TimelineMap.sourceTime(atOutput: range.toUs, in: model.project))
        } else if let clip = model.project.clips.first(where: { now >= $0.fromUs && now < $0.toUs }) {
            span = (clip.fromUs, clip.toUs)
        } else {
            span = (now, min(model.project.source.durationUs, now + 3_000_000))
        }
        model.edit([.grade(EditOp.Grade(from: EditOpDiff.seconds(span.0), to: EditOpDiff.seconds(span.1)))]) { before, after in
            let old = Set((before.grade?.stretches ?? []).map(\.id))
            if let made = after.grade?.stretches?.first(where: { !old.contains($0.id) }) { model.selection = .colour(made.id) }
        }
    }

    private func write(_ values: GradeValues, _ stretch: String?) {
        model.setLooks { project in
            var grade = project.grade ?? EditProject.Grade()
            if let stretch {
                guard let index = grade.stretches?.firstIndex(where: { $0.id == stretch }) else { return }
                grade.stretches?[index].values = values
            } else {
                grade.all = values == .neutral ? nil : values
            }
            project.grade = grade.isEmpty ? nil : grade
        }
    }

    /// "Warm", "Your numbers", or nothing while the movie is as recorded.
    static func name(_ values: GradeValues) -> String? {
        values == .neutral ? nil : GradePreset.all.first { $0.values == values }?.title ?? "Your numbers"
    }

    static func when(_ stretch: EditProject.Grade.Stretch) -> String { "\(shownClock(stretch.startUs)) to \(shownClock(stretch.endUs))" }

    static func tool(_ model: EditorModel) -> EditorTool {
        EditorTool(.colour, owns: ["colour"], key: RecorderTools.key(.colour), says: { _ in
            let grade = model.project.grade, stretches = grade?.stretches?.count ?? 0
            let whole = name(grade?.all ?? .neutral).map { "\($0) for all" }
            let has = [whole, stretches == 0 ? nil : Plural.count(stretches, "stretch")].compactMap { $0 }
            return has.isEmpty ? "As it was recorded" : has.joined(separator: ", ")
        }, list: { context in
            let stretches = (model.project.grade?.stretches ?? []).sorted { ($0.startUs, $0.id) < ($1.startUs, $1.id) }
            return AnyView(ToolItems(.colour, title: EditorModel.all(stretches.count, "stretch"), items: stretches.map { stretch in
                model.item(.colour(stretch.id), name(stretch.values) ?? "As recorded", fromUs: stretch.startUs, toUs: stretch.endUs) {
                    model.edit([.ungrade(EditOp.Ungrade(id: stretch.id))])
                }
            }, context: context))
        }) { AnyView(ColourPage(model: model, context: $0)) }
    }
}

private struct StretchTimes: View {
    let model: EditorModel
    let stretch: EditProject.Grade.Stretch

    var body: some View {
        let whole = model.project.source.durationUs, start = Double(stretch.startUs) / 1_000_000, length = stretch.endUs - stretch.startUs
        ToolSection("When", value: model.plays(fromUs: stretch.startUs, toUs: stretch.endUs)) {
            ToolNumbers([
                InspectorRow("recorder.colour.from", "From", .number(.init(start, in: 0...max(0.01, Double(whole) / 1_000_000 - 0.1), step: 0.05, words: NumberWords.seconds) { value in
                    let from = Int64(value * 1_000_000)
                    change { ($0.startUs, $0.endUs) = (from, min(whole, from + length)) }
                }), help: "The second of the movie where it starts"),
                InspectorRow("recorder.colour.lasts", "Lasts", .number(.init(Double(length) / 1_000_000, in: 0.1...max(0.2, Double(whole) / 1_000_000 - start), step: 0.05, words: NumberWords.seconds) { value in
                    change { $0.endUs = min(whole, $0.startUs + Int64(value * 1_000_000)) }
                }), help: "How long it has this colour"),
            ], columns: 2)
        }
    }

    private func change(_ change: @escaping (inout EditProject.Grade.Stretch) -> Void) {
        model.setLooks { project in
            guard let index = project.grade?.stretches?.firstIndex(where: { $0.id == stretch.id }) else { return }
            change(&project.grade!.stretches![index])
        }
    }
}

/// Held down, the picture plays without any colour: the way it was recorded. The key \\ does the same.
private struct CompareButton: View {
    let model: EditorModel
    @GestureState private var isHeld = false

    var body: some View {
        Text(verbatim: "Hold to see it as recorded (\\)")
            .font(.system(size: 12.5, weight: .semibold, design: .rounded)).foregroundStyle(RecorderPalette.text)
            .frame(maxWidth: .infinity, minHeight: 34)
            .background(RecorderPalette.well, in: RoundedRectangle(cornerRadius: 11, style: .continuous))
            .contentShape(Rectangle())
            .gesture(DragGesture(minimumDistance: 0).updating($isHeld) { _, held, _ in held = true })
            .onChange(of: isHeld) { _, held in model.showAsRecorded(held) }
            .accessibilityLabel("See it as recorded").accessibilityAddTraits(.isButton).accessibilityIdentifier("recorder.colour.before")
            .accessibilityAction { model.showAsRecorded(!model.zoom.showsAsRecorded) }
    }
}

/// The key that is held for the comparison, while the page is open.
@MainActor
private final class CompareKey {
    private var monitor: Any?

    func install(_ model: EditorModel) {
        remove()
        monitor = NSEvent.addLocalMonitorForEvents(matching: [.keyDown, .keyUp]) { [weak model] event in
            guard event.charactersIgnoringModifiers == "\\", event.modifierFlags.intersection([.command, .option, .control]).isEmpty,
                  !(event.window?.firstResponder is NSText), let model else { return event }
            if !event.isARepeat { model.showAsRecorded(event.type == .keyDown) }
            return nil
        }
    }

    func remove() {
        if let monitor { NSEvent.removeMonitor(monitor) }
        monitor = nil
    }
}

extension EditorModel {
    func showAsRecorded(_ on: Bool) {
        guard zoom.showsAsRecorded != on else { return }
        zoom.showsAsRecorded = on
        refreshFrame()
    }
}

/// The frame under the playhead, without words, once as each ready grade draws it.
@MainActor
@Observable
private final class GradePictures {
    /// What the pictures depend on: the frame, and the edit without its colour.
    struct Subject: Equatable {
        let atUs: Int64
        let project: EditProject

        @MainActor init(_ model: EditorModel) {
            // Half a second apart: a playing movie does not draw them over and over.
            atUs = model.clock.outUs / 500_000 * 500_000
            var plain = model.project
            plain.grade = nil
            plain.texts = nil
            plain.captions = nil
            plain.revision = 0
            project = plain
        }
    }

    private(set) var graded: [String: CGImage] = [:]

    func show(_ model: EditorModel) async {
        // A hand that drags or a playhead that runs asks for pictures only when it rests.
        if !graded.isEmpty { try? await Task.sleep(for: .milliseconds(250)) }
        guard !Task.isCancelled else { return }
        let subject = Subject(model), cursor = model.cursor
        let drawn = await Self.draw(subject, cursor: cursor)
        guard !Task.isCancelled, !drawn.isEmpty else { return }
        graded = drawn
    }

    nonisolated private static func draw(_ subject: Subject, cursor: CursorTrack?) async -> [String: CGImage] {
        do {
            guard let frame = try await stillFrames(project: subject.project, atOutput: [subject.atUs], zoom: ZoomState(project: subject.project, cursor: cursor), maxHeight: 200).first else { return [:] }
            let context = CIContext(options: [.cacheIntermediates: false]), picture = CIImage(cgImage: frame)
            return Dictionary(uniqueKeysWithValues: GradePreset.all.compactMap { preset in
                context.createCGImage(preset.values.draw(on: picture), from: picture.extent).map { (preset.id, $0) }
            })
        } catch {
            HubPerf.log("recorder.colour.pictures failed at \(subject.atUs) µs: \(error.localizedDescription)")
            return [:]
        }
    }
}
