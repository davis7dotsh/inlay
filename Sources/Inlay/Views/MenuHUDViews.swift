import InlayAPI
import InlayCore
import SwiftUI

struct InlayMenuView: View {
    static let width: CGFloat = 310
    @ObservedObject var controller: InlayController
    var openWindow: () -> Void
    var quit: () -> Void
    var closeMenu: () -> Void = {}

    private var dictationAction: String {
        guard controller.isCapturing else { return "Start dictation" }
        return controller.canCancelWithEscape ? "Stop dictation" : "Release fn to finish"
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 8) {
                InlayMark(size: 20)
                Text("Inlay").font(.headline)
                DevBadge()
                Spacer(minLength: 8)
                HStack(spacing: 6) {
                    StatusDot(isReady: controller.isServerReady)
                    if controller.savedRecordingsNeedServerUpdate {
                        Text("Update server").font(.caption).foregroundStyle(InlayPalette.warning)
                    } else if controller.savedRecordingCount > 0 {
                        Text("\(controller.savedRecordingCount) saved locally")
                            .font(.caption).lineLimit(1)
                    } else if !controller.isServerReady {
                        Text(controller.serverStatusMessage)
                            .font(.caption)
                            .foregroundStyle(InlayPalette.muted)
                            .lineLimit(1)
                    }
                }
                .frame(width: 112, alignment: .trailing)
                .help(controller.savedRecordingsNeedServerUpdate ? "Update this server to transcribe your saved long dictations." : controller.savedRecordingCount > 0 ? "\(controller.serverStatusMessage) · Saved dictations retry automatically." : controller.serverStatusMessage)
                .accessibilityIdentifier("server.status")
            }
            .frame(height: 28)

            Button {
                if !controller.isCapturing { closeMenu() }
                controller.toggleMenuDictation()
            } label: {
                Label(dictationAction,
                      systemImage: controller.isCapturing ? "stop.fill" : "mic")
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .frame(height: 26)
            }
            .disabled(controller.isCapturing ? !controller.canCancelWithEscape : !controller.canStartDictationFromUI)
            .help(controller.isCapturing ? "Finish this dictation" : controller.isServerReady
                  ? "Dictate at your cursor" : "Save this dictation on this Mac for transcription when the server returns")
            .accessibilityLabel(dictationAction)
            .accessibilityIdentifier("menu.dictate")

            InlayMicrophoneTestButton(controller: controller, identifier: "menu.test")
            Group {
                if controller.undeliveredResults.isEmpty {
                    Button { controller.copyLastTranscript() } label: {
                        Label(controller.lastRecordingSavedLocally ? "Copy previous transcript" : "Copy last message", systemImage: "doc.on.doc")
                    }
                    .disabled(controller.lastTranscript.isEmpty || controller.isBusy)
                    .accessibilityIdentifier("menu.copy-last")
                } else {
                    FinishedDictationCopy(controller: controller)
                        .accessibilityIdentifier("menu.copy-undelivered")
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .frame(height: 26)

            Button("Open \(InlayBuild.current.displayName)…", action: openWindow)
                .keyboardShortcut(",", modifiers: .command)
            Divider()
            Button("Quit \(InlayBuild.current.displayName)", action: quit)
                .keyboardShortcut("q", modifiers: .command)
        }
        .buttonStyle(.borderless)
        .padding(18)
        .frame(width: Self.width)
        .fixedSize(horizontal: false, vertical: true)
        .tint(InlayPalette.accentInk)
        .background { InlayMenuSurface() }
    }
}

/// A single copy control keeps the menu bar bounded as recovered takes finish.
struct FinishedDictationCopy: View {
    @ObservedObject var controller: InlayController

    var body: some View {
        let results = controller.undeliveredResults
        if let first = results.first {
            Group {
                if results.count == 1 {
                    Button { controller.copyUndeliveredResult(first) } label: {
                        Label("Copy finished dictation", systemImage: "doc.on.doc")
                    }
                    .help(choice(for: first))
                } else {
                    Menu {
                        ForEach(results) { record in
                            Button(choice(for: record)) { controller.copyUndeliveredResult(record) }
                        }
                    } label: {
                        Label("Copy finished dictation (\(results.count))", systemImage: "doc.on.doc")
                    }
                }
            }
            .disabled(controller.isBusy)
        }
    }

    private func choice(for record: GenerationRecord) -> String {
        let date = record.createdAt.formatted(date: .abbreviated, time: .shortened)
        let prefix = record.finalText.prefix(48)
        let words = prefix.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        return words.isEmpty ? date : "\(date) · \(words)\(prefix.endIndex == record.finalText.endIndex ? "" : "…")"
    }
}

@MainActor
final class DictationHUDPresentation: ObservableObject {
    // A fresh identity prevents an old dismissal from hiding a new take.
    @Published var id: UUID?
}

extension DictationDeliveryStatus {
    var hudSymbol: String {
        switch self {
        case .none: "mic.slash"
        case .kept: "clock.arrow.circlepath"
        case .inserted: "checkmark"
        case .copied: "doc.on.clipboard"
        case .tested: "waveform"
        case .listUpdated: "list.number"
        case .unconfirmed: "questionmark"
        case .failed: "exclamationmark"
        }
    }

    var hudLabel: String {
        switch self {
        case .none: "No speech detected"
        case .kept: "Saved to history"
        case .inserted: "Pasted at your cursor"
        case .copied: "Copied to clipboard"
        case .tested: "Microphone test complete"
        case .listUpdated: "List updated"
        case .unconfirmed: "Check insertion"
        case .failed: "Dictation failed"
        }
    }

    var needsAttention: Bool { self == .copied || self == .failed || self == .unconfirmed }
}

struct DictationHUD: View {
    private static let badgeWidth: CGFloat = InlayBuild.current.isDevelopment ? 42 : 0
    static let width: CGFloat = 200 + badgeWidth
    static let recordingWidth: CGFloat = 180 + badgeWidth
    static let confirmationWidth: CGFloat = 114 + badgeWidth
    static let height: CGFloat = 38
    static let noticeHeight: CGFloat = 30
    static let morphDuration = 0.18
    @ObservedObject var controller: InlayController
    @ObservedObject var presentation: DictationHUDPresentation
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var expanded = false

    var body: some View {
        VStack(spacing: 0) {
            capsule
                .frame(width: Self.width, height: Self.height)
            ZStack {
                RecordingLimitNote(feedback: controller.recordingFeedback)
                    .opacity(controller.pendingPersistenceError == nil ? 1 : 0)
                if let error = controller.pendingPersistenceError {
                    Text("Recovery could not be saved")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(InlayPalette.warning)
                        .help(error)
                        .accessibilityLabel(error)
                }
            }
            .frame(width: Self.width, height: Self.noticeHeight)
        }
        .onChange(of: presentation.id, initial: true) { _, id in
            if id != nil { expanded = shouldExpand }
        }
        .onChange(of: shouldExpand) { _, value in
            guard presentation.id != nil else { return }
            withAnimation(value ? nil : morphAnimation) { expanded = value }
        }
        .onChange(of: controller.audioFileMode) { _, _ in
            guard controller.isCapturing else { return }
            OutcomeFeedback.announce(modeLabel, sound: nil, soundsEnabled: false)
        }
    }

    private var shouldExpand: Bool {
        controller.activity.isBusy || controller.attentionPresented || controller.isUndoPending || controller.audioCopyFeedback != nil
    }

    static func confirmsCopy(_ activity: DictationActivity, _ delivery: DictationDeliveryStatus) -> Bool {
        activity == .success && delivery == .copied
    }

    private var confirmsCopy: Bool {
        Self.confirmsCopy(controller.activity, controller.lastDeliveryStatus)
    }

    private var expandedWidth: CGFloat {
        if confirmsCopy { return Self.confirmationWidth }
        if controller.isCapturing || (controller.audioFileMode && controller.activity.isBusy && !controller.isUndoPending) {
            return Self.recordingWidth
        }
        return Self.width
    }

    private var morphAnimation: Animation? {
        reduceMotion ? nil : .spring(duration: Self.morphDuration, bounce: 0.08)
    }

    private var capsule: some View {
        ZStack {
            expandedContent
                .frame(width: expandedWidth, height: Self.height)
                .opacity(expanded ? 1 : 0)
                .allowsHitTesting(expanded)
                .accessibilityHidden(!expanded)
            Button(action: activateCircle) {
                compactIcon
                    .frame(width: Self.height, height: Self.height)
                    .contentShape(Circle())
            }
            .buttonStyle(.plain)
            .opacity(expanded ? 0 : 1)
            .allowsHitTesting(!expanded)
            .accessibilityHidden(expanded)
            .accessibilityLabel(controller.activity.isBusy ? processingLabel : hudLabel)
            .accessibilityHint(controller.activity.isBusy ? "" : !showsSavedTake && result.needsAttention ? "Open Inlay for details" : "Dismiss status")
            .accessibilityIdentifier("hud.circle")
        }
        .frame(width: expanded ? expandedWidth : Self.height, height: confirmsCopy ? 32 : Self.height)
        .clipped()
        .modifier(InlayFloatingSurface(cornerRadius: Self.height / 2))
        .animation(confirmsCopy && !reduceMotion ? .spring(duration: Self.morphDuration, bounce: 0.08) : nil,
                   value: confirmsCopy)
        .overlay(alignment: .topTrailing) {
            if !expanded && InlayBuild.current.isDevelopment {
                DevBadge().offset(x: 10, y: -6).allowsHitTesting(false)
            }
        }
        .onExitCommand {
            if controller.canCancelWithEscape { controller.cancelDictation() }
            else if !controller.activity.isBusy { controller.dismissFeedback() }
        }
        .help(hudDetail)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("\(InlayBuild.current.displayName) dictation")
        .accessibilityValue(hudDetail)
        .accessibilityIdentifier("hud.status")
    }

    private var modeLabel: String { controller.audioFileMode ? "Audio file" : "Text" }

    private var expandedContent: some View {
        HStack(spacing: controller.isCapturing ? 5 : 10) {
            DevBadge()
            if confirmsCopy {
                HStack(spacing: 5) {
                    Image(systemName: "checkmark")
                        .font(.system(size: 11, weight: .bold))
                        .foregroundStyle(InlayPalette.audioFile)
                        .accessibilityHidden(true)
                    Text(controller.audioCopyFeedback?.message ?? "Copied")
                        .lineLimit(1).minimumScaleFactor(0.85)
                }
                .accessibilityIdentifier(controller.audioCopyFeedback == nil ? "hud.copied" : "hud.audio-copy")
                .transition(reduceMotion ? .identity : .offset(y: 8).combined(with: .opacity))
            } else if let deadline = controller.undoDeadline {
                undoContent(deadline: deadline)
            } else if controller.isCapturing {
                captureContent
                cancelButton
            } else if let feedback = controller.audioCopyFeedback {
                Image(systemName: feedback.succeeded ? "checkmark" : "exclamationmark.triangle")
                    .foregroundStyle(feedback.succeeded ? InlayPalette.audioFile : InlayPalette.warning)
                    .accessibilityHidden(true)
                Text(feedback.message)
                    .lineLimit(1).minimumScaleFactor(0.8)
                    .accessibilityIdentifier("hud.audio-copy")
            } else if controller.attentionPresented, !controller.activity.isBusy {
                attentionContent
            } else {
                if !controller.audioFileMode, let model = controller.hudModelState {
                    modelProgress(model)
                } else {
                    ProgressView().controlSize(.small)
                    Text(stageText).lineLimit(1).minimumScaleFactor(0.8)
                }
                cancelButton
            }
        }
        .font(.caption.weight(.medium))
        .foregroundStyle(InlayPalette.ink)
        .padding(.leading, 12)
        .padding(.trailing, controller.isCapturing ? 5 : 12)
    }

    @ViewBuilder private var captureContent: some View {
        Image(systemName: controller.audioFileMode ? "doc" : "text.alignleft")
            .font(.system(size: 16, weight: .medium))
            .overlay {
                if controller.audioFileMode {
                    Image(systemName: "waveform")
                        .font(.system(size: 7, weight: .bold))
                        .offset(y: 2)
                        .accessibilityHidden(true)
                }
            }
            .foregroundStyle(controller.audioFileMode ? InlayPalette.audioFile : InlayPalette.ink)
            .contentTransition(reduceMotion ? .identity : .symbolEffect(.replace))
            .animation(reduceMotion ? nil : .easeOut(duration: 0.15), value: controller.audioFileMode)
            .frame(width: 20, height: 20)
            .accessibilityLabel(modeLabel)
            .accessibilityIdentifier("hud.output")
        RecordingRibbon(feedback: controller.recordingFeedback)
        RecordingElapsedTime(feedback: controller.recordingFeedback, alignment: .center)
            .font(.system(size: 12, weight: .medium))
            .frame(maxWidth: .infinity)
    }

    private var cancelButton: some View {
        Button { controller.cancelDictation() } label: {
            Image(systemName: "xmark").font(.system(size: 11, weight: .semibold))
                .frame(width: 28, height: 28)
                .background(InlayPalette.ink.opacity(0.07), in: Circle())
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help(controller.audioFileMode ? "Cancel without copying. Usable recordings stay in History." :
              "Cancel without pasting. Usable dictations stay in History.")
        .accessibilityLabel(controller.isCapturing ? "Cancel recording" : "Cancel dictation")
        .accessibilityIdentifier("hud.cancel")
    }

    /// A normal stage looks as it always has; elapsed time appears only once it
    /// is slow, and the amber snowflake only when the server reported its model
    /// was not ready.
    private func modelProgress(_ model: HUDModelState) -> some View {
        HStack(spacing: 8) {
            coldOrProgressIcon(model)
            TimelineView(.periodic(from: model.startedAt, by: 1)) { context in
                let elapsed = max(0, Int(context.date.timeIntervalSince(model.startedAt)))
                let detail: String? = model.ready == false ? "Loading model · \(elapsed)s"
                    : model.hadColdStart ? "Cold start · \(elapsed)s"
                    : elapsed >= 3 ? "\(elapsed)s" : nil
                VStack(alignment: .leading, spacing: 1) {
                    Text(stageText).lineLimit(1).minimumScaleFactor(0.8)
                    if let detail {
                        Text(detail)
                            .font(.system(size: 9, weight: .medium).monospacedDigit())
                            .foregroundStyle(model.isCold ? InlayPalette.warning : InlayPalette.muted)
                            .lineLimit(1).minimumScaleFactor(0.8)
                    }
                }
                .animation(reduceMotion ? nil : .easeOut(duration: 0.15), value: detail == nil)
                .accessibilityElement(children: .combine)
                .accessibilityIdentifier("hud.model-state")
            }
        }
    }

    @ViewBuilder private func coldOrProgressIcon(_ model: HUDModelState) -> some View {
        if model.isCold {
            Image(systemName: "snowflake")
                .font(.system(size: 14, weight: .semibold))
                .foregroundStyle(InlayPalette.warning)
                .accessibilityHidden(true)
        } else {
            ProgressView().controlSize(.small)
        }
    }

    private func undoContent(deadline: Date) -> some View {
        HStack(spacing: 8) {
            TimelineView(.periodic(from: .now, by: 1)) { context in
                Text("\(max(0, Int(ceil(deadline.timeIntervalSince(context.date)))))")
                    .font(.caption.monospacedDigit())
                    .frame(width: 16)
                    .accessibilityHidden(true)
            }
            Button("Undo cancel") { controller.undoCancellation() }
                .font(.caption.weight(.medium))
                .buttonStyle(.plain)
                .lineLimit(1)
                .accessibilityHint(controller.undoCopiesAudio ? "Copy the captured audio file without restarting the microphone." :
                                    "Finish the captured portion at the original cursor if it can still be verified. Does not restart the microphone.")
                .accessibilityIdentifier("hud.undo-cancel")
            Spacer(minLength: 0)
            Button { controller.keepCancelledTake() } label: {
                Image(systemName: "xmark").font(.system(size: 10, weight: .semibold))
                    .frame(width: 22, height: 28)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .help(keepLabel)
            .accessibilityLabel(keepLabel)
            .accessibilityIdentifier("hud.keep-cancelled")
        }
    }

    private var keepLabel: String {
        controller.undoCopiesAudio ? "Keep in History without copying" : "Keep in History without pasting"
    }

    private var attentionContent: some View {
        HStack(spacing: 8) {
            Image(systemName: showsSavedTake ? "internaldrive" : result.hudSymbol)
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(showsSavedTake ? InlayPalette.accentInk : InlayPalette.warning)
            Text(hudLabel)
                .font(.caption.weight(.medium))
                .foregroundStyle(InlayPalette.muted)
                .lineLimit(1)
                .minimumScaleFactor(0.8)
            if !controller.audioFileMode, !showsSavedTake, result != .copied, !controller.lastTranscript.isEmpty {
                Button {
                    controller.copyLastTranscript()
                    if controller.lastDeliveryStatus == .copied { controller.dismissFeedback() }
                } label: {
                    Image(systemName: "doc.on.doc").font(.system(size: 11, weight: .semibold))
                        .frame(width: 22, height: 28)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .help("Copy transcript")
                .accessibilityLabel("Copy transcript")
                .accessibilityIdentifier("hud.copy-again")
            }
            if showsSavedTake || result != .copied {
                Button { controller.dismissFeedback() } label: {
                    Image(systemName: "xmark").font(.system(size: 10, weight: .semibold))
                        .frame(width: 22, height: 28)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .help("Dismiss")
                .accessibilityLabel("Dismiss")
                .accessibilityIdentifier("hud.dismiss")
            }
        }
    }

    @ViewBuilder private var compactIcon: some View {
        switch controller.activity {
        case .idle, .starting, .recording:
            InlayMark(size: 21)
        case .transcribing, .delivering:
            if let model = controller.hudModelState { coldOrProgressIcon(model) }
            else { ProgressView().controlSize(.small) }
        case .success, .failed:
            Image(systemName: showsSavedTake ? "internaldrive" : result.hudSymbol)
                .font(.system(size: 18, weight: .semibold))
                .foregroundStyle(result.needsAttention && !showsSavedTake ? InlayPalette.warning : InlayPalette.accentInk)
                .contentTransition(reduceMotion ? .identity : .symbolEffect(.replace))
        }
    }

    private var result: DictationDeliveryStatus {
        controller.activity == .failed ? .failed : controller.lastDeliveryStatus
    }

    private var showsSavedTake: Bool {
        controller.lastRecordingSavedLocally && (controller.activity == .success || controller.activity == .failed)
    }

    private var hudDetail: String {
        if let error = controller.pendingPersistenceError ?? controller.errorMessage { return error }
        if controller.isUndoPending { return hudLabel }
        if controller.activity.isBusy { return processingLabel }
        return showsDeliveryFailure ? controller.lastDelivery : hudLabel
    }

    private var showsDeliveryFailure: Bool {
        controller.attentionPresented && controller.activity == .failed && controller.lastDeliveryStatus == .failed
    }

    private var hudLabel: String {
        if controller.isUndoPending { return "Undo cancel · \(keepLabel)" }
        if let feedback = controller.audioCopyFeedback { return feedback.message }
        return switch controller.activity {
        case .idle: "Ready"
        case .starting: "Starting microphone"
        case .recording: "Listening"
        case .transcribing: "Processing"
        case .delivering: "Inserting"
        case .failed where showsDeliveryFailure: controller.statusMessage
        case .success, .failed: showsSavedTake ? "Saved on this Mac" : result.hudLabel
        }
    }

    private var stageText: String {
        if controller.audioFileMode { return "Preparing audio" }
        let stage = controller.hudProgressText ?? hudLabel
        return controller.pendingDictationCount > 1
            ? "\(stage) · \(controller.pendingDictationCount - 1) more" : stage
    }

    private var processingLabel: String {
        if let feedback = controller.audioCopyFeedback { return feedback.message }
        if controller.isCapturing { return "\(hudLabel) · \(modeLabel)" }
        if controller.audioFileMode { return stageText }
        guard let model = controller.hudModelState else { return stageText }
        if model.ready == false { return "\(stageText). Loading model." }
        return model.hadColdStart ? "\(stageText). After a cold start." : stageText
    }

    private func activateCircle() {
        if controller.activity.isBusy { /* Processing is shown expanded; the ✕ button cancels. */ }
        else {
            if !showsSavedTake, result.needsAttention { controller.onShowWindow?() }
            controller.dismissFeedback()
        }
    }
}

/// Observe only the notice's whole-second changes, independently of the meter.
struct RecordingLimitNote: View {
    let feedback: RecordingFeedback
    @State private var notice: RecordingLimitNotice?

    var body: some View {
        Text(notice?.text ?? "Recording limit in 0:30")
            .font(.caption.weight(.medium))
            .monospacedDigit()
            .lineLimit(1)
            .minimumScaleFactor(0.8)
            .foregroundStyle(InlayPalette.ink)
            .padding(.horizontal, 9)
            .padding(.vertical, 4)
            .background(.regularMaterial, in: Capsule())
            .opacity(notice == nil ? 0 : 1)
            .accessibilityHidden(notice == nil)
            .accessibilityLabel(notice?.accessibilityLabel ?? "")
            .accessibilityIdentifier("hud.recording-limit")
            .onReceive(feedback.$limitNotice.removeDuplicates()) { notice = $0 }
    }
}
