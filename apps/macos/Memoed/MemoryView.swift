import AppKit
import ImageIO
import SwiftUI

struct MemoryView: View {
    @Bindable var model: MacModel
    @Environment(\.openWindow) private var openWindow
    @State private var editor: MacModel.Editor?
    @State private var draft = ""
    @State private var deleting: MemoryEntry?

    var body: some View {
        NavigationSplitView {
            List(selection: $model.section) {
                Label("Memories", systemImage: "book.closed").tag(MacModel.Section.memories)
                Label("Preparation", systemImage: "checklist").tag(MacModel.Section.preparation)
            }
            .navigationSplitViewColumnWidth(min: 145, ideal: 172)
        } detail: {
            VStack(spacing: 0) {
                if model.showCapture {
                    CaptureControls(capture: model.capture)
                    Divider()
                }
                if !model.capture.status.isEmpty {
                    Label(model.capture.status, systemImage: model.capture.recording ? "record.circle" : "info.circle")
                        .foregroundStyle(model.capture.recording ? Color.red : Color.secondary)
                        .accessibilityAddTraits(model.capture.recording ? [.updatesFrequently] : [])
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, 18).padding(.vertical, 7)
                }
                if !model.message.isEmpty {
                    Text(model.message)
                        .foregroundStyle(.secondary)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, 18).padding(.vertical, 7)
                }
                switch model.section {
                case .memories: memories
                case .preparation: PreparationView(plans: model.plans, open: model.openSource)
                }
            }
            .toolbar {
                ToolbarItemGroup(placement: .primaryAction) {
                    Button {
                        draft = ""
                        editor = .note
                    } label: { Label("New note", systemImage: "square.and.pencil") }
                    .disabled(!model.ready)
                    Button {
                        model.showCapture.toggle()
                    } label: { Label("Capture", systemImage: "record.circle") }
                    .disabled(!model.ready)
                }
            }
        }
        .task {
            await model.launch {
                openWindow(id: "memoed")
                NSApp.activate()
            }
        }
        .sheet(item: $editor) { mode in edit(mode) }
        .confirmationDialog("Delete this local record?", isPresented: Binding(
            get: { deleting != nil }, set: { if !$0 { deleting = nil } }
        ), titleVisibility: .visible, presenting: deleting) { entry in
            Button("Delete", role: .destructive) {
                Task { await model.confirmDelete(entry) }
            }
        } message: { entry in
            let title = String(entry.title.prefix(120))
            let date = entry.recordedAt.formatted(date: .abbreviated, time: .shortened)
            Text("Delete “\(title)” (\(date)) and invalidate preparations that use it.")
        }
    }

    private var memories: some View {
        HSplitView {
            VStack(spacing: 0) {
                TextField("Find a memory", text: $model.query)
                    .textFieldStyle(.roundedBorder)
                    .accessibilityIdentifier("memory-search")
                    .onSubmit(model.reload)
                    .onChange(of: model.query) { _, query in
                        if query.isEmpty { model.reload() }
                    }
                    .padding(12)
                if model.entries.isEmpty {
                    ContentUnavailableView(model.query.isEmpty ? "No memories yet" : "No matching text",
                                           systemImage: "book.closed")
                } else {
                    List {
                        ForEach(model.entries) { entry in
                            Button { model.reveal(entry) } label: {
                                VStack(alignment: .leading, spacing: 4) {
                                    Text(entry.title).lineLimit(2)
                                    Text(entry.recordedAt, format: .dateTime.month().day().hour().minute())
                                        .font(.caption).foregroundStyle(.secondary)
                                }
                                .frame(maxWidth: .infinity, alignment: .leading)
                            }
                            .buttonStyle(.plain)
                        }
                        if model.hasEarlierMemories {
                            Button("Load earlier memories", action: model.loadEarlier)
                        }
                    }
                }
            }
            .frame(minWidth: 225, idealWidth: 310)
            if let entry = model.selected {
                detail(entry)
                    .frame(minWidth: 315)
            } else {
                ContentUnavailableView("Select a memory", systemImage: "text.magnifyingglass")
                    .frame(minWidth: 315)
            }
        }
    }

    private func detail(_ entry: MemoryEntry) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                HStack {
                    Text(entry.kind == "note" ? "Personal note" : "Selected capture")
                        .font(.subheadline).foregroundStyle(.secondary)
                    Spacer()
                    Button(action: model.hideOriginal) { Image(systemName: "xmark") }
                        .accessibilityLabel("Close original")
                }
                Text(entry.title).font(.title2).textSelection(.enabled)
                if entry.isCorrected {
                    Label("Your correction", systemImage: "pencil")
                        .font(.caption).foregroundStyle(.secondary)
                } else if entry.kind == "capture" && entry.text != nil {
                    Label("On-device screen text", systemImage: "text.viewfinder")
                        .font(.caption).foregroundStyle(.secondary)
                }
                HStack {
                    Button("Use in preparation") {
                        draft = ""
                        editor = .plan(entry)
                    }
                    .buttonStyle(.borderedProminent)
                    if !model.plans.isEmpty {
                        Menu("Add to preparation") {
                            ForEach(model.plans) { plan in
                                Button(plan.title) { _ = model.prepare(entry, title: plan.title, planID: plan.id) }
                            }
                        }
                    }
                    Menu {
                        Button("Pin memory") { model.pin(entry) }
                        if let text = entry.text {
                            Button("Correct memory") {
                                draft = text
                                editor = .correction(entry)
                            }
                        }
                        Button("Delete", role: .destructive) { deleting = entry }
                    } label: { Image(systemName: "ellipsis.circle") }
                    .accessibilityLabel("Memory actions")
                }
                .disabled(model.writing)
                Divider()
                Text("Original").font(.headline)
                ForEach(model.originals) { original in
                    switch original.mime {
                    case "image/png":
                        if let image = NSImage(data: original.bytes) {
                            Image(nsImage: image).resizable().scaledToFit()
                                .accessibilityLabel("Captured window")
                        }
                    case "audio/wav":
                        Button { model.play(original) } label: { Label("Play voice clip", systemImage: "play.circle") }
                    default:
                        Text(String(decoding: original.bytes, as: UTF8.self)).textSelection(.enabled)
                    }
                }
            }
            .padding(22)
        }
    }

    private func edit(_ mode: MacModel.Editor) -> some View {
        VStack(alignment: .leading, spacing: 16) {
            Text(mode.title).font(.title2)
            if let target = mode.target {
                Text(target.title).lineLimit(2).foregroundStyle(.secondary)
            }
            if case .plan = mode {
                TextField("Preparation title", text: $draft)
            } else {
                TextEditor(text: $draft)
                    .accessibilityLabel(mode.title)
                    .frame(minHeight: 125)
            }
            HStack {
                Spacer()
                Button("Cancel") { editor = nil }.keyboardShortcut(.cancelAction)
                Button("Save") {
                    let text = draft
                    Task { if await model.commitEdit(mode, draft: text) { editor = nil } }
                }
                .keyboardShortcut(.defaultAction)
                .disabled(draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || model.writing)
            }
        }
        .padding(22)
        .frame(width: 425)
    }
}

private extension MacModel.Editor {
    var title: LocalizedStringKey {
        switch self {
        case .note: "New note"
        case .correction: "Correct memory"
        case .plan: "New preparation"
        }
    }

    var target: MemoryEntry? {
        switch self {
        case .note: nil
        case .correction(let entry), .plan(let entry): entry
        }
    }
}

private struct CaptureControls: View {
    @Bindable var capture: CaptureCoordinator
    @State private var region = false

    var body: some View {
        VStack(alignment: .leading, spacing: 9) {
            HStack {
                Button("Choose capture window") { Task { await capture.chooseWindow() } }
                    .disabled(capture.busy)
                if !capture.targets.isEmpty {
                    Picker("Window", selection: $capture.selected) {
                        Text("None").tag(nil as CaptureTarget?)
                        ForEach(capture.targets) { target in Text(target.label).tag(Optional(target)) }
                    }
                    .labelsHidden()
                    .disabled(capture.busy)
                }
                Toggle("Microphone", isOn: $capture.wantsMic).disabled(capture.busy)
                Spacer()
                Button(capture.canEnd ? "Stop recording" : "Start recording") {
                    Task { await capture.toggle() }
                }
                .buttonStyle(.borderedProminent)
                .disabled(!capture.canEnd && !capture.canStart)
                if capture.canEnd {
                    Button("Cancel recording") { Task { await capture.finish(.cancel) } }
                        .help("Keep inputs already acquired")
                }
            }
            if capture.recording, let view = capture.view {
                HStack {
                    Text(Duration.milliseconds(Int64(view.elapsedMs)).formatted(.time(pattern: .minuteSecond)))
                        .monospacedDigit()
                    if capture.hasScreenTarget {
                        Button("Capture window") { Task { await capture.frame() } }.disabled(region)
                        Button("Select a region") { region.toggle() }.disabled(capture.preview == nil)
                    }
                }
            }
            if region, capture.recording, let image = capture.preview {
                RegionPreview(image: image, capture: capture) { region = false }
            }
            if let view = capture.view, view.partial {
                HStack(spacing: 12) {
                    if view.missingInputs.contains("microphone_unavailable") { Text("Microphone excluded") }
                    if view.missingInputs.contains("screen_unavailable") { Text("Screen excluded") }
                    if !view.omissions.isEmpty { Text("\(view.omissions.count) input gaps") }
                }
                .font(.caption).foregroundStyle(.secondary)
            }
            if capture.canRecover || capture.view?.canRetrySave == true || capture.view?.canRetryStop == true {
                Button("Recover local save") { Task { await capture.retry() } }
            }
        }
        .padding(14)
        .onChange(of: capture.recording) { _, recording in if !recording { region = false } }
    }
}

private struct RegionPreview: View {
    let image: NSImage
    let capture: CaptureCoordinator
    let close: () -> Void
    @State private var drag: UUID?
    @State private var start: Task<Void, Never>?
    @State private var rectangle: CGRect = .null

    var body: some View {
        if let bitmap = image.cgImage(forProposedRect: nil, context: nil, hints: nil) {
            let scale = min(510 / Double(bitmap.width), 210 / Double(bitmap.height), 1)
            let size = CGSize(width: Double(bitmap.width) * scale, height: Double(bitmap.height) * scale)
            VStack(alignment: .leading, spacing: 5) {
                Text("Drag across the preview to capture a region for text search.").font(.caption)
                Image(nsImage: image).resizable().frame(width: size.width, height: size.height)
                    .overlay(alignment: .topLeading) {
                        if !rectangle.isNull {
                            Rectangle().strokeBorder(Color.accentColor, lineWidth: 2)
                                .frame(width: rectangle.width, height: rectangle.height)
                                .offset(x: rectangle.minX, y: rectangle.minY)
                                .allowsHitTesting(false)
                        }
                    }
                    .contentShape(Rectangle())
                    .gesture(DragGesture(minimumDistance: 0)
                        .onChanged { value in
                            updateRectangle(value.startLocation, value.location, size: size)
                            guard drag == nil else { return }
                            let gesture = UUID()
                            drag = gesture
                            let ticks = mach_absolute_time()
                            let point = pixel(value.startLocation, scale: scale, bitmap: bitmap)
                            start = Task { await capture.region(action: "down", gesture: gesture, x: point.x, y: point.y, ticks: ticks) }
                        }
                        .onEnded { value in
                            guard let drag else { return }
                            let ticks = mach_absolute_time()
                            let point = pixel(value.location, scale: scale, bitmap: bitmap)
                            Task {
                                await start?.value
                                await capture.region(action: "up", gesture: drag, x: point.x, y: point.y, ticks: ticks)
                                close()
                            }
                        })
                    .accessibilityLabel("Region selection preview")
            }
        }
    }

    private func pixel(_ point: CGPoint, scale: Double, bitmap: CGImage) -> (x: Int, y: Int) {
        (min(bitmap.width, max(0, Int(point.x / scale))),
         min(bitmap.height, max(0, Int(point.y / scale))))
    }

    private func updateRectangle(_ begin: CGPoint, _ end: CGPoint, size: CGSize) {
        let x = min(size.width, max(0, end.x)), y = min(size.height, max(0, end.y))
        rectangle = CGRect(x: min(begin.x, x), y: min(begin.y, y),
                           width: abs(begin.x - x), height: abs(begin.y - y))
    }
}
