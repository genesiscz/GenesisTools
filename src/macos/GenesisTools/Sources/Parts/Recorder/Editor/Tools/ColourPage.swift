import AppKit
import CoreImage
import GenesisKit
import Observation
import SwiftUI

/// Colour: ready grades on the frame that stands there, then the five numbers, for the whole movie or for a stretch of it.
struct ColourPage: View {
    @Bindable var model: EditorModel
    let context: ToolContext

    var body: some View {
        let _ = RenderProbe.hit("recorder.colourPage")
        let stretch = context.chosen("colour").flatMap { id in model.project.grade?.stretches?.first { $0.id == id } }
        ToolPage(.colour, says: stretch.map { model.plays(fromUs: $0.startUs, toUs: $0.endUs) } ?? Self.name(model.colour(of: nil))) {
            ColourGrades(model: model, stretch: stretch)
        } chosen: {
            ColourNumbers(model: model, stretch: stretch)
        }
    }

    /// "Warm", "Your numbers", or nothing while the movie is as recorded.
    static func name(_ values: GradeValues) -> String? {
        values == .neutral ? nil : GradePreset.all.first { $0.values == values }?.title ?? "Your numbers"
    }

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

/// The ready grades, each drawn on the frame under the playhead. The classic look shows the same in its Style tab.
struct ColourGrades: View {
    let model: EditorModel
    let stretch: EditProject.Grade.Stretch?

    @State private var pictures = GradePictures()
    @State private var attempt = 0

    var body: some View {
        let _ = RenderProbe.hit("recorder.colourGrades")
        let values = model.colour(of: stretch)
        VStack(alignment: .leading, spacing: 6) {
            ToolTiles(GradePreset.all, chosen: GradePreset.all.first { $0.values == values }?.id, height: 54, title: \.title,
                      pick: { model.writeColour($0.values, stretch: stretch?.id) }) { preset in
                if let picture = pictures.graded[preset.id] { TransitionPicture.fill(picture) } else { Image(systemName: "camera.filters").foregroundStyle(.white.opacity(0.4)) }
            }
            .task(id: GradePictures.Order(subject: GradePictures.Subject(model), attempt: attempt)) { await pictures.show(model) }
            if let failure = pictures.failure {
                FailureInline(message: failure, outcome: "The pictures of the grades did not load", action: "Draw the ready grades on the frame", area: "recorder",
                              identifier: "recorder.colour.failure") { attempt += 1 }
            }
        }
    }
}

/// For all of the movie or for a stretch, the comparison, and the five numbers.
struct ColourNumbers: View {
    let model: EditorModel
    let stretch: EditProject.Grade.Stretch?

    @State private var keys = CompareKey()

    var body: some View {
        let _ = RenderProbe.hit("recorder.colourNumbers")
        let values = model.colour(of: stretch)
        VStack(alignment: .leading, spacing: 0) {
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
                        model.writeColour(changed, stretch: stretch?.id)
                    }
                }
            } trailing: {
                if values != .neutral {
                    Button("As recorded") { model.writeColour(.neutral, stretch: stretch?.id) }.buttonStyle(.genHoverPlain()).instantTooltip("Every number back to nothing")
                        .accessibilityIdentifier("recorder.colour.reset")
                }
            }
            if let stretch {
                StretchTimes(model: model, stretch: stretch)
                ToolSection {
                    Button(role: .destructive) { model.delete(.colour(stretch.id)) } label: { Label("Take the stretch out", systemImage: "trash") }
                        .buttonStyle(EditorKeyStyle(height: 34, fills: true)).instantTooltip("It plays with the colour of the whole movie (⌫)")
                        .accessibilityIdentifier("recorder.colour.delete")
                        .padding(.bottom, 4)
                }
            }
        }
        .background(WindowOfPage { keys.window = $0 })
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
        let span = model.newStretch(at: now)
        model.edit([.grade(EditOp.Grade(from: EditOpDiff.seconds(span.fromUs), to: EditOpDiff.seconds(span.toUs)))]) { before, after in
            let old = Set((before.grade?.stretches ?? []).map(\.id))
            if let made = after.grade?.stretches?.first(where: { !old.contains($0.id) }) { model.selection = .colour(made.id) }
        }
    }

}

extension EditorModel {
    /// What the page shows: the numbers of the stretch, else the ones of the whole movie.
    func colour(of stretch: EditProject.Grade.Stretch?) -> GradeValues { stretch?.values ?? project.grade?.all ?? .neutral }

    /// What a new stretch of colour takes: the range on the ruler, else the piece at the playhead. A movie in one piece is not a
    /// stretch of itself, so there it is three seconds from the playhead.
    func newStretch(at now: Int64) -> (fromUs: Int64, toUs: Int64) {
        if let range = timelineRange {
            return (TimelineMap.sourceTime(atOutput: range.fromUs, in: project), TimelineMap.sourceTime(atOutput: range.toUs, in: project))
        }
        if project.clips.count > 1, let clip = project.clips.first(where: { now >= $0.fromUs && now < $0.toUs }) { return (clip.fromUs, clip.toUs) }
        let new = TimelineMap.newSpan(atOutput: clock.outUs, lengthUs: 3_000_000, in: project)
        return (new.startUs, min(new.endUs, project.source.durationUs))
    }

    var colourStretch: EditProject.Grade.Stretch? {
        guard case let .colour(id) = selection else { return nil }
        return project.grade?.stretches?.first { $0.id == id }
    }

    func writeColour(_ values: GradeValues, stretch: String?) {
        setLooks { project in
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
}

private struct StretchTimes: View {
    let model: EditorModel
    let stretch: EditProject.Grade.Stretch

    var body: some View {
        let _ = RenderProbe.hit("recorder.stretchTimes")
        let times = PlayedTimes(model.project, startUs: stretch.startUs, endUs: stretch.endUs)
        ToolSection("When", value: model.plays(fromUs: stretch.startUs, toUs: stretch.endUs)) {
            ToolNumbers([
                InspectorRow("recorder.colour.from", "From", .number(.init(times.from, in: 0...max(0.01, times.whole - 0.1), step: 0.05, words: NumberWords.seconds) { value in
                    change { ($0.startUs, $0.endUs) = times.moved(toUs: PlayedTimes.us(value)) }
                }), help: "The second of the movie where it starts"),
                InspectorRow("recorder.colour.lasts", "Lasts", .number(.init(times.lasts, in: 0.1...max(0.2, times.whole - times.from), step: 0.05, words: NumberWords.seconds) { value in
                    change { $0.endUs = times.end(afterUs: PlayedTimes.us(value)) }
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
        let _ = RenderProbe.hit("recorder.compareButton")
        Text(verbatim: "Hold to see it as recorded (\\)")
            .font(.system(size: 12.5, weight: .semibold, design: .rounded)).foregroundStyle(RecorderPalette.text)
            .frame(maxWidth: .infinity, minHeight: 34)
            .background(RecorderPalette.well, in: RoundedRectangle(cornerRadius: 11, style: .continuous))
            .contentShape(Rectangle())
            .gesture(DragGesture(minimumDistance: 0).updating($isHeld) { _, held, _ in held = true })
            .onChange(of: isHeld) { _, held in model.showAsRecorded(held) }
            .accessibilityLabel("See it as recorded").accessibilityAddTraits(.isButton).accessibilityIdentifier("recorder.colour.before")
            .accessibilityAction { model.showAsRecorded(!model.zoom.showsAsRecorded) }
            .genHoverEffect(cornerRadius: 11)
    }
}

/// Gives the window that the page stands in.
private struct WindowOfPage: NSViewRepresentable {
    let found: (NSWindow?) -> Void

    final class Reader: NSView {
        var found: ((NSWindow?) -> Void)?
        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            found?(window)
        }
    }

    func makeNSView(context: Context) -> Reader {
        let view = Reader()
        view.found = found
        return view
    }

    func updateNSView(_ view: Reader, context: Context) { view.found = found }
}

/// The key that is held for the comparison, while the page is open. Only a press in its own window starts it, and the
/// release of that press always ends it, whatever is held or typed into by then.
@MainActor
final class CompareKey {
    struct Press {
        let isDown: Bool
        let characters: String?
        let keyCode: UInt16
        var modifiers: NSEvent.ModifierFlags = []
        var isRepeat = false
        let window: AnyObject?
        var isTyping = false
    }

    weak var window: AnyObject?
    private(set) var held: UInt16?
    private var monitor: Any?
    private var lost: NSObjectProtocol?

    /// True when the press was for the comparison, and goes no further.
    func take(_ press: Press, show: (Bool) -> Void) -> Bool {
        guard press.isDown else {
            guard held == press.keyCode else { return false }
            release(show)
            return true
        }
        guard press.characters == "\\", press.modifiers.intersection([.command, .option, .control]).isEmpty, !press.isTyping,
              window == nil || press.window === window else { return false }
        if !press.isRepeat {
            held = press.keyCode
            show(true)
        }
        return true
    }

    func release(_ show: (Bool) -> Void) {
        guard held != nil else { return }
        held = nil
        show(false)
    }

    func install(_ model: EditorModel) {
        remove()
        monitor = NSEvent.addLocalMonitorForEvents(matching: [.keyDown, .keyUp]) { [weak self, weak model] event in
            guard let self, let model else { return event }
            let press = Press(isDown: event.type == .keyDown, characters: event.charactersIgnoringModifiers, keyCode: event.keyCode, modifiers: event.modifierFlags,
                              isRepeat: event.type == .keyDown && event.isARepeat, window: event.window, isTyping: event.window?.firstResponder is NSText)
            return take(press, show: { model.showAsRecorded($0) }) ? nil : event
        }
        // A window that loses the keys may never see the release.
        lost = NotificationCenter.default.addObserver(forName: NSWindow.didResignKeyNotification, object: nil, queue: .main) { [weak self, weak model] note in
            MainActor.assumeIsolated {
                guard let self, let model, (note.object as AnyObject?) === self.window else { return }
                self.release { model.showAsRecorded($0) }
            }
        }
    }

    func remove() {
        if let monitor { NSEvent.removeMonitor(monitor) }
        monitor = nil
        if let lost { NotificationCenter.default.removeObserver(lost) }
        lost = nil
        held = nil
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
final class GradePictures {
    struct Order: Equatable {
        let subject: Subject
        let attempt: Int
    }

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
    private(set) var failure: String?

    func show(_ model: EditorModel) async {
        // A hand that drags or a playhead that runs asks for pictures only when it rests.
        if !graded.isEmpty { try? await Task.sleep(for: .milliseconds(250)) }
        guard !Task.isCancelled else { return }
        let subject = Subject(model), cursor = model.cursor
        do {
            let drawn = try await Self.draw(subject, cursor: cursor)
            guard !Task.isCancelled, !drawn.isEmpty else { return }
            (graded, failure) = (drawn, nil)
        } catch {
            guard !Task.isCancelled, !(error is CancellationError) else { return }
            HubPerf.log("recorder.colour.pictures failed at \(subject.atUs) µs: \(error.localizedDescription)")
            // The pictures of an older frame would look like the ones of this one.
            (graded, failure) = ([:], error.localizedDescription)
        }
    }

    nonisolated private static func draw(_ subject: Subject, cursor: CursorTrack?) async throws -> [String: CGImage] {
        guard let frame = try await stillFrames(project: subject.project, atOutput: [subject.atUs], zoom: ZoomState(project: subject.project, cursor: cursor), maxHeight: 200).first else { return [:] }
        let context = CIContext(options: [.cacheIntermediates: false]), picture = CIImage(cgImage: frame)
        return Dictionary(uniqueKeysWithValues: GradePreset.all.compactMap { preset in
            context.createCGImage(preset.values.draw(on: picture), from: picture.extent).map { (preset.id, $0) }
        })
    }
}
