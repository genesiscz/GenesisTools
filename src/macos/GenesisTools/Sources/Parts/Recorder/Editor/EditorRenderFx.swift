import SwiftUI

/// Round 4 fx-render: the Style tab's controls for transitions at cuts, the 3D tilt and the magnifier lenses. Each
/// change is drawn per frame from the project, so the preview shows it without a rebuild. The controls call the
/// EditorModel actions at the end of this file, which send each change to the recorder service as its op.
struct RenderFxSection: View {
    @Bindable var model: EditorModel

    var body: some View {
        let _ = RenderProbe.hit("recorder.renderFxSection")
        VStack(alignment: .leading, spacing: 10) {
            TransitionsControls(model: model)
            Divider().padding(.vertical, 4)
            TiltControls(model: model)
            Divider().padding(.vertical, 4)
            LensControls(model: model)
        }
    }

    /// How many joins (cuts) the edit has; a split alone is none.
    static func joinCount(_ project: EditProject) -> Int {
        let clips = project.clips.filter { $0.sourceDurationUs > 0 }
        return zip(clips, clips.dropFirst()).filter { $0.0.toUs != $0.1.fromUs }.count
    }
}

struct TransitionsControls: View {
    @Bindable var model: EditorModel

    var body: some View {
        let _ = RenderProbe.hit("recorder.transitionsControls")
        let current = model.project.transitions?.default ?? EditProject.Transition()
        let joins = RenderFxSection.joinCount(model.project)
        let own = model.project.transitions?.joins?.count ?? 0
        VStack(alignment: .leading, spacing: 8) {
            SectionLabel(text: "Transitions at cuts", value: joins == 0 ? nil : Plural.count(joins, "cut"))
            // Optional ids: a look of its own has none of these segments, so none of them is marked.
            GenSegmentedTabs("Transition", items: [.init(EditProject.TransitionKind?.some(.none), "None"), .init(.crossfade, "Fade"),
                                                   .init(.zoom, "Zoom"), .init(.blur, "Blur")],
                             selection: Binding(get: { current.kindShown }, set: { kind in if let kind { model.setTransitionKind(kind) } }),
                             minSegmentWidth: 44, identifier: "recorder.style.transition", fillsWidth: true)
                .instantTooltip("What every cut does: a hard cut (None), a crossfade, a zoom through, or a blurred wipe")
            if current.kindShown == nil {
                Text(verbatim: "The cuts play \(model.project.transitions?.shape(of: current)?.title ?? current.lookID).")
                    .font(.system(size: 11.5)).foregroundStyle(RecorderPalette.dim)
            }
            if current.kindShown != EditProject.TransitionKind.none {
                InspectorSlider("Length", words: NumberWords.ms, value: Double(current.ms), in: 100...1500,
                                id: "recorder.style.transitionLength", spoken: "Transition length") { value in
                    model.setTransitionLength(Int((value / 50).rounded()) * 50)
                }
            }
            if joins == 0 {
                Text("This edit has no cut yet. Each cut you make gets the transition.")
                    .font(.system(size: 11.5)).foregroundStyle(RecorderPalette.dim)
                    .fixedSize(horizontal: false, vertical: true)
            } else if own > 0 {
                Text(verbatim: "\(Plural.count(own, "cut")) has its own transition (set with the transition op).")
                    .font(.system(size: 11.5)).foregroundStyle(RecorderPalette.dim)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }
}

struct TiltControls: View {
    @Bindable var model: EditorModel

    var body: some View {
        let _ = RenderProbe.hit("recorder.tiltControls")
        let tilt = model.project.tilt
        VStack(alignment: .leading, spacing: 8) {
            SwitchRow("3D tilt", isOn: Binding(get: { tilt != nil }, set: { on in model.setTilt(on) }))
            .accessibilityIdentifier("recorder.style.tilt")
            .instantTooltip("Turns the framed picture slightly in 3D, drifting slowly, with a tilt in at the start and out at the end")
            if let tilt {
                InspectorSlider("Strength", words: NumberWords.percent, value: tilt.strength, in: 0...1, step: 1.0 / 20,
                                id: "recorder.style.tiltStrength", spoken: "Tilt strength") { value in
                    model.changeTilt { $0.strength = value }
                }
                SwitchRow("Drift", isOn: Binding(get: { tilt.drift }, set: { on in model.changeTilt { $0.drift = on } }))
                SwitchRow("Tilt in at the start", isOn: Binding(get: { tilt.tiltIn }, set: { on in model.changeTilt { $0.tiltIn = on } }))
                SwitchRow("Tilt out at the end", isOn: Binding(get: { tilt.tiltOut }, set: { on in model.changeTilt { $0.tiltOut = on } }))
                if model.project.frame == nil {
                    Text("Best with a frame: without one the picture tilts over black.")
                        .font(.system(size: 11.5)).foregroundStyle(RecorderPalette.dim)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
    }
}

struct LensControls: View {
    @Bindable var model: EditorModel

    var body: some View {
        let _ = RenderProbe.hit("recorder.lensControls")
        let lenses = model.project.lens?.items ?? []
        VStack(alignment: .leading, spacing: 8) {
            SectionLabel(text: "Magnifier lens", value: lenses.isEmpty ? nil : Plural.count(lenses.count, "lens", "lenses"))
            GhostButton("Add Lens at Playhead", symbol: "magnifyingglass.circle",
                        tooltip: model.cursor == nil ? "A 2 s lens in the middle of the picture" : "A 2 s lens that follows the cursor",
                        fullWidth: true, identifier: "recorder.style.addLens") { model.addLensAtPlayhead() }
            ForEach(Array(lenses.enumerated()), id: \.element.id) { index, lens in
                VStack(alignment: .leading, spacing: 6) {
                    HStack {
                        Text(verbatim: "Lens \(index + 1)").font(.system(size: 12.5, weight: .medium))
                        Text(verbatim: String(format: "%.1f–%.1f s", Double(lens.startUs) / 1_000_000, Double(lens.endUs) / 1_000_000))
                            .font(.system(size: 11.5).monospacedDigit()).foregroundStyle(RecorderPalette.dim)
                        Spacer(minLength: 4)
                        IconButton(systemName: "trash", tooltip: "Delete this lens", size: 11) { model.removeLens(lens.id) }
                    }
                    InspectorSlider("Magnification", words: { String(format: "%.1f×", $0) }, value: lens.magnification, in: 1.5...4, step: 1.0 / 10,
                                    spoken: "Lens \(index + 1) magnification") { value in
                        model.changeLens(lens.id) { $0.magnification = value }
                    }
                    InspectorSlider("Size", words: NumberWords.percent, value: lens.radius, in: 0.04...0.4, step: 1.0 / 100,
                                    spoken: "Lens \(index + 1) size") { value in model.changeLens(lens.id) { $0.radius = value } }
                    if model.cursor != nil {
                        SwitchRow("Follow the cursor", isOn: Binding(get: { lens.follow }, set: { on in model.changeLens(lens.id) { $0.follow = on } }))
                    }
                }
                .padding(.top, 4)
            }
        }
    }
}

/// The Style tab's fx-render actions. A transition, the tilt and a lens's fields change a copy of the edit (`change`),
/// and EditOpDiff names that change as the `transition`, `tilt` and `setLens` ops. Adding or deleting a lens is its own
/// op and its own undo step, as for every item: the service names a new lens.
extension EditorModel {
    func setTransitionKind(_ kind: EditProject.TransitionKind) {
        setLooks { project in
            var settings = project.transitions ?? EditProject.Transitions()
            settings.choose(kind)
            // Nothing to keep: a hard cut everywhere is the same as no settings.
            project.transitions = kind == .none && settings.joins == nil ? nil : settings
        }
    }

    func setTransitionLength(_ ms: Int) {
        setLooks { $0.transitions?.default.ms = ms }
    }

    func setTilt(_ on: Bool) {
        setLooks { $0.tilt = on ? ($0.tilt ?? EditProject.Tilt()) : nil }
    }

    func changeTilt(_ change: (inout EditProject.Tilt) -> Void) {
        setLooks { project in
            guard var tilt = project.tilt else { return }
            change(&tilt)
            project.tilt = tilt
        }
    }

    /// A 2 s lens from the playhead's source time, kept inside the movie; it follows the cursor when there is one.
    func addLensAtPlayhead() {
        let durationUs = project.source.durationUs
        let startUs = min(max(0, TimelineMap.sourceTime(atOutput: clock.outUs, in: project)), max(0, durationUs - 200_000))
        let endUs = min(durationUs, startUs + 2_000_000)
        edit([.lens(EditOp.Lens(from: EditOpDiff.seconds(startUs), to: EditOpDiff.seconds(endUs), follow: cursor != nil))])
    }

    func changeLens(_ id: String, _ change: (inout EditProject.LensItem) -> Void) {
        setLooks { project in
            guard var settings = project.lens, let index = settings.items.firstIndex(where: { $0.id == id }) else { return }
            change(&settings.items[index])
            project.lens = settings
        }
    }

    func removeLens(_ id: String) {
        edit([.unlens(EditOp.Unlens(id: id))])
    }
}
