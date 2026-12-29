import SwiftUI

/// A clip that is still made, or whose making was stopped. The stage says what it lacks and how it goes on.
struct UnmadeNotice: View {
    let card: ClipCard
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.unmadeNotice")
        VStack(spacing: 0) {
            Snip(size: 96, mood: card.making == nil ? .sleeps : .works)
            Text(card.making == nil ? "Not ready yet" : "Being made now").font(ClipsFont.page(25)).foregroundStyle(skin(.text)).multilineTextAlignment(.center).padding(.top, 28)
            if let step = card.making.map({ "Step \($0.at) of \($0.of): \($0.what)" }) ?? card.step { Text(verbatim: step).font(ClipsFont.read(14)).lineSpacing(3).foregroundStyle(skin(.second)).multilineTextAlignment(.center).padding(.top, 8) }
            if let making = card.making {
                HStack(spacing: 8) { ForEach(1...max(1, making.of), id: \.self) { Circle().fill(skin($0 <= making.at ? .text : .third)).opacity($0 <= making.at ? 1 : 0.5).frame(width: 9, height: 9) } }.padding(.top, 18).accessibilityHidden(true)
            }
        }
        .padding(26)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        // The moment itself shows through, grey and far away, so the stage is never a black box.
        .background(skin(.field).opacity(card.still == nil ? 1 : 0.82))
        .accessibilityElement(children: .combine)
    }
}

struct UnmadeKeys: View {
    let shell: ShellModel
    let card: ClipCard

    var body: some View {
        let _ = RenderProbe.hit("clips.unmadeKeys")
        let isDropped = shell.stage(of: card) == .dropped
        HStack(spacing: 10) {
            Button { shell.decide(card.id, isDropped ? .new : .dropped) } label: { KeyLabel(title: isDropped ? "Back" : "Drop", letter: "D") }.buttonStyle(.clipsKey(.room, .large, fills: true))
            Button { shell.open(clip: card.id) } label: { KeyLabel(title: "Change", letter: "E") }.buttonStyle(.clipsKey(.room, .large, fills: true))
            if card.making != nil || shell.isAtWork(on: card) {
                Button("At work") { shell.showsWork = true }.buttonStyle(.clipsKey(.main, .large, fills: true))
            } else {
                Button("Make it ready") { shell.finish(card) }.buttonStyle(.clipsKey(.main, .large, fills: true)).instantTooltip("Its effects, its title and its preview")
            }
        }
    }
}

/// What happens with the clips of a stream that are not made yet.
enum StreamMaking: Equatable { case none, going, held, stopped, failed }

extension ShellModel {
    /// Only a job that runs or waits makes a clip. Everything else was stopped, and the page says so with the way on.
    func making(of stream: ClipsToday.Stream) -> StreamMaking {
        let unmade = Set(stream.unmade.map(\.id))
        guard !unmade.isEmpty else { return .none }
        let run = work.prepareRuns.first { $0.sourceId == stream.recordingId }
        let hasJob = work.jobs.contains { $0.isOpen && $0.kind == "prepare" && ($0.target.vodId == stream.recordingId || $0.target.clipId.map(unmade.contains) == true) }
        if hasJob || run?.state == .running { return activity.paused ? .held : .going }
        return run?.state == .failed ? .failed : .stopped
    }

    func goOn(with stream: ClipsToday.Stream) {
        if making(of: stream) == .held { return panel.pause(false) }
        // The same words start a stopped preparation again where it was. Without them each clip is made for itself.
        if let run = work.prepareRuns.first(where: { $0.sourceId == stream.recordingId }) { work.prepare(run.source) } else { stream.unmade.forEach(finish) }
    }

    func isAtWork(on card: ClipCard) -> Bool { work.jobs.contains { $0.isOpen && $0.target.clipId == card.id } }

    /// A step of a preparation began on another clip, or another step on the same one. The cards say which.
    func isNewStep(_ job: ClipsJob) -> Bool {
        guard job.kind == "prepare" else { return false }
        let now = job.isOpen ? "\(job.state.rawValue) \(job.target.url ?? "") \(job.target.clipId ?? "")" : nil
        defer { madeSteps[job.id] = now }
        return madeSteps[job.id] != now
    }

    /// Goes on with what a stopped preparation left out, for this clip alone.
    func finish(_ card: ClipCard) { work.prepare("clip:\(card.id)") }

    /// A key that cannot do anything now says why, and never just nothing.
    func refuse(_ card: ClipCard, _ what: String) {
        work.notice = .init(text: card.gone != nil ? "The movie of this clip is gone, so it cannot be \(what)." : "This clip is not ready yet, so it cannot be \(what). \(card.step ?? "")")
    }
}
