import SwiftUI

/// Still parts (nothing moves, nothing is heard): how long they must be and what happens to them, then one button.
struct StillPartsSection: View {
    @Bindable var model: EditorModel
    @AppStorage(EditorModel.idleMinKey) private var minSeconds = 2.0
    /// 0 cuts them; 4, 8 or 16 plays them that much faster.
    @AppStorage(EditorModel.idleSpeedKey) private var speed = 0

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            SectionLabel(text: "Still parts", value: "nothing moves, nothing is heard")
            Text("Longer than").font(.system(size: 11.5)).foregroundStyle(RecorderPalette.dim)
            GenSegmentedTabs("Longer than", items: [.init(1.0, "1 s"), .init(2.0, "2 s"), .init(5.0, "5 s")], selection: $minSeconds,
                             minSegmentWidth: 44, identifier: "recorder.clip.idleMin", fillsWidth: true)
            Text("Then").font(.system(size: 11.5)).foregroundStyle(RecorderPalette.dim)
            GenSegmentedTabs("Then", items: [.init(0, "Cut"), .init(4, "4×"), .init(8, "8×"), .init(16, "16×")], selection: $speed,
                             minSegmentWidth: 44, identifier: "recorder.clip.idleSpeed", fillsWidth: true)
            WideButton(title: model.isRemovingIdle ? "Looking for Still Parts…"
                       : (speed == 0 ? "Cut Still Parts" : "Speed Up Still Parts \(speed)×"),
                       systemImage: speed == 0 ? "wand.and.stars" : "forward.fill") {
                model.removeIdle(speed: speed == 0 ? nil : speed)
            }
            .disabled(model.isRemovingIdle)
            .instantTooltip(speed == 0
                            ? "Cuts every stretch of \(Int(minSeconds)) s or more where the picture does not change and nothing is heard (⌘Z brings them back)"
                            : "Plays those stretches \(speed)× faster instead of cutting them, so the viewer sees time pass (⌘Z undoes it)")
            .accessibilityIdentifier("recorder.clip.speedIdle")
        }
    }
}

struct ClipInspector: View {
    @Bindable var model: EditorModel

    var body: some View {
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
                WideButton(title: "Split at Playhead", systemImage: "scissors") { model.splitAtPlayhead() }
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
            WideButton(title: "Split at Playhead", systemImage: "scissors") { model.splitAtPlayhead() }
                .instantTooltip("Splits the clip under the playhead in two (S)")
        }
        WideButton(title: "Delete Clip", systemImage: "trash", role: .destructive) { model.deleteSelection() }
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
