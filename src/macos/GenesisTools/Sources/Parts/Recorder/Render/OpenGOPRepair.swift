import AVFoundation
import Foundation

/// An HEVC movie with open GOPs (CRA keyframes and RASL leading frames, as an iPhone screen recording has) needs the
/// MP4 `sync` sample group that names each keyframe's NAL type. Apple's own writer adds it; ffmpeg's mov muxer drops it
/// (a concat or a remux with `-c copy`). Without it a video composition cannot start decoding at a CRA: every frame
/// after the first GOP comes out black in a still, a sheet and a seek of the preview, while playback from the start
/// and a plain image generator still work (measured 2026-12-15 on an ffmpeg-stitched iPhone recording: 0 of 36 frames
/// after 1.2 s). The repair copies the samples unchanged (no decode, no encode) through AVAssetWriter with each
/// keyframe's NAL type attached, which writes the group, and swaps the file in place: about 3 s for 150 s of 1320×2868.
/// It swaps only a movie whose tracks are all video or audio, so no subtitle, chapter or timecode track is lost, and the
/// copy keeps the movie's and each track's metadata, each audio track's volume, which tracks are enabled and which are
/// alternatives of each other.
enum OpenGOPRepair {
    private actor Gate {
        var checked: [String: Task<Bool, Never>] = [:]
        func run(_ key: String, _ work: @escaping @Sendable () async -> Bool) async -> Bool {
            if let running = checked[key] { return await running.value }
            let task = Task { await work() }
            checked[key] = task
            return await task.value
        }
    }

    private static let gate = Gate()

    /// `asset` as it is, or a fresh asset of the same file once the file was repaired.
    static func repaired(_ asset: AVURLAsset) async -> AVURLAsset {
        let url = asset.url
        guard url.isFileURL, let facts = try? FileManager.default.attributesOfItem(atPath: url.path) else { return asset }
        let key = "\(url.path)|\((facts[.size] as? Int) ?? 0)|\((facts[.modificationDate] as? Date)?.timeIntervalSince1970 ?? 0)"
        let changed = await gate.run(key) { await repairIfNeeded(url) }
        return changed ? AVURLAsset(url: url) : asset
    }

    /// True when the file was rewritten.
    static func repairIfNeeded(_ url: URL) async -> Bool {
        guard !hasSyncGroup(url) else { return false }
        let asset = AVURLAsset(url: url)
        guard let video = try? await asset.loadTracks(withMediaType: .video).first,
              let format = try? await video.load(.formatDescriptions).first,
              [kCMVideoCodecType_HEVC, kCMVideoCodecType_HEVCWithAlpha].contains(CMFormatDescriptionGetMediaSubType(format)),
              await hasOpenGOP(asset: asset, track: video) else { return false }
        guard let kinds = try? await asset.load(.tracks).map(\.mediaType), copyCarriesEveryTrack(kinds) else {
            HubPerf.log("recorder: \(url.lastPathComponent) has open GOPs and a track that is not video or audio; left as it is, because the repaired copy would drop that track")
            return false
        }
        let span = HubPerf.begin("recorder.openGOPRepair", url.lastPathComponent)
        defer { span.end() }
        let temp = url.deletingLastPathComponent().appendingPathComponent(".\(url.deletingPathExtension().lastPathComponent).syncgroup.\(url.pathExtension)")
        try? FileManager.default.removeItem(at: temp)
        do {
            try await rewrite(asset: asset, to: temp, type: url.pathExtension.lowercased() == "mov" ? .mov : .mp4)
            _ = try FileManager.default.replaceItemAt(url, withItemAt: temp)
            HubPerf.log("recorder: \(url.lastPathComponent) had open GOPs without the sync sample group; rewrote it so frames read at any time")
            return true
        } catch {
            try? FileManager.default.removeItem(at: temp)
            HubPerf.log("recorder: open GOP repair of \(url.lastPathComponent) failed: \(error.localizedDescription)")
            return false
        }
    }

    /// The movie box names a `sync` sample group (`sgpd` with grouping type `sync`). A box shorter than its header or
    /// longer than the rest of the file also reads as true: a damaged movie is not repaired but left to the unreadable-movie
    /// path, and an extended size near 2^64 can no longer overflow the offset, which traps.
    static func hasSyncGroup(_ url: URL) -> Bool {
        guard let handle = try? FileHandle(forReadingFrom: url) else { return true }
        defer { try? handle.close() }
        guard let length = try? handle.seekToEnd() else { return true }
        var offset: UInt64 = 0
        while let header = try? { try handle.seek(toOffset: offset); return try handle.read(upToCount: 16) }(), header.count >= 8 {
            var size = UInt64(header.prefix(4).reduce(0) { $0 << 8 | UInt64($1) })
            var headerSize: UInt64 = 8
            let type = String(decoding: header[4..<8], as: UTF8.self)
            if size == 1 {
                guard header.count >= 16 else { return true }
                size = header[8..<16].reduce(0) { $0 << 8 | UInt64($1) }
                headerSize = 16
            }
            if size == 0 { break }
            guard size >= headerSize, size <= length - offset else { return true }
            if type == "moov" {
                guard size < 256 << 20, (try? handle.seek(toOffset: offset)) != nil,
                      let moov = try? handle.read(upToCount: Int(size)) else { return true }
                return moov.range(of: Data("sgpd".utf8)).map { found in
                    var from = found.lowerBound
                    while let hit = moov.range(of: Data("sgpd".utf8), in: from..<moov.endIndex) {
                        if hit.upperBound + 8 <= moov.endIndex, moov[(hit.upperBound + 4)..<(hit.upperBound + 8)] == Data("sync".utf8) { return true }
                        from = hit.upperBound
                    }
                    return false
                } ?? false
            }
            offset += size
        }
        return true
    }

    /// A keyframe after the first one is a CRA (NAL type 21): read without decoding, up to 2400 samples.
    private static func hasOpenGOP(asset: AVURLAsset, track: AVAssetTrack) async -> Bool {
        guard let reader = try? AVAssetReader(asset: asset) else { return false }
        let output = AVAssetReaderTrackOutput(track: track, outputSettings: nil)
        reader.add(output)
        guard reader.startReading() else { return false }
        defer { reader.cancelReading() }
        for _ in 0..<2400 {
            guard let sample = output.copyNextSampleBuffer() else { return false }
            if let type = syncNALType(sample), type == 21 { return true }
        }
        return false
    }

    /// The NAL type of a keyframe sample's first picture NAL (16 to 21), nil for a sample that is no keyframe.
    static func syncNALType(_ sample: CMSampleBuffer) -> Int? {
        if let attachments = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false) as? [[CFString: Any]],
           attachments.first?[kCMSampleAttachmentKey_NotSync] as? Bool == true { return nil }
        guard CMSampleBufferGetNumSamples(sample) > 0, let block = CMSampleBufferGetDataBuffer(sample) else { return nil }
        let length = CMBlockBufferGetDataLength(block)
        var offset = 0
        while offset + 5 <= length {
            var head = [UInt8](repeating: 0, count: 5)
            guard CMBlockBufferCopyDataBytes(block, atOffset: offset, dataLength: 5, destination: &head) == noErr else { return nil }
            let size = Int(head[0]) << 24 | Int(head[1]) << 16 | Int(head[2]) << 8 | Int(head[3])
            let type = Int(head[4] >> 1) & 0x3f
            if type < 32 { return (16...21).contains(type) ? type : nil }
            offset += 4 + size
        }
        return nil
    }

    /// The repair copies video and audio tracks only, so it may replace a movie only when those are all its tracks: a
    /// subtitle, chapter, timecode or timed-metadata track would be lost with the original.
    static func copyCarriesEveryTrack(_ kinds: [AVMediaType]) -> Bool {
        kinds.allSatisfy { $0 == .video || $0 == .audio }
    }

    /// Each track's wait for its samples to be written, resumed exactly once: when the track ends, or for every track at
    /// once on a failure. A failed writer calls no readiness block again, so a track that was not ready then would wait
    /// forever, and with it the repair and every preview, still and export that waits on the file. Its state is touched
    /// only under `lock`.
    final class TrackWaits: @unchecked Sendable {
        private let lock = NSLock()
        private var waiting: [Int: CheckedContinuation<Void, Never>] = [:]
        private var failed = false

        /// False when a failure came first: `done` is resumed at once and the track does not start.
        func wait(_ track: Int, _ done: CheckedContinuation<Void, Never>) -> Bool {
            let started = lock.withLock {
                if !failed { waiting[track] = done }
                return !failed
            }
            if !started { done.resume() }
            return started
        }

        func isWaiting(_ track: Int) -> Bool {
            lock.withLock { waiting[track] != nil }
        }

        /// Every sample of the track was written.
        func end(_ track: Int) {
            lock.withLock { waiting.removeValue(forKey: track) }?.resume()
        }

        /// The writer or the reader failed: every track still waiting ends now.
        func fail() {
            let all = lock.withLock {
                failed = true
                defer { waiting.removeAll() }
                return Array(waiting.values)
            }
            all.forEach { $0.resume() }
        }
    }

    /// Every video and audio track's samples as they are, each video keyframe marked with its NAL type, with the movie's
    /// and each track's metadata, the audio volumes, the enabled states and the alternate track groups. A group the writer
    /// refuses fails the rewrite, so the original stays.
    static func rewrite(asset: AVURLAsset, to url: URL, type: AVFileType) async throws {
        let reader = try AVAssetReader(asset: asset)
        let writer = try AVAssetWriter(outputURL: url, fileType: type)
        writer.metadata = try await asset.load(.metadata)
        var pairs: [(AVAssetReaderTrackOutput, AVAssetWriterInput, Bool)] = []
        var copies: [CMPersistentTrackID: AVAssetWriterInput] = [:]
        for track in try await asset.loadTracks(withMediaType: .video) + asset.loadTracks(withMediaType: .audio) {
            let (formats, transform, language, metadata) = try await track.load(.formatDescriptions, .preferredTransform, .languageCode, .metadata)
            let (enabled, volume) = try await track.load(.isEnabled, .preferredVolume)
            let output = AVAssetReaderTrackOutput(track: track, outputSettings: nil)
            output.alwaysCopiesSampleData = false
            let input = AVAssetWriterInput(mediaType: track.mediaType, outputSettings: nil, sourceFormatHint: formats.first)
            input.expectsMediaDataInRealTime = false
            input.transform = transform
            input.metadata = metadata
            input.marksOutputTrackAsEnabled = enabled
            if track.mediaType == .audio { input.preferredVolume = volume }
            if let language { input.languageCode = language }
            guard reader.canAdd(output), writer.canAdd(input) else { throw CocoaError(.fileWriteUnknown) }
            reader.add(output)
            writer.add(input)
            pairs.append((output, input, track.mediaType == .video))
            copies[track.trackID] = input
        }
        for group in try await asset.load(.trackGroups) {
            let members = group.trackIDs.compactMap { copies[$0.int32Value] }
            guard members.count > 1 else { continue }
            let alternates = AVAssetWriterInputGroup(inputs: members, defaultInput: members.first { $0.marksOutputTrackAsEnabled })
            guard writer.canAdd(alternates) else { throw CocoaError(.fileWriteUnknown) }
            writer.add(alternates)
        }
        guard reader.startReading(), writer.startWriting() else { throw reader.error ?? writer.error ?? CocoaError(.fileWriteUnknown) }
        writer.startSession(atSourceTime: .zero)
        let queue = DispatchQueue(label: "recorder.openGOPRepair")
        let waits = TrackWaits()
        nonisolated(unsafe) let sharedWriter = writer
        nonisolated(unsafe) let sharedReader = reader
        await withTaskGroup(of: Bool.self) { group in
            for (track, (output, input, isVideo)) in pairs.enumerated() {
                nonisolated(unsafe) let output = output
                nonisolated(unsafe) let input = input
                group.addTask {
                    await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in
                        guard waits.wait(track, done) else { return }
                        input.requestMediaDataWhenReady(on: queue) {
                            // A failure ended this track's wait already: finish it, so the block is not asked again.
                            guard waits.isWaiting(track) else {
                                input.markAsFinished()
                                return
                            }
                            while input.isReadyForMoreMediaData {
                                guard waits.isWaiting(track), sharedWriter.status == .writing,
                                      let sample = output.copyNextSampleBuffer() else {
                                    input.markAsFinished()
                                    if sharedWriter.status == .writing, sharedReader.status != .failed { waits.end(track) } else { waits.fail() }
                                    return
                                }
                                if isVideo, let nal = syncNALType(sample),
                                   let attachments = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: true),
                                   CFArrayGetCount(attachments) > 0 {
                                    let entry = unsafeBitCast(CFArrayGetValueAtIndex(attachments, 0), to: CFMutableDictionary.self)
                                    CFDictionarySetValue(entry, Unmanaged.passUnretained(kCMSampleAttachmentKey_HEVCSyncSampleNALUnitType).toOpaque(),
                                                         Unmanaged.passUnretained(NSNumber(value: nal)).toOpaque())
                                }
                                if !input.append(sample) {
                                    input.markAsFinished()
                                    waits.fail()
                                    return
                                }
                            }
                        }
                    }
                    return true
                }
            }
            // A writer that fails while no track is ready calls no readiness block again: this slow check ends every
            // wait then, and stops once the last track ended.
            group.addTask {
                while !Task.isCancelled {
                    try? await Task.sleep(for: .milliseconds(200))
                    if sharedWriter.status == .failed || sharedReader.status == .failed { waits.fail() }
                }
                return false
            }
            var tracksLeft = pairs.count
            while tracksLeft > 0, let isTrack = await group.next() {
                if isTrack { tracksLeft -= 1 }
            }
            group.cancelAll()
        }
        // A block still running on the queue after a failure ends its turn first, so nothing appends during a cancel.
        await withCheckedContinuation { (drained: CheckedContinuation<Void, Never>) in queue.async { drained.resume() } }
        if writer.status == .failed { throw writer.error ?? CocoaError(.fileWriteUnknown) }
        if reader.status == .failed { writer.cancelWriting(); throw reader.error ?? CocoaError(.fileReadUnknown) }
        await writer.finishWriting()
        guard writer.status == .completed else { throw writer.error ?? CocoaError(.fileWriteUnknown) }
    }
}
