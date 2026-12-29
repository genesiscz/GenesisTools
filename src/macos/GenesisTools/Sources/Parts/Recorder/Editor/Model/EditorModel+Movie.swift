import AVFoundation
import SwiftUI

/// The preview's movie, built again after a change.
extension EditorModel {
    /// How the source picture maps onto the canvas at the playhead, as the preview draws it there (the picture zoom,
    /// the frame, the tilt and the canvas zoom): the handles of a shape use it.
    func sourceToCanvas(atOutput outUs: Int64) -> Looks.SourceToCanvas {
        Looks.sourceToCanvas(project: project, cursor: cursor, atOutput: outUs)
    }

    /// The same for every picture of the movie on the canvas, for what belongs to the movie: hidden parts, spotlights and the
    /// text that was found.
    func moviePlaces(atOutput outUs: Int64) -> [Looks.SourceToCanvas] { Looks.moviePlaces(project: project, cursor: cursor, atOutput: outUs) }

    func rebuild() {
        renderTask?.cancel()
        let id = UUID()
        renderID = id
        renderedPreview = nil
        let project = project
        let asset = asset
        let zoom = zoom
        keptUs = clock.outUs
        let facts = sourceAudioFacts
        renderTask = Task { [weak self] in
            let span = HubPerf.begin("recorder.editor.render", "\(project.clips.count) clips")
            do {
                // The preview renders at most 1440 pixels high: a 4K source costs a quarter of the work per frame.
                let rendered = try await EditRenderer.render(project: project, asset: asset, zoom: zoom, maxHeight: 1440,
                                                             audioFacts: facts) { [weak self] _ in
                    Task { @MainActor [weak self] in
                        guard let self, self.renderID == id, let item = self.renderedPreview else { return }
                        self.reportRenderWarnings(item.warnings)
                    }
                }
                await EditRenderer.drawSDRIfHDR(rendered.videoComposition, source: asset)
                span.end()
                guard !Task.isCancelled, let self else { return }
                self.renderedPreview = rendered
                self.reportRenderWarnings(rendered.warnings)
                self.frameUs = rendered.frameUs
                let item = AVPlayerItem(asset: rendered.composition)
                item.videoComposition = rendered.videoComposition
                item.audioMix = rendered.audioMix
                self.player.replaceCurrentItem(with: item)
                self.previewProblem = nil
                let kept = self.keptUs ?? self.clock.outUs
                self.keptUs = nil
                self.seek(kept)
                if !self.isDrawn { self.waitForPicture(of: item) }
            } catch {
                span.end()
                guard !(error is CancellationError), !Task.isCancelled, let self else { return }
                // No movie is being built any more; only a newer render (which cancels this one) may hold the position.
                self.keptUs = nil
                self.previewFailed(error)
            }
        }
    }

    func waitForPicture(of item: AVPlayerItem) {
        Task { [weak self] in
            // Until the player has read the item, or another one took its place (a later render, which waits for itself).
            while item.status == .unknown, self?.player.currentItem === item { try? await Task.sleep(for: .milliseconds(30)) }
            // A failed item draws nothing: the window around keeps its still.
            guard item.status == .readyToPlay else { return }
            // The seek to the playhead is drawn just after the item is ready.
            try? await Task.sleep(for: .milliseconds(120))
            guard self?.player.currentItem === item else { return }
            self?.isDrawn = true
        }
    }

    struct PictureFailure: LocalizedError {
        let errorDescription: String?
    }

    /// Returns when the picture shows the edit as it is now: the movie that is being built is on the player and its seek
    /// is done. Throws when there is no picture of it.
    func pictureSettled() async throws {
        // A render that a newer one cancels ends early, so the task is read again until none holds the position.
        while keptUs != nil, renderID != nil { await renderTask?.value }
        if let previewProblem { throw PictureFailure(errorDescription: "\(previewProblem.title). \(previewProblem.advice)") }
        guard let item = player.currentItem else { return }
        while item.status == .unknown, player.currentItem === item { try await Task.sleep(for: .milliseconds(30)) }
        if item.status == .failed { throw item.error ?? PictureFailure(errorDescription: "The preview movie could not be read.") }
        // A seek to the time it shows ends after the seeks asked before it.
        await player.seek(to: EditRenderer.us(clock.outUs), toleranceBefore: .zero, toleranceAfter: .zero)
    }

    private func reportRenderWarnings(_ warnings: [RenderWarnings.Entry]) {
        let new = warnings.filter { !renderWarnings.contains($0) }
        renderWarnings = Set(warnings)
        guard !new.isEmpty else { return }
        let change = EditChange(at: Date(), by: "Renderer", revision: project.revision,
                                lines: new.map { .init(symbol: "exclamationmark.triangle", text: $0.message) },
                                itemIDs: [], startUs: nil, touchesPicture: false, action: EditChange.warning)
        changes.append(change)
        if changes.count > 3 { changes.removeFirst(changes.count - 3) }
        scheduleBannerRemoval(change.id)
    }

    /// Reads the movie again after something wrote a new one in its place (a display switch makes a new proxy).
    func reloadMovie() {
        let video = URL(fileURLWithPath: project.source.video)
        asset = AVURLAsset(url: video)
        filmstrip.load(video: video, durationUs: project.source.durationUs)
        waveform.load(video: video)
        loadAudioTrackCount(video)
        if session.isOnline { readSourceAudioFacts() }
        loadNominalFps(asset)
        rebuild()
    }

    /// A paused player draws a changed zoom or a changed text only when asked for the frame again. A seek to the time that it
    /// shows already draws nothing, so each one goes less than half a millisecond aside, there and back.
    func refreshFrame() {
        guard player.rate == 0 else { return }
        refreshes += 1
        let aside: Int64 = refreshes.isMultiple(of: 2) ? -400 : 400
        player.seek(to: EditRenderer.us(max(0, min(durationUs, clock.outUs + aside))), toleranceBefore: .zero, toleranceAfter: .zero)
    }
}
