import SwiftUI

/// No new stream came in. The page is not empty for that: it shows the clips that are ready to go out, and the questions that
/// wait for him.
struct QuietToday: View {
    let shell: ShellModel
    let today: ClipsToday
    let size: CGSize
    @Environment(\.clipsSkin) private var skin
    @ClipsMoves private var moves

    var body: some View {
        let _ = RenderProbe.hit("clips.quietToday")
        let width = size.width - ClipsMeasure.edge * 2, kept = shell.kept
        ScrollViewReader { reader in
            PageScroll {
                VStack(alignment: .leading, spacing: 0) {
                    HStack(spacing: 12) {
                        PageTitle(kept.isEmpty ? isWorking ? "Clips are on the way" : "Nothing new" : kept.count == 1 ? "1 clip is ready" : "\(kept.count) clips are ready", size: 46)
                        Spacer(minLength: 0)
                        UndoKey(shell: shell)
                        if !kept.isEmpty { Button { shell.planWeek() } label: { KeyLabel(title: "Plan the week", letter: "⏎") }.buttonStyle(.clipsKey(.main)).instantTooltip("Give each one a day on Posting") }
                    }
                    Text(verbatim: lead).font(ClipsFont.read(15)).foregroundStyle(skin(.second)).padding(.top, 8)
                    if let held = shell.heldWords { HeldRow(words: held) { shell.panel.pause(false) }.padding(.top, 18) }
                    ForEach(today.asks.filter { $0.isUrgent }) { AskRow(shell: shell, ask: $0).padding(.top, 16) }
                    TodayFoot(shell: shell, today: today, width: width).padding(.top, 18)
                    if !kept.isEmpty { CardRows(shell: shell, cards: kept, width: width, size: ClipsMeasure.card, setting: .ready).padding(.top, 50) }
                }
                .padding(.horizontal, ClipsMeasure.edge)
                .padding(.top, 26)
                .padding(.bottom, 28)
                .frame(width: size.width, alignment: .leading)
            }
            .onChange(of: shell.walked) { if let id = shell.chosen { withAnimation(moves.animation(ClipsMotion.release)) { reader.scrollTo(id) } } }
        }
    }

    /// The first stream is looked through at this moment, and "Nothing new" would say that nothing happens.
    private var isWorking: Bool { shell.work.prepareRuns.contains { $0.state == .running } }

    private var lead: String {
        if shell.kept.isEmpty, isWorking { return "\(shell.activity.say). Each clip shows here as soon as it is ready." }
        let live = shell.streamers.first { $0.live }.map { "\($0.name) is live now." }
        let new = shell.streamers.contains { $0.watched } ? "No stream ended since you last looked." : "No new stream."
        return [live ?? new, shell.kept.isEmpty ? nil : shell.kept.count == 1 ? "This one waits for its day." : "These wait for their day."].compactMap { $0 }.joined(separator: " ")
    }
}

/// What a person has put off with "Not now". The question comes back when it is about something else.
extension ShellModel {
    private static let putOffKey = "clips.asksPutOff"

    func quietAsks(_ today: ClipsToday) -> [ClipsAsk] { today.asks.filter { !$0.isUrgent && !putOff.contains($0.key) } }

    func putOff(_ ask: ClipsAsk) {
        putOff.insert(ask.key)
        // A set has no order, so the order of the saved list says which ones are the newest.
        let saved = (work.defaults.stringArray(forKey: Self.putOffKey) ?? []).filter { $0 != ask.key }
        work.defaults.set(Array((saved + [ask.key]).suffix(60)), forKey: Self.putOffKey)
    }

    static func savedPutOff(_ defaults: UserDefaults) -> Set<String> { Set(defaults.stringArray(forKey: putOffKey) ?? []) }
}
