import Foundation

/// Loudness as a person reads it, in dB, and as the edit keeps it, as a factor.
enum Loudness {
    /// Under this nothing is heard any more: the slider's end is off.
    static let off = -40.0

    static func db(_ volume: Double) -> Double { volume <= 0 ? off : max(off, 20 * log10(volume)) }
    static func volume(_ db: Double) -> Double { db <= off ? 0 : pow(10, db / 20) }

    /// The loudness of a whole movie, with its unit: what stands in the field.
    static func lufsWords(_ lufs: Double) -> String { "\(NumberWords.plain(lufs, 1)) LUFS" }

    static func words(_ db: Double) -> String {
        if db <= off { return "off" }
        return "\(db >= 0.5 ? "+" : "")\(NumberWords.whole(db)) dB"
    }

    /// The height of a level between nothing and the loudest, as the ear counts it.
    static func height(_ volume: Double) -> Double { min(1, max(0, (db(volume) - off) / -off)) }
}

/// How the music stands to the voice, in one step.
struct SoundPreset: Identifiable, Equatable {
    let id: String
    let title: String
    /// Of the music in dB; nil: the music is off.
    let music: Double?
    /// How far it goes down under the voice, in dB.
    let under: Double
    let fadeMs: Int

    static let all = [
        SoundPreset(id: "voice", title: "Voice first", music: -18, under: 12, fadeMs: 300),
        SoundPreset(id: "bed", title: "Quiet bed", music: -28, under: 6, fadeMs: 500),
        SoundPreset(id: "music", title: "Music leads", music: -7, under: 9, fadeMs: 400),
        SoundPreset(id: "none", title: "Only voice", music: nil, under: 0, fadeMs: 300),
    ]

    /// The preset that the edit is in now.
    static func now(_ audio: EditProject.AudioSettings) -> SoundPreset? {
        guard let music = audio.music else { return nil }
        if audio.lanes?.contains(where: { $0.source == .music && $0.muted }) == true { return all.first { $0.music == nil } }
        return all.first { preset in
            guard let level = preset.music, let ducking = audio.ducking else { return false }
            return abs(Loudness.db(music.volume) - level) < 0.3 && ducking.db == preset.under && ducking.fadeMs == preset.fadeMs
        }
    }

    /// The ops that bring an edit there. A muted music plays again.
    func ops(_ lane: EditProject.AudioLane?) -> [EditOp] {
        let id = lane?.id ?? "music"
        guard let music else { return [.audioLane(EditOp.AudioLane(id: id, muted: true))] }
        return (lane?.muted == true ? [.audioLane(EditOp.AudioLane(id: id, muted: false))] : [])
            + [.music(EditOp.Music(volume: Loudness.volume(music))), .ducking(EditOp.Ducking(db: under, fadeMs: fadeMs))]
    }
}

extension EditProject.AudioSettings {
    /// How far the music goes down under a voice, in dB: the edit's own number, or the older share as one.
    var underVoiceDb: Double {
        if let ducking { return ducking.db }
        guard let duck = music?.duck, duck > 0 else { return 0 }
        return min(40, -20 * log10(max(0.01, 1 - duck)))
    }
}

extension EditorSoundRow {
    /// Everything that a sound is turned up or down by, as one number.
    var volume: Double { lane.volume * (music?.volume ?? voiceover?.volume ?? 1) }

    /// The music has no headroom in the engine: its file at full strength is the most.
    var loudest: Double { music == nil ? 6 : 0 }

    var title: String {
        if let music { return URL(fileURLWithPath: music.file).deletingPathExtension().lastPathComponent }
        if let voiceover, lane.name == nil { return URL(fileURLWithPath: voiceover.file).deletingPathExtension().lastPathComponent }
        return name
    }

    var symbol: String {
        if lane.muted { return "speaker.slash.fill" }
        switch lane.source {
        case .mic: return "mic.fill"
        case .system: return "macwindow"
        case .movie: return "film.fill"
        case .voiceover: return "waveform"
        case .music: return "music.note"
        }
    }
}

extension EditorModel {
    /// Turns one sound up or down. One drag is one step of Undo.
    func setLoudness(_ row: EditorSoundRow, db: Double) {
        let volume = Loudness.volume(db)
        if row.music != nil {
            setMusic { $0.volume = min(1, volume / max(0.01, row.lane.volume)) }
        } else {
            continuous("sound:\(row.id)", [.audioLane(EditOp.AudioLane(id: row.id, volume: min(2, volume / max(0.01, row.voiceover?.volume ?? 1))))])
        }
    }

    func setUnderVoice(_ change: @escaping (inout EditProject.Ducking) -> Void) {
        let now = project.audio.underVoiceDb, isNew = project.audio.ducking == nil
        setDucking { ducking in
            // The older share goes on as the same number of dB.
            if isNew { ducking.db = now.rounded() }
            change(&ducking)
        }
    }

    /// Where a sound plays, or what it is.
    func says(_ row: EditorSoundRow) -> String {
        if row.lane.muted { return "off" }
        if let count = row.lane.mutedRanges?.count, count > 0 { return "\(Plural.count(count, "part")) of it silent" }
        if let voice = row.voiceover {
            guard voice.card == nil else { return "over the \(voice.card?.rawValue ?? "") card" }
            return TimelineMap.outputTime(ofSource: voice.atUs, in: project).map { "from \(formatClock($0)), \(Self.seconds(voice.durationUs))" } ?? "its start is cut out"
        }
        if let music = row.music { return music.loop == false ? "plays once" : "to the end of the movie" }
        return row.lane.source == .movie ? "from the movie" : "from the recording"
    }
}
