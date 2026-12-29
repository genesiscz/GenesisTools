import AVFoundation
import AppKit
import SwiftUI
import UniformTypeIdentifiers

/// Sound, frame, background and cursor.
extension EditorModel {
    func loadAudioTrackCount(_ video: URL) {
        Task { [weak self] in
            let span = HubPerf.begin("recorder.audioTracks", video.lastPathComponent, awaits: true)
            defer { span.end() }
            let count = (try? await AVURLAsset(url: video).loadTracks(withMediaType: .audio).count) ?? 0
            guard let self, self.project.source.video == video.path else { return }
            self.audioTrackCount = count
            if count > 0, !self.session.isOnline { self.readSourceAudioFacts() }
        }
    }

    func loadNominalFps(_ asset: AVURLAsset) {
        Task { [weak self] in
            let span = HubPerf.begin("recorder.nominalFps", (asset as? AVURLAsset)?.url.lastPathComponent ?? "", awaits: true)
            defer { span.end() }
            guard let track = try? await asset.loadTracks(withMediaType: .video).first,
                  let rate = try? await track.load(.nominalFrameRate) else { return }
            self?.sourceNominalFps = Double(rate)
        }
    }

    func setTrackMuted(_ index: Int, _ muted: Bool) {
        setAudio { audio in
            audio.mutedTracks.removeAll { $0 == index }
            if muted { audio.mutedTracks.append(index) }
            audio.mutedTracks.sort()
        }
    }

    func setAudio(_ change: (inout EditProject.AudioSettings) -> Void) {
        self.change { change(&$0.audio) }
    }

    /// The looks (frame and clicks): drawn per frame from the project, except the canvas shape and the click sound,
    /// which make the movie again (needsNewMovie).
    func setLooks(_ change: (inout EditProject) -> Void) {
        self.change(change)
    }

    /// The frame on a picture: the file must decode as an image, or the frame keeps its background.
    func setBackgroundImage(_ url: URL) {
        guard CIImage(contentsOf: url) != nil else {
            show("\(url.lastPathComponent) is not a picture this Mac can read.", error: true)
            return
        }
        setLooks { project in
            var frame = project.frame ?? EditProject.Frame()
            frame.background.kind = .image
            frame.background.image = url.path
            project.frame = frame
        }
    }

    func useDesktopPicture() {
        guard let screen = NSScreen.main, let url = NSWorkspace.shared.desktopImageURL(for: screen) else {
            show("The desktop picture is not available.", error: true)
            return
        }
        // A dynamic desktop can be a folder; its first picture stands in for it.
        var isFolder: ObjCBool = false
        if FileManager.default.fileExists(atPath: url.path, isDirectory: &isFolder), isFolder.boolValue {
            let pictures = (try? FileManager.default.contentsOfDirectory(at: url, includingPropertiesForKeys: nil)) ?? []
            guard let first = pictures.sorted(by: { $0.lastPathComponent < $1.lastPathComponent })
                .first(where: { ["heic", "jpg", "jpeg", "png"].contains($0.pathExtension.lowercased()) }) else {
                show("The desktop picture is a folder without pictures.", error: true)
                return
            }
            setBackgroundImage(first)
            return
        }
        setBackgroundImage(url)
    }

    /// A sound file under the movie, looped to its length.
    func chooseMusic() {
        let panel = NSOpenPanel()
        panel.allowedContentTypes = [.audio]
        panel.canChooseDirectories = false
        panel.message = "Music to play under the movie"
        guard panel.runModal() == .OK, let url = panel.url else { return }
        setAudio { audio in
            var music = audio.music ?? EditProject.Music(file: url.path)
            music.file = url.path
            audio.music = music
        }
    }

    func setMusic(_ change: (inout EditProject.Music) -> Void) {
        setAudio { audio in
            guard var music = audio.music else { return }
            change(&music)
            audio.music = music
        }
    }

    func chooseBackgroundImage() {
        let panel = NSOpenPanel()
        panel.allowedContentTypes = [.image]
        panel.canChooseDirectories = false
        panel.message = "A picture for the frame's background"
        guard panel.runModal() == .OK, let url = panel.url else { return }
        setBackgroundImage(url)
    }

    /// The drawn cursor's settings; a project without them starts from the defaults.
    func setCursor(_ change: (inout EditProject.Cursor) -> Void) {
        setLooks { project in
            var cursor = project.cursor ?? EditProject.Cursor()
            change(&cursor)
            project.cursor = cursor
        }
    }

    /// Opinionated, so a setting: how loud "the same loudness" is. The level of speech on the web, until somebody sets another.
    nonisolated static let loudnessTargetKey = "recorder.audio.targetLufs"

    /// Sets the volume so the export reaches `target` LUFS (the `normalize` op measures the movie).
    func normalizeLoudness(target: Double = -16) {
        guard !isNormalizing else { return }
        isNormalizing = true
        show("Measuring the loudness…", error: false)
        applyOps(EditOp.json([.normalize(EditOp.Normalize(targetLufs: target == -16 ? nil : target))])) { [weak self] result in
            guard let self else { return }
            self.isNormalizing = false
            if case let .failure(failure) = result {
                self.show("The volume is unchanged: \(failure.reason)", error: true)
                return
            }
            let volume = Int((self.project.audio.volume * 100).rounded()), lufs = NumberWords.plain(target, 1)
            self.show(volume >= 200 ? "The volume is at its 200 % limit; the movie is still quieter than \(lufs) LUFS."
                                    : "The volume is \(volume) %, so the export plays at \(lufs) LUFS. ⌘Z undoes it.", error: false)
        }
    }
}
