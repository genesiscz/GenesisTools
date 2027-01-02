import SwiftUI

/// How long a still part must be, typed in seconds. The field counts tenths, so half a second can be asked for.
struct IdleSecondsField: View {
    @Binding var seconds: Double
    let identifier: String
    /// What the removeIdle op takes: 0.5 to 600 s.
    static let range = 5...6000

    static func tenths(_ seconds: Binding<Double>) -> Binding<Int> {
        Binding(get: { Int((seconds.wrappedValue * 10).rounded()) }, set: { seconds.wrappedValue = Double($0) / 10 })
    }

    var body: some View {
        KitNumberField("Still parts longer than, in seconds", value: Self.tenths($seconds), in: Self.range, step: 5,
                       suffix: .text("s"), identifier: identifier, fractionDigits: 1)
    }
}

/// Still parts (nothing moves, nothing is heard): how long they must be and what happens to them, then one button.
struct StillPartsSection: View {
    @Bindable var model: EditorModel
    @AppStorage(EditorModel.idleMinKey) private var minSeconds = 2.0
    /// 0 cuts them; 4, 8 or 16 plays them that much faster.
    @AppStorage(EditorModel.idleSpeedKey) private var speed = 0

    var body: some View {
        let _ = RenderProbe.hit("recorder.stillPartsSection")
        VStack(alignment: .leading, spacing: 8) {
            SectionLabel(text: "Still parts", value: "nothing moves, nothing is heard")
            Text("Longer than").font(.system(size: 11.5)).foregroundStyle(RecorderPalette.dim)
            IdleSecondsField(seconds: $minSeconds, identifier: "recorder.clip.idleMin")
            Text("Then").font(.system(size: 11.5)).foregroundStyle(RecorderPalette.dim)
            GenSegmentedTabs("Then", items: [.init(0, "Cut"), .init(4, "4×"), .init(8, "8×"), .init(16, "16×")], selection: $speed,
                             minSegmentWidth: 44, identifier: "recorder.clip.idleSpeed", fillsWidth: true)
            WideButton(title: model.isRemovingIdle ? "Looking for Still Parts…"
                       : (speed == 0 ? "Cut still parts" : "Speed up still parts \(speed)×"),
                       systemImage: speed == 0 ? "wand.and.stars" : "forward.fill") {
                model.removeIdle(speed: speed == 0 ? nil : speed)
            }
            .disabled(model.isRemovingIdle)
            .instantTooltip(speed == 0
                            ? "Cuts every stretch of \(NumberWords.plain(minSeconds, 1)) s or more where the picture does not change and nothing is heard (⌘Z brings them back)"
                            : "Plays those stretches \(speed)× faster instead of cutting them, so the viewer sees time pass (⌘Z undoes it)")
            .accessibilityIdentifier("recorder.clip.speedIdle")
        }
    }
}

struct ClipInspector: View {
    @Bindable var model: EditorModel

    var body: some View {
        let _ = RenderProbe.hit("recorder.clipInspector")
        let placed = TimelineMap.placed(model.project)
        if case let .clip(id) = model.selection, let current = placed.first(where: { $0.clip.id == id }) {
            VStack(alignment: .leading, spacing: 8) {
                Text("Clip \(current.index + 1) of \(placed.count)").font(RecorderSkin.title)
                ClipTimes(placed: current)
            }
            ClipValues(model: model, clip: current.clip, count: placed.count)
        } else {
            VStack(alignment: .leading, spacing: 10) {
                Text("Clips").font(RecorderSkin.title)
                Text("Select a clip to change its speed or delete it. Drag its edges to trim. S splits the clip at the playhead.")
                    .font(.system(size: 12.5)).foregroundStyle(RecorderPalette.dim)
                    .fixedSize(horizontal: false, vertical: true)
                SectionLabel(text: Plural.count(placed.count, "clip"), value: formatClock(model.durationUs, tenths: true))
                WideButton(title: "Split at the playhead", systemImage: "scissors") { model.splitAtPlayhead() }
                    .instantTooltip("Splits the clip under the playhead in two (S)")
                StillPartsSection(model: model)
                WaitsSection(model: model) // fx B (round 4)
            }
        }
    }
}

struct ClipTimes: View {
    let placed: TimelineMap.Placed

    var body: some View {
        let _ = RenderProbe.hit("recorder.clipTimes")
        SectionLabel(text: "In the edit", value: shownRange(placed.outStartUs, placed.outEndUs))
        SectionLabel(text: "In the recording", value: shownRange(placed.clip.fromUs, placed.clip.toUs))
        SectionLabel(text: "Plays for", value: shownClock(placed.clip.outputDurationUs, tenths: true))
    }
}

/// The speed of one clip, and the way to split or delete it.
struct ClipValues: View {
    @Bindable var model: EditorModel
    let clip: EditProject.Clip
    let count: Int
    /// The page of the tool has this key in its head.
    var hasSplit = true
    /// 8× is what Speed Up Still Parts sets, so such a clip shows its own segment.
    private let speeds: [Double] = [0.5, 1, 1.5, 2, 4, 8]

    var body: some View {
        let _ = RenderProbe.hit("recorder.clipValues")
        let id = clip.id
        VStack(alignment: .leading, spacing: 8) {
            SectionLabel(text: "Speed", value: speedLabel(clip.speed))
            GenSegmentedTabs("Speed", items: speeds.map { .init($0, speedLabel($0)) },
                             selection: Binding(get: { clip.speed }, set: { model.setSpeed(id, $0) }),
                             minSegmentWidth: 38, identifier: "recorder.clip.speed", fillsWidth: true)
            if !speeds.contains(clip.speed) {
                Text(verbatim: "Plays at \(speedLabel(clip.speed)); pick a speed above to change it.")
                    .font(.system(size: 11.5)).foregroundStyle(RecorderPalette.dim)
            }
        }
        if hasSplit {
            WideButton(title: "Split at the playhead", systemImage: "scissors") { model.splitAtPlayhead() }
                .instantTooltip("Splits the clip under the playhead in two (S)")
        }
        WideButton(title: "Delete clip", systemImage: "trash", role: .destructive) { model.deleteSelection() }
            .disabled(count < 2)
            .instantTooltip("Deletes this clip from the edit (⌫); ⌘Z brings it back")
        if count < 2 {
            // A greyed button says why: the edit cannot lose its only clip.
            Text("The only clip stays. Split it first, then delete the part you do not want.")
                .font(.system(size: 11.5)).foregroundStyle(RecorderPalette.dim)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityIdentifier("recorder.clip.deleteReason")
        }
    }
}
