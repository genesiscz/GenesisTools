import Foundation
import GenesisKitVideo
import GenesisToolsHost

// GenesisTools --clips-scan --movie <file> [--sensors webcam,head,text,sound,beat] [--fps <n>] [--text-every <s>]
//   [--languages cs-CZ,en-US] [--webcam-box x,y,width,height] [--max-load <percent>]
//   [--sensors matte --matte <file.json> --matte-spans from,to,x,y,width,height;...]
//   [--sensors cutout --cutout <dir> [--cutout-at <sec>] [--webcam-box x,y,width,height]]
//   [--sensors track --track-at x,y,sec [--track-size <share of the height>] [--track-for <seconds>]]
//   Reads one short movie with Apple's on-device models and prints JSON lines: a "movie" line, one "fact" line per
//   finding (the facts of src/clips/lib/facts.ts), "progress" lines and a "done" line, or one "error" line and exit 1.
//   [--sensors voice --voice <file.m4a>]
//   The sensor "voice" writes the voice of the clip without its music as a sound file, only when it is named. A sound
//   file as --movie answers its beats.
//   The sensor "cutout" runs only when it is named: without --cutout-at it prints a "reading" line for each sampled
//   face, with it it writes the person of that frame as a transparent PNG per model into <dir>.
//   The sensor "track" runs only when it is named: it follows the thing under that point.
//   [--sensors listen [--sounds <file.json>]] [--sensors print --print-of id,from,to]
//   [--sensors watch --measures face,hand,stir,words,zones,sheet [--windows x,y,w,h;...] [--zones id:x,y,w,h;...] [--faces-per-sec <n>]]
//   The sensors "listen" and "watch" run only when they are named: they read a part of a whole recording and answer
//   numbers and no facts, "track" lines and "frame" lines (GenesisKitVideo/Measure).
//   The sensor "matte" runs only when it is named: it writes the person of the clip as a grey movie beside <file.json>.
//   No window, and one model request at a time.
package func runClipsScan(_ args: [String]) -> Never {
    let lines = ScanLines { AnswerPipe.write($0) }
    guard let request = ScanRequest(args) else {
        lines.write(["type": "error", "error": "--clips-scan needs --movie <file>; sensors: \(ScanRequest.sensorNames)"])
        exit(64)
    }

    Task.detached(priority: .utility) {
        do {
            try await MovieScan(request: request, lines: lines).run()
            exit(0)
        } catch {
            HubPerf.log("clips.scan failed: \(error.localizedDescription)")
            lines.write(["type": "error", "error": error.localizedDescription])
            exit(1)
        }
    }
    dispatchMain()
}
