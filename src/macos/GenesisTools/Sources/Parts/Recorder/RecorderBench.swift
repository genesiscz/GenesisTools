import AppKit

// GenesisTools --recorder --edit <movie | recording folder> --bench <out.json> [--only …] [--width <pt>] [--height <pt>]
//   Opens the editor's real window off screen (alpha 0, never active, muted) on a COPY of the movie beside the report, so
//   no edit of a person changes, does what a person does, writes what each act costs the main thread, and exits.
//   Scenarios: tools, scrub, drag, slider, zoom, play, idle. GENESIS_BENCH_AX=0 leaves the accessibility client off.

func runRecorderBench(_ request: RecorderRequest, to output: String) -> Never {
    MainActor.assumeIsolated {
        let app = NSApplication.shared
        app.setActivationPolicy(.prohibited)
        Task {
            let bench = BenchRun(output: output, only: request.only)
            do {
                try await RecorderBench(request, bench: bench, work: output + ".work").run()
            } catch {
                await bench.run("open") { $0.skip("the movie did not open: \(error.localizedDescription)") }
            }
            bench.finish()
        }
        app.run()
    }
    exit(0)
}

@MainActor
private struct RecorderBench {
    private let bench: BenchRun
    private let model: EditorModel
    private let window: NSWindow

    init(_ request: RecorderRequest, bench: BenchRun, work: String) async throws {
        self.bench = bench
        guard let source = request.edit else { throw NSError(domain: "recorder", code: 64, userInfo: [NSLocalizedDescriptionKey: "--bench needs --edit <path>"]) }
        // A new folder for every run: an edit that a run before left there would change what this one measures.
        let folder = URL(fileURLWithPath: work).appendingPathComponent("\(getpid())-\(Int(Date().timeIntervalSince1970))")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let copy = folder.appendingPathComponent(URL(fileURLWithPath: source).lastPathComponent)
        try FileManager.default.copyItem(at: URL(fileURLWithPath: source), to: copy)
        // As the live face does: the recorder service draws each step of a drag, and without it a drag costs nothing.
        RecorderServiceHost.startForFace()
        let (store, project) = try await ProjectStore.open(path: copy.path)
        model = EditorModel(project: project, store: store)
        model.player.isMuted = true
        window = EditorWindows.makeWindow(model: model, size: NSSize(width: request.width, height: request.height))
        window.orderInForSnapshot()
        if ProcessInfo.processInfo.environment["GENESIS_BENCH_AX"] != "0" {
            bench.note("accessibilityElements", "\(BenchAccessibilityClient.start())")
        }
        for _ in 0..<80 where model.filmstrip.tiles.isEmpty || model.soundRows.contains(where: { !$0.waveform.loaded }) {
            try await Task.sleep(for: .milliseconds(100))
        }
        for _ in 0..<200 where !model.session.isOnline {
            try await Task.sleep(for: .milliseconds(100))
        }
        bench.note("recorderService", model.session.isOnline ? "online" : "offline: a drag is not drawn until it is let go")
        bench.note("window", "\(Int(window.frame.width))x\(Int(window.frame.height))")
        bench.note("movieSeconds", "\(model.durationUs / 1_000_000)")
    }

    func run() async throws {
        await tools()
        await scrub()
        await drag()
        await slider()
        await zoom()
        await play()
        await idle()
        model.close()
    }

    /// The last change has reached the edit.
    private func saved() async {
        model.finishGesture()
        for _ in 0..<200 where model.gesture != nil || model.savingGestures > 0 {
            try? await Task.sleep(for: .milliseconds(30))
        }
    }

    private func added(_ ready: () -> Bool) async -> Bool {
        for _ in 0..<200 where !ready() {
            try? await Task.sleep(for: .milliseconds(30))
        }
        return ready()
    }

    private func tools() async {
        await bench.run("tools") { scenario in
            let tools = RecorderTools.all(model).filter { $0.isShown(model.toolContext) }
            scenario.value("tools", Double(tools.count))
            for _ in 0..<2 {
                for tool in tools {
                    await scenario.settle(cap: 3) { model.tool = tool.id }
                }
            }
            model.tool = nil
        }
    }

    private func scrub() async {
        await bench.run("scrub") { scenario in
            let end = model.durationUs
            for index in 0..<120 {
                await scenario.step(delay: 0.016) { model.seek(end * Int64(index) / 119) }
            }
            model.seek(0)
        }
    }

    private func drag() async {
        await bench.run("drag") { scenario in
            let length = model.durationUs
            let zooms = model.project.zooms.count
            model.addEffect(.zoom, fromOut: length / 4, toOut: length / 4 + min(2_000_000, length / 8), lane: nil)
            if await added({ model.project.zooms.count > zooms }), let zoom = model.project.zooms.last {
                await saved()
                for index in 1...60 {
                    let by = Int64(index) * length / 600
                    await scenario.step("timeline", delay: 0.016) { model.moveZoom(zoom.id, startUs: zoom.startUs + by, endUs: zoom.endUs + by) }
                }
                await scenario.settle("timeline.release", cap: 5, until: { model.gesture == nil && model.savingGestures == 0 }) { model.finishGesture() }
            } else {
                scenario.skip("no zoom could be added", group: "timeline")
            }
            let shapes = model.project.shapes?.count ?? 0
            model.seek(length / 2)
            model.addEffect(.shape, fromOut: length / 2, toOut: nil, lane: nil)
            guard await added({ (model.project.shapes?.count ?? 0) > shapes }), let shape = model.project.shapes?.last else {
                return scenario.skip("no shape could be added", group: "stage")
            }
            await saved()
            for index in 1...60 {
                let by = Double(index) / 600
                await scenario.step("stage", delay: 0.016) {
                    model.updateShape(shape.id) {
                        $0.x1 = shape.x1 + by
                        $0.x2 = shape.x2 + by
                    }
                }
            }
            await scenario.settle("stage.release", cap: 5, until: { model.gesture == nil && model.savingGestures == 0 }) { model.finishGesture() }
        }
    }

    private func slider() async {
        await bench.run("slider") { scenario in
            model.tool = .frame
            if model.project.frame == nil { model.setFrame(true) }
            await saved()
            try? await Task.sleep(for: .milliseconds(800))
            guard model.project.frame != nil else { return scenario.skip("the frame could not be switched on, so its padding has no slider") }
            for index in 1...60 {
                await scenario.step(delay: 0.016) { model.setLooks { $0.frame?.padding = 0.02 + Double(index) / 600 } }
            }
            await scenario.settle("release", cap: 5, until: { model.gesture == nil && model.savingGestures == 0 }) { model.finishGesture() }
        }
    }

    private func zoom() async {
        await bench.run("zoom") { scenario in
            for _ in 0..<10 {
                await scenario.step("in", delay: 0.03) { model.zoomTimeline(by: 1.3) }
            }
            for _ in 0..<10 {
                await scenario.step("out", delay: 0.03) { model.zoomTimeline(by: 1 / 1.3) }
            }
            for _ in 0..<8 {
                model.zoomTimeline(by: 1.5)
            }
            try? await Task.sleep(for: .milliseconds(500))
            if await !BenchRun.scroll(scenario, "scroll", in: window, horizontal: true) {
                scenario.skip("the zoomed timeline has nothing to scroll", group: "scroll")
            }
            model.pointsPerSecond = 0
        }
    }

    private func play() async {
        await bench.run("play") { scenario in
            model.seek(0)
            model.togglePlay()
            await BenchRun.rest(scenario)
            scenario.value("secondPlayedTo", Double(model.clock.outUs) / 1_000_000)
            if model.isPlaying { model.togglePlay() }
        }
    }

    private func idle() async {
        await bench.run("idle") { scenario in
            model.tool = nil
            try? await Task.sleep(for: .seconds(3))
            await BenchRun.rest(scenario)
        }
    }
}
