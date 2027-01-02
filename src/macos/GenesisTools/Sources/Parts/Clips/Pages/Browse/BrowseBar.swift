import SwiftUI

/// The foot of the page: what is chosen with the ways to take it, and what was taken, part by part.
struct BrowseBar: View {
    let model: BrowseModel
    @State private var takesPart = false
    @Environment(\.clipsSkin) private var skin

    private var clipsChosen: [(seconds: Double, url: String)] {
        model.face == .addresses
            ? model.chosenAddresses.filter { !$0.isStream }.map { ($0.durationSec ?? 0, $0.url) }
            : model.chosenClips.map { ($0.durationSec, $0.url) }
    }
    private var streamsChosen: Int { model.face == .addresses ? model.chosenAddresses.filter(\.isStream).count : model.chosenStreams.count }

    var body: some View {
        let _ = RenderProbe.hit("clips.browseBar")
        let clips = clipsChosen, streams = streamsChosen, shows = !model.openTakes.isEmpty || !model.momentJobs.isEmpty
        if !clips.isEmpty || streams > 0 || shows {
            VStack(alignment: .leading, spacing: 10) {
                if shows { BrowseTaken(model: model) }
                if !clips.isEmpty { clipWays(clips) }
                if streams > 0 { streamWays(streams) }
            }
            .padding(.horizontal, ClipsMeasure.edge)
            .padding(.vertical, 12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(skin(.field))
            .overlay(alignment: .top) { Rectangle().fill(skin(.hairline)).frame(height: 1) }
        }
    }

    private func clipWays(_ clips: [(seconds: Double, url: String)]) -> some View {
        let total = BrowseWords.total(clips.map(\.seconds).reduce(0, +))
        return HStack(spacing: 10) {
            Text(verbatim: "\(clips.count) \(clips.count == 1 ? "clip" : "clips"), \(total)").font(ClipsFont.name(14)).monospacedDigit().foregroundStyle(skin(.text))
            Spacer(minLength: 8)
            Button("Make clips of them") { Task { await model.takeClips(want: "clips") } }.buttonStyle(.clipsKey(.main, .large))
            Button("Make one video of them") { Task { await model.takeClips(want: "video") } }.buttonStyle(.clipsKey(.plain, .large))
        }
        .disabled(model.isTaking)
    }

    private func streamWays(_ count: Int) -> some View {
        HStack(spacing: 10) {
            Text(verbatim: "\(count) \(count == 1 ? "stream" : "streams")").font(ClipsFont.name(14)).foregroundStyle(skin(.text))
            Spacer(minLength: 8)
            Button("Find the moments") { Task { await model.findMoments() } }.buttonStyle(.clipsKey(.main, .large))
            if let stream = model.chosenStreams.first, count == 1, model.face == .channel {
                Button("Take a part") { takesPart = true }
                    .buttonStyle(.clipsKey(.plain, .large))
                    .popover(isPresented: $takesPart, arrowEdge: .top) { BrowsePartForm(model: model, stream: stream) { takesPart = false } }
            }
        }
        .disabled(model.isTaking)
    }
}

/// From and to, as the times of the player of the site.
private struct BrowsePartForm: View {
    let model: BrowseModel
    let stream: BrowseStream
    let done: () -> Void
    @State private var from = ""
    @State private var to = ""
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.browsePartForm")
        let start = BrowseWords.seconds(from), end = BrowseWords.seconds(to)
        let ready = start != nil && end != nil && end! > start! && end! <= stream.durationSec + 1
        VStack(alignment: .leading, spacing: 10) {
            Text("A part of this stream").font(ClipsFont.part(15))
            Text(verbatim: "Times as the player of the site shows them, for example 1:02:30. The stream is \(BrowseWords.length(stream.durationSec)) long.")
                .font(ClipsFont.read(12.5)).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            HStack(spacing: 8) {
                TextField("From", text: $from).frame(width: 96)
                TextField("To", text: $to).frame(width: 96)
                Spacer(minLength: 0)
                Button("Take it") {
                    guard let start, let end else { return }
                    Task { await model.takePart(of: stream, from: start, to: end) }
                    done()
                }
                .disabled(!ready)
                .keyboardShortcut(.defaultAction)
            }
        }
        .padding(14)
        .frame(width: 320)
    }
}

/// Every part of what was taken has its own state; one that failed says why and can be taken again.
private struct BrowseTaken: View {
    let model: BrowseModel
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.browseTaken")
        ScrollView(.vertical) {
            VStack(alignment: .leading, spacing: 8) {
                ForEach(model.openTakes) { take in group(take) }
                ForEach(model.momentJobs) { job in moments(job) }
            }
        }
        // The head and four rows; a longer list scrolls.
        .frame(maxHeight: 184)
        .fixedSize(horizontal: false, vertical: true)
    }

    private func group(_ take: BrowseTake) -> some View {
        let done = take.items.filter { $0.state == "done" }.count, isThrough = take.items.allSatisfy { $0.state == "done" || $0.state == "failed" }
        return VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 8) {
                Text(verbatim: "\(done) of \(take.items.count) taken").font(ClipsFont.name(12.5)).monospacedDigit().foregroundStyle(skin(.text))
                Spacer(minLength: 0)
                if let video = take.video { Button("Open the video") { model.showVideo(video) }.buttonStyle(.clipsKey(.main)) }
                if isThrough { Button("Put it away") { model.putAway(take) }.buttonStyle(.clipsKey()) }
            }
            ForEach(take.items) { item in row(take, item) }
        }
    }

    private func row(_ take: BrowseTake, _ item: BrowseTake.Item) -> some View {
        HStack(spacing: 8) {
            if item.state == "loading" { ProgressView().controlSize(.small) } else {
                Image(systemName: item.state == "done" ? "checkmark.circle.fill" : item.state == "failed" ? "exclamationmark.triangle.fill" : "clock")
                    .foregroundStyle(skin(item.state == "failed" ? .warning : .second)).accessibilityLabel(item.state)
            }
            Text(verbatim: item.title).font(ClipsFont.read(12.5)).foregroundStyle(skin(.text)).lineLimit(1)
            if let error = item.error { Text(verbatim: error).font(ClipsFont.read(12)).foregroundStyle(skin(.warning)).lineLimit(2) }
            Spacer(minLength: 0)
            if item.state == "failed" { Button("Again") { Task { await model.retry(take, item) } }.buttonStyle(.clipsKey()) }
            if let clip = item.clipId, item.state == "done" { Button("Open") { model.showClip(clip) }.buttonStyle(.clipsKey()) }
        }
        .frame(minHeight: ClipsKeyStyle.Size.small.height)
    }

    private func moments(_ job: ClipsJob) -> some View {
        HStack(spacing: 8) {
            if job.isOpen { ProgressView().controlSize(.small) } else {
                Image(systemName: job.state == .done ? "checkmark.circle.fill" : "exclamationmark.triangle.fill").foregroundStyle(skin(job.state == .done ? .second : .warning)).accessibilityHidden(true)
            }
            Text(verbatim: job.label).font(ClipsFont.read(12.5)).foregroundStyle(skin(.text)).lineLimit(1)
            if let message = job.message, job.state == .failed { Text(verbatim: message).font(ClipsFont.read(12)).foregroundStyle(skin(.warning)).lineLimit(2) }
            Spacer(minLength: 0)
            if job.state == .done, let vod = job.result?.vodId { Button("Open the moments") { model.showRecording(vod) }.buttonStyle(.clipsKey(.main)) }
            if !job.isOpen { Button("Put it away") { model.putAway(job: job) }.buttonStyle(.clipsKey()) }
        }
        .frame(minHeight: ClipsKeyStyle.Size.small.height)
    }
}
