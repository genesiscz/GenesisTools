import SwiftUI

/// When an effect comes: its condition in words, its numbers to move, and how many moments of this clip match.
struct WhenSection: View {
    let model: ClipsWindowModel
    let chance: ClipsChance
    private var trial: ClipEdit.Trial? { model.edit.trial.flatMap { $0.effect == chance.effect ? $0 : nil } }

    var body: some View {
        let _ = RenderProbe.hit("clips.whenSection")
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text("Comes when").font(.subheadline.weight(.semibold))
                Spacer(minLength: 4)
                Text(verbatim: count).font(.callout.monospacedDigit()).foregroundStyle(moments.isEmpty ? .secondary : .primary)
                    .contentTransition(.numericText())
            }
            if let when = chance.when {
                Text(verbatim: Self.sentence(trial?.say ?? when.say)).font(.callout).fixedSize(horizontal: false, vertical: true)
                ForEach(when.params) { param in ParamControl(handle: model.handle(param, of: chance), labels: .above) }
            }
            // The reason of an effect that is there names its moment; without one it says what was missing.
            if trial == nil { Text(verbatim: chance.why).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true) }
        }
    }

    private var moments: [ClipsMoment] { trial?.moments ?? chance.moments }
    private var count: String { moments.isEmpty ? "Not in this clip" : "\(Plural.count(moments.count, "moment")) here" }

    static func sentence(_ say: String) -> String {
        let text = say.prefix(1).uppercased() + say.dropFirst()
        return text.last.map { ".!?".contains($0) } == true ? text : text + "."
    }
}

/// What a person can do with an effect beyond this clip.
struct EffectMenu: View {
    let model: ClipsWindowModel
    let proposal: ClipsProposal

    var body: some View {
        let _ = RenderProbe.hit("clips.effectMenu")
        if let params = proposal.params, !params.isEmpty {
            if let streamer = model.clip.value?.clip.streamer {
                Button("Use for All Clips of \(model.streamerName(streamer))") { model.keep(proposal, for: .streamer) }
            }
            Button("Use Always") { model.keep(proposal, for: .all) }
            Button("Reset") { model.reset(proposal) }.disabled(proposal.changed == false)
            Divider()
        }
        if proposal.may?.move == true, model.chance(of: proposal.effect)?.notByHand == nil { Button("Copy to the Playhead") { model.duplicateAtPlayhead(proposal) } }
        if model.isIn(proposal) {
            Button("Take Out of the Clip") { model.set(proposal, on: false) }
        } else if proposal.state == .proposed {
            Button("Drop This Idea") { model.decide(proposal: proposal.id, accept: false) }
        }
        if let streamer = model.clip.value?.clip.streamer {
            Button("Forget My Answers for \(model.streamerName(streamer))") { model.effects.forget(proposal.effect, of: streamer, name: model.streamerName(streamer)) }
        }
        Button("About This Effect") { model.goToEffect?(proposal.effect) }
    }
}
