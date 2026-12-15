import AVFoundation
import Foundation

/// An HEVC movie with open GOPs (CRA keyframes and RASL leading frames, as an iPhone screen recording has) needs the
/// MP4 `sync` sample group that names each keyframe's NAL type. Apple's own writer adds it; ffmpeg's mov muxer drops it
/// (a concat or a remux with `-c copy`). Without it a video composition cannot start decoding at a CRA: every frame
/// after the first GOP comes out black in a still, a sheet and a seek of the preview, while playback from the start
/// and a plain image generator still work (measured 2026-12-15 on an ffmpeg-stitched iPhone recording: 0 of 36 frames
/// after 1.2 s). The repair copies the samples unchanged (no decode, no encode) through AVAssetWriter with each
/// keyframe's NAL type attached, which writes the group, and swaps the file in place: about 3 s for 150 s of 1320×2868.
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

    /// The movie box names a `sync` sample group (`sgpd` with grouping type `sync`).
    static func hasSyncGroup(_ url: URL) -> Bool {
        guard let handle = try? FileHandle(forReadingFrom: url) else { return true }
        defer { try? handle.close() }
        var offset: UInt64 = 0
        while let header = try? { try handle.seek(toOffset: offset); return try handle.read(upToCount: 16) }(), header.count >= 8 {
            var size = UInt64(header.prefix(4).reduce(0) { $0 << 8 | UInt64($1) })
            let type = String(decoding: header[4..<8], as: UTF8.self)
            if size == 1, header.count >= 16 { size = header[8..<16].reduce(0) { $0 << 8 | UInt64($1) } }
            if size == 0 { break }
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

    /// Every video and audio track's samples as they are, each video keyframe marked with its NAL type.
    private static func rewrite(asset: AVURLAsset, to url: URL, type: AVFileType) async throws {
        let reader = try AVAssetReader(asset: asset)
        let writer = try AVAssetWriter(outputURL: url, fileType: type)
        var pairs: [(AVAssetReaderTrackOutput, AVAssetWriterInput, Bool)] = []
        for track in try await asset.loadTracks(withMediaType: .video) + asset.loadTracks(withMediaType: .audio) {
            let (formats, transform, language) = try await track.load(.formatDescriptions, .preferredTransform, .languageCode)
            let output = AVAssetReaderTrackOutput(track: track, outputSettings: nil)
            output.alwaysCopiesSampleData = false
            let input = AVAssetWriterInput(mediaType: track.mediaType, outputSettings: nil, sourceFormatHint: formats.first)
            input.expectsMediaDataInRealTime = false
            input.transform = transform
            if let language { input.languageCode = language }
            guard reader.canAdd(output), writer.canAdd(input) else { throw CocoaError(.fileWriteUnknown) }
            reader.add(output)
            writer.add(input)
            pairs.append((output, input, track.mediaType == .video))
        }
        guard reader.startReading(), writer.startWriting() else { throw reader.error ?? writer.error ?? CocoaError(.fileWriteUnknown) }
        writer.startSession(atSourceTime: .zero)
        let queue = DispatchQueue(label: "recorder.openGOPRepair")
        await withTaskGroup(of: Void.self) { group in
            for (output, input, isVideo) in pairs {
                nonisolated(unsafe) let output = output
                nonisolated(unsafe) let input = input
                group.addTask {
                    await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in
                        input.requestMediaDataWhenReady(on: queue) {
                            while input.isReadyForMoreMediaData {
                                guard let sample = output.copyNextSampleBuffer() else {
                                    input.markAsFinished()
                                    done.resume()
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
                                    done.resume()
                                    return
                                }
                            }
                        }
                    }
                }
            }
        }
        if reader.status == .failed { writer.cancelWriting(); throw reader.error ?? CocoaError(.fileReadUnknown) }
        await writer.finishWriting()
        guard writer.status == .completed else { throw writer.error ?? CocoaError(.fileWriteUnknown) }
    }
}
