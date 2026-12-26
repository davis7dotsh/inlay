import AppKit
import Combine
import Darwin
import InlayCore
import ServiceManagement
import SwiftUI

@main
@MainActor
enum InlayApp {
    static func main() {
        signal(SIGPIPE, SIG_IGN)
        let app = NSApplication.shared
        let existing = NSRunningApplication.runningApplications(withBundleIdentifier: InlayBuild.current.bundleIdentifier)
            .first { $0.processIdentifier != ProcessInfo.processInfo.processIdentifier }
        if let existing {
            existing.activate(options: [.activateAllWindows])
            return
        }
        app.setActivationPolicy(.accessory)
        let delegate = InlayAppDelegate()
        app.delegate = delegate
        withExtendedLifetime(delegate) { app.run() }
    }
}

@MainActor
final class InlayAppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate {
    private var controller: InlayController!
    private var statusItem: NSStatusItem!
    private var mainWindow: NSWindow?
    private var popover: NSPopover!
    private var menuContent: NSHostingController<InlayMenuView>!
    private var hud: DictationPanel!
    private var activitySubscription: AnyCancellable?
    private var configuration: ConfigurationStore?
    private var startupTask: Task<Void, Never>?
    private var reopenRequested = false
    private var initialPage: InlayPage = .dictation

    func applicationDidFinishLaunching(_ notification: Notification) {
        let root = ProcessInfo.processInfo.environment["INLAY_CLIENT_DATA_DIR"].map { URL(fileURLWithPath: $0, isDirectory: true) }
            ?? InlayBuild.current.dataDirectory
        let configuration = ConfigurationStore(
            file: ConfigurationFile(url: root.appendingPathComponent("config.json"))
        )
        self.configuration = configuration
        startupTask = Task {
            // Load the file before installing a hotkey or using any preference.
            await configuration.start()
            guard !Task.isCancelled else { return }
            finishLaunching(configuration: configuration)
            startupTask = nil
        }
    }

    private func finishLaunching(configuration: ConfigurationStore) {
        controller = InlayController(configuration: configuration)
        hud = DictationPanel(controller: controller)
        controller.onShowWindow = { [weak self] in self?.showWindow() }
        controller.onHUDVisibility = { [weak self] visible in
            if visible { self?.hud.present() }
            else { self?.hud.dismiss() }
        }
        configureApplicationMenu()
        configureStatusItem()
        let defaults = UserDefaults.standard
        if !defaults.bool(forKey: "hasLaunched")
            || (controller.preferences.endpoint == ClientPreferencesStore.defaultEndpoint
                && controller.serverHealth == nil
                && !LocalServerPaths.installedMarkerExists) {
            initialPage = .device
        }
        if reopenRequested || configuration.errorMessage != nil || !defaults.bool(forKey: "hasLaunched") || !controller.allPermissionsGranted {
            showWindow()
        }
        defaults.set(true, forKey: "hasLaunched")
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        showWindow()
        return true
    }

    func applicationWillTerminate(_ notification: Notification) {
        configuration?.stopWatching()
        controller?.shutdown()
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        configuration?.stopWatching()
        controller?.shutdown()
        let drain = controller?.terminationDrain
        guard startupTask != nil || drain != nil || (configuration?.pendingWriteCount ?? 0) > 0 else { return .terminateNow }
        startupTask?.cancel()
        Task {
            if let drain {
                // Bounded, so a wedged audio driver cannot block quitting.
                let drained = TerminationFlag()
                Task { await drain.value; drained.set() }
                for _ in 0..<60 where !drained.isSet { try? await Task.sleep(for: .milliseconds(50)) }
            }
            await startupTask?.value
            configuration?.stopWatching()
            await configuration?.flush()
            sender.reply(toApplicationShouldTerminate: true)
        }
        return .terminateLater
    }

    func windowWillClose(_ notification: Notification) {
        if (notification.object as? NSWindow) === mainWindow {
            controller.isMainWindowOpen = false
            NSApp.setActivationPolicy(.accessory)
        }
    }

    @objc private func showWindow() {
        guard controller != nil else { reopenRequested = true; return }
        popover?.performClose(nil)
        if mainWindow == nil {
            let window = NSWindow(
                contentRect: NSRect(x: 0, y: 0, width: 940, height: 700),
                styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView], backing: .buffered, defer: false
            )
            window.title = InlayBuild.current.displayName
            // The root view paints one glass surface under a transparent
            // titlebar. An opaque titlebar lets AppKit derive its color from
            // whichever page happens to sit at the top edge, so the bar
            // changed color between tabs.
            window.titlebarAppearsTransparent = true
            window.titleVisibility = .visible
            window.toolbarStyle = .unified
            window.titlebarSeparatorStyle = .none
            window.backgroundColor = NSColor(InlayPalette.canvas)
            window.isReleasedWhenClosed = false
            window.minSize = NSSize(width: 820, height: 620)
            window.contentViewController = NSHostingController(rootView: InlayWindowView(controller: controller, initialPage: initialPage))
            window.delegate = self
            if !window.setFrameUsingName(InlayBuild.current.windowAutosaveName) { window.center() }
            window.setFrameAutosaveName(InlayBuild.current.windowAutosaveName)
            mainWindow = window
        }
        NSApp.setActivationPolicy(.regular)
        NSApp.activate(ignoringOtherApps: true)
        mainWindow?.makeKeyAndOrderFront(nil)
        controller.isMainWindowOpen = true
        controller.refreshPermissions()
    }

    @objc private func togglePopover() {
        if popover.isShown {
            popover.performClose(nil)
        } else if let button = statusItem.button {
            controller.refreshPermissions()
            // Settle SwiftUI's height before AppKit chooses the on-screen frame.
            // Late hosting-view resizing can otherwise grow the popover upwards.
            let fitted = menuContent.sizeThatFits(in: NSSize(
                width: InlayMenuView.width, height: .greatestFiniteMagnitude
            ))
            let size = NSSize(width: ceil(fitted.width), height: ceil(fitted.height))
            menuContent.preferredContentSize = size
            menuContent.view.setFrameSize(size)
            popover.contentSize = size
            menuContent.view.layoutSubtreeIfNeeded()
            let bottomEdge: NSRectEdge = button.isFlipped ? .maxY : .minY
            popover.show(relativeTo: button.bounds, of: button, preferredEdge: bottomEdge)
            popover.contentViewController?.view.window?.makeKey()
        }
    }

    @objc private func quit() { NSApp.terminate(nil) }

    private func configureStatusItem() {
        // Keep the slot present while swapping artwork; a status transition
        // must never depend on the new image's intrinsic width.
        statusItem = NSStatusBar.system.statusItem(withLength: InlayBuild.current.isDevelopment ? 62 : 30)
        if let button = statusItem.button {
            InlayBrand.updateStatusButton(button, activity: controller.activity, shortcut: controller.shortcut,
                                         activationMode: controller.activationMode,
                                         showsAttention: controller.attentionPresented)
        }
        statusItem.button?.target = self
        statusItem.button?.action = #selector(togglePopover)
        popover = NSPopover()
        popover.behavior = .transient
        menuContent = NSHostingController(rootView: InlayMenuView(
            controller: controller, openWindow: { [weak self] in self?.showWindow() },
            quit: { NSApp.terminate(nil) },
            closeMenu: { [weak self] in self?.popover?.performClose(nil) }
        ))
        // This compact menu has bounded status/preview slots. Keep its frame
        // stable while open, and remeasure current content on the next opening.
        menuContent.sizingOptions = []
        popover.contentViewController = menuContent
        activitySubscription = controller.$activity
            .combineLatest(controller.$shortcut, controller.$activationMode, controller.$attentionPresented)
            .removeDuplicates { $0.0 == $1.0 && $0.1 == $1.1 && $0.2 == $1.2 && $0.3 == $1.3 }
            .sink { [weak self] activity, shortcut, activationMode, attention in
                guard let button = self?.statusItem.button else { return }
                InlayBrand.updateStatusButton(button, activity: activity, shortcut: shortcut,
                                              activationMode: activationMode, showsAttention: attention)
            }
    }

    private func configureApplicationMenu() {
        let main = NSMenu()
        let appItem = NSMenuItem()
        let appMenu = NSMenu()
        let show = NSMenuItem(title: "Open \(InlayBuild.current.displayName)", action: #selector(showWindow), keyEquivalent: ",")
        show.target = self
        appMenu.addItem(show)
        appMenu.addItem(.separator())
        let quit = NSMenuItem(title: "Quit \(InlayBuild.current.displayName)", action: #selector(self.quit), keyEquivalent: "q")
        quit.target = self
        appMenu.addItem(quit)
        appItem.submenu = appMenu
        main.addItem(appItem)

        let editItem = NSMenuItem()
        let edit = NSMenu(title: "Edit")
        for (title, action, key, modifiers) in [
            ("Undo", "undo:", "z", NSEvent.ModifierFlags.command),
            ("Redo", "redo:", "Z", NSEvent.ModifierFlags([.command, .shift])),
            ("Cut", "cut:", "x", .command), ("Copy", "copy:", "c", .command),
            ("Paste", "paste:", "v", .command), ("Select All", "selectAll:", "a", .command),
        ] {
            let item = NSMenuItem(title: title, action: Selector(action), keyEquivalent: key)
            item.keyEquivalentModifierMask = modifiers
            edit.addItem(item)
        }
        editItem.submenu = edit
        main.addItem(editItem)
        NSApp.mainMenu = main
    }
}

enum DictationPanelLayout {
    static let inset: CGFloat = 12

    static var contentSize: NSSize {
        NSSize(width: DictationHUD.width + 2 * inset, height: DictationHUD.height + DictationHUD.noticeHeight + 2 * inset)
    }

    static func windowFrame(from frame: NSRect, showsNotice: Bool, compact: Bool = false, capturing: Bool = false, confirmed: Bool = false) -> NSRect {
        let height = contentSize.height - (showsNotice ? 0 : DictationHUD.noticeHeight)
        let width: CGFloat
        if showsNotice { width = contentSize.width }
        else if compact { width = DictationHUD.height + 2 * inset }
        else if confirmed { width = DictationHUD.confirmationWidth + 2 * inset }
        else if capturing { width = DictationHUD.recordingWidth + 2 * inset }
        else { width = contentSize.width }
        return NSRect(x: frame.midX - width / 2, y: frame.maxY - height, width: width, height: height)
    }

    static func contentFrame(in windowSize: NSSize) -> NSRect {
        NSRect(x: (windowSize.width - contentSize.width) / 2, y: windowSize.height - contentSize.height,
               width: contentSize.width, height: contentSize.height)
    }
}

private final class DictationPanel: NSPanel {
    private let hostedHUD: NSView
    private let presentation = DictationHUDPresentation()
    private var noticeSubscription: AnyCancellable?
    private var activitySubscription: AnyCancellable?
    private var compactTask: Task<Void, Never>?
    private var activity: DictationActivity = .idle
    private var showsAttention = false
    private var confirmsCopy = false
    private var showsNotice = false
    private var compact = false

    init(controller: InlayController) {
        let hostingView = NSHostingView(rootView: DictationHUD(controller: controller, presentation: presentation)
            .padding(DictationPanelLayout.inset))
        hostingView.sizingOptions = []
        hostedHUD = hostingView
        let initialFrame = DictationPanelLayout.windowFrame(
            from: NSRect(origin: .zero, size: DictationPanelLayout.contentSize), showsNotice: false
        )
        super.init(contentRect: initialFrame,
                   styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        isFloatingPanel = true
        level = .statusBar
        // Join other apps' Stage Manager sets and full-screen spaces without
        // activating Inlay or taking keyboard focus from the insertion target.
        collectionBehavior = [.canJoinAllSpaces, .canJoinAllApplications, .fullScreenAuxiliary, .ignoresCycle]
        backgroundColor = .clear
        isOpaque = false
        hasShadow = false
        hidesOnDeactivate = false
        ignoresMouseEvents = false
        isReleasedWhenClosed = false
        animationBehavior = .none
        let container = NSView(frame: NSRect(origin: .zero, size: initialFrame.size))
        contentView = container
        container.addSubview(hostedHUD)
        hostedHUD.frame = DictationPanelLayout.contentFrame(in: frame.size)
        noticeSubscription = controller.recordingFeedback.$limitNotice
            .combineLatest(controller.$pendingPersistenceError)
            .map { notice, persistenceError in notice != nil || persistenceError != nil }
            .removeDuplicates()
            .sink { [weak self] visible in self?.setNoticeVisible(visible) }
        activitySubscription = controller.$activity
            .combineLatest(controller.$attentionPresented, controller.$lastDeliveryStatus)
            .sink { [weak self] activity, attention, delivery in
                guard let self else { return }
                self.activity = activity
                showsAttention = attention
                confirmsCopy = DictationHUD.confirmsCopy(activity, delivery)
                updateCompactState()
            }
    }

    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }

    private func setNoticeVisible(_ visible: Bool) {
        guard visible != showsNotice else { return }
        showsNotice = visible
        // Only extend the native hit area while the notice is visible. Keep
        // the hosted content anchored to the top so the capsule never moves.
        updateFrame()
    }

    private func updateFrame() {
        setFrame(DictationPanelLayout.windowFrame(from: frame, showsNotice: showsNotice,
                                                   compact: compact && !confirmsCopy, capturing: activity.isCapturing,
                                                   confirmed: compact && confirmsCopy), display: false)
        hostedHUD.frame = DictationPanelLayout.contentFrame(in: frame.size)
    }

    private func updateCompactState() {
        compactTask?.cancel()
        if activity.isBusy || (showsAttention && !confirmsCopy) {
            compact = false
            updateFrame()
        } else {
            compactTask = Task { [weak self] in
                // Let the visual finish contracting before trimming the native
                // window, so its invisible sides no longer intercept clicks.
                if !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
                    do { try await Task.sleep(for: .seconds(DictationHUD.morphDuration + 0.04)) }
                    catch { return }
                }
                guard let self, !Task.isCancelled, presentation.id != nil else { return }
                compact = true
                updateFrame()
            }
        }
    }

    func dismiss() {
        compactTask?.cancel()
        let dismissedID = presentation.id
        guard dismissedID != nil else { return }
        if NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
            presentation.id = nil
            orderOut(nil)
            return
        }
        NSAnimationContext.runAnimationGroup { context in
            context.duration = 0.2
            animator().alphaValue = 0
        } completionHandler: { [weak self] in
            Task { @MainActor [weak self] in
                guard let self, presentation.id == dismissedID else { return }
                presentation.id = nil
                orderOut(nil)
            }
        }
    }

    func present() {
        compact = false
        updateFrame()
        presentation.id = UUID()
        alphaValue = 1
        updateCompactState()
        let mouse = NSEvent.mouseLocation
        let screen = NSScreen.screens.first(where: { $0.frame.contains(mouse) }) ?? NSScreen.main
        if let screen {
            let visible = screen.visibleFrame
            let noticeOffset = showsNotice ? DictationHUD.noticeHeight : 0
            setFrameOrigin(NSPoint(x: visible.midX - frame.width / 2, y: visible.minY + 20 - noticeOffset))
        }
        orderFrontRegardless()
    }
}

@MainActor
private final class TerminationFlag {
    private(set) var isSet = false
    func set() { isSet = true }
}
