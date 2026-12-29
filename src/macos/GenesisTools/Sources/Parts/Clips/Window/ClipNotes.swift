import SwiftUI

/// What else Claude can write down about a clip: rare words, a thought in a pause, and claims that a person checks.
struct ClipNotes: View {
    let model: ClipsWindowModel
    let detail: ClipsDetail
    @Environment(\.clipsSkin) private var skin

    private static let kinds: [(kind: ClipsAPI.Notes.Kind, title: String, about: String)] = [
        (.cards, "Rare words", "A card explains a word that not everybody knows"), (.voice, "Thoughts", "A thought for a pause"), (.claims, "Is it true?", "What he claims, for you to check"),
    ]

    var body: some View {
        let _ = RenderProbe.hit("clips.clipNotes")
        VStack(alignment: .leading, spacing: 10) {
            PartTitle("What else is in it", size: 17)
            HStack(spacing: 8) {
                // lint-rules-ignore: short list (three kinds of notes)
                ForEach(Self.kinds, id: \.title) { row in
                    let isAsking = isAsking(row.kind)
                    Button { model.askClaude(for: row.kind) } label: {
                        HStack(spacing: 7) {
                            if isAsking { ProgressView().controlSize(.mini) }
                            Text(verbatim: row.title)
                        }
                    }
                    .buttonStyle(.clipsKey()).disabled(isAsking).instantTooltip("\(row.about). \(HookIdeas.leaves)").accessibilityLabel("Ask Claude: \(row.title)")
                }
            }
            ForEach(detail.notes?.cards ?? [], id: \.word) { card in found("\(card.word): \(card.gloss)") }
            ForEach(detail.notes?.voice ?? [], id: \.text) { thought in found("\(ClipsTime.clock(thought.atSec)) \(thought.text)") }
            ForEach(detail.notes?.claims ?? [], id: \.claim) { claim in
                ClaimRow(model: model, claim: claim, check: detail.notes?.checks.first { $0.claim == claim.claim })
            }
            if detail.notes == nil { Text("Claude looks for one of these in the words of the clip.").font(ClipsFont.read(13)).foregroundStyle(skin(.second)).fixedSize(horizontal: false, vertical: true) }
        }
    }

    private func isAsking(_ kind: ClipsAPI.Notes.Kind) -> Bool {
        model.jobs.contains { $0.kind == "clip.notes" && $0.target.clipId == detail.clip.id && $0.target.url == kind.rawValue }
    }

    /// Cards and thoughts are effects too, so they stand in the list of ideas; here a person reads them.
    private func found(_ words: String) -> some View { Text(verbatim: words).font(ClipsFont.read(13)).foregroundStyle(skin(.text)).fixedSize(horizontal: false, vertical: true) }
}

/// One claim: a stamp needs a person's answer and the page that shows it.
private struct ClaimRow: View {
    let model: ClipsWindowModel
    let claim: ClipsNotes.Claim
    let check: ClipsNotes.Check?
    @Environment(\.clipsSkin) private var skin
    @State private var source = ""

    private var address: String? { AddressSheet.address(in: source)?.absoluteString }

    var body: some View {
        let _ = RenderProbe.hit("clips.claimRow")
        VStack(alignment: .leading, spacing: 5) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                // lint-rules-ignore: short list (at most 5 rows: notes-ask.ts takes no more claims)
                Button(ClipsTime.clock(claim.atSec)) {
                    model.player.seek(claim.atSec)
                    model.player.play()
                }
                .buttonStyle(.clipsKey(.quiet))
                .monospacedDigit()
                .accessibilityLabel("Play the claim at \(ClipsTime.clock(claim.atSec))")
                Text(verbatim: claim.claim).fixedSize(horizontal: false, vertical: true)
            }
            if let check {
                HStack(spacing: 6) {
                    Image(systemName: check.verdict == "true" ? "checkmark.seal.fill" : "xmark.seal.fill").foregroundStyle(check.verdict == "true" ? skin(.sound, .sign) : skin(.live))
                    Text(check.verdict == "true" ? "You said it is true" : "You said it is false").foregroundStyle(skin(.text))
                    if let page = URL(string: check.source) { Button("Open the page") { NSWorkspace.shared.open(page) }.buttonStyle(.clipsKey(.quiet)).instantTooltip(check.source) }
                }
            } else {
                HStack(spacing: 6) {
                    TextField("Source", text: $source, prompt: Text("The page that shows it")).labelsHidden().textFieldStyle(.plain).padding(.horizontal, 10).frame(height: 32).background(skin(.field), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                    Button("True") { answer(true) }.disabled(address == nil)
                    Button("False") { answer(false) }.disabled(address == nil)
                }
                .buttonStyle(.clipsKey())
            }
        }
        .font(ClipsFont.read(13))
        .foregroundStyle(skin(.text))
    }

    private func answer(_ isTrue: Bool) {
        if let address { model.check(claim, isTrue: isTrue, source: address) }
    }
}
