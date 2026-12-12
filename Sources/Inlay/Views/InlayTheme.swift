import AppKit
import SwiftUI

enum InlayPalette {
    // Glacier is the dark counterpart to Inlay's unchanged warm light palette.
    static let ink = adaptive(light: 0x352D3A, dark: 0xEDF5FA, contrastLight: 0x241E28, contrastDark: 0xFFFFFF)
    static let muted = adaptive(light: 0x6B6270, dark: 0xA4B8C7, contrastLight: 0x514955, contrastDark: 0xDAEAF5)
    static let faint = muted
    static let canvas = adaptive(light: 0xF8F6F2, dark: 0x1B252E)
    // Opaque equivalents of the mockup's raised glass layers keep long text legible.
    static let surface = adaptive(light: 0xFFFDF9, dark: 0x222C35)
    static let sidebar = adaptive(light: 0xEDE8E4, dark: 0x2B3E4D)
    static let tint = adaptive(light: 0xEEE2DE, dark: 0xB2DFFF, darkAlpha: 0.08, contrastDark: 0x3A5265)
    static let line = adaptive(light: 0xE5DFE1, dark: 0x485B6B, contrastLight: 0x8F8190, contrastDark: 0xA6C1D5)
    static let accent = adaptive(light: 0xC5513E, dark: 0xA7D6F5, contrastLight: 0xA93F2F, contrastDark: 0xD2ECFF)
    /// A slightly deeper light-appearance vermilion keeps small text legible.
    static let accentInk = adaptive(light: 0xB44634, dark: 0xA7D6F5, contrastLight: 0x963325, contrastDark: 0xD2ECFF)
    static let onAccent = adaptive(light: 0xFFFFFF, dark: 0x192C3A)
    static let glassTint = adaptive(light: 0xF8F6F2, dark: 0x223949)
    static let ribbon = adaptive(light: 0x79B5EF, dark: 0x92CDFB, contrastLight: 0x216AA5, contrastDark: 0xCBE9FF)
    static let audioFile = adaptive(light: 0x286AB2, dark: 0x96CAFF, contrastLight: 0x14538D, contrastDark: 0xCEEBFF)
    static let success = Color(nsColor: .systemGreen)
    static let warning = adaptive(light: 0xA65A00, dark: 0xFF9F0A, contrastLight: 0x8A4A00, contrastDark: 0xFFB340)

    private static func adaptive(light: UInt32, dark: UInt32, darkAlpha: CGFloat = 1,
                                 contrastLight: UInt32? = nil, contrastDark: UInt32? = nil) -> Color {
        Color(nsColor: NSColor(name: nil) { appearance in
            let match = appearance.bestMatch(from: [.accessibilityHighContrastDarkAqua,
                                                     .accessibilityHighContrastAqua, .darkAqua, .aqua]) ?? .aqua
            let value: UInt32
            switch match {
            case .accessibilityHighContrastDarkAqua: value = contrastDark ?? dark
            case .accessibilityHighContrastAqua: value = contrastLight ?? light
            case .darkAqua: value = dark
            default: value = light
            }
            return NSColor(srgbRed: CGFloat((value >> 16) & 0xFF) / 255,
                           green: CGFloat((value >> 8) & 0xFF) / 255,
                           blue: CGFloat(value & 0xFF) / 255, alpha: match == .darkAqua ? darkAlpha : 1)
        })
    }
}

/// The window's one glass layer: behind-window material tinted with the
/// palette, painted edge-to-edge under a transparent titlebar. The sidebar
/// and titlebar look through it; reading and editing surfaces stay solid.
/// Every page sees the same bar because no page paints the top strip itself.
struct InlayWindowGlassSurface: View {
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @Environment(\.colorSchemeContrast) private var contrast

    var body: some View {
        if reduceTransparency || contrast == .increased {
            InlayPalette.canvas
        } else {
            InlayBehindWindowMaterial()
                .overlay(InlayPalette.glassTint.opacity(colorScheme == .dark ? 0.58 : 0.5))
                .overlay {
                    LinearGradient(colors: [.white.opacity(colorScheme == .dark ? 0.07 : 0.35), .clear],
                                   startPoint: .top, endPoint: .center)
                }
                .allowsHitTesting(false)
                .accessibilityHidden(true)
        }
    }
}

/// A blue tint over the window glass, deepening the sidebar column (and its
/// slice of the titlebar) without a second material seam.
struct InlaySidebarSurface: View {
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @Environment(\.colorSchemeContrast) private var contrast

    var body: some View {
        if reduceTransparency || contrast == .increased {
            InlayPalette.sidebar
        } else {
            InlayPalette.sidebar.opacity(colorScheme == .dark ? 0.34 : 0.62)
                .overlay {
                    LinearGradient(colors: [.white.opacity(0.05), .clear],
                                   startPoint: .topLeading, endPoint: .bottomTrailing)
                }
                .allowsHitTesting(false)
                .accessibilityHidden(true)
        }
    }
}

/// Glass strip above detail content, exactly filling the titlebar area.
/// Pages whose scroll view reaches the top edge scroll *under* it and are
/// blurred by the material, like a native toolbar; other pages simply show
/// the same tinted glass. Height comes from the safe-area inset, so it
/// matches the system titlebar on every OS version and window state.
struct InlayTitlebarGlassStrip: View {
    var topInset: CGFloat
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @Environment(\.colorSchemeContrast) private var contrast

    var body: some View {
        VStack(spacing: 0) {
            ZStack {
                if reduceTransparency || contrast == .increased {
                    InlayPalette.canvas
                } else {
                    Rectangle().fill(.ultraThinMaterial)
                    InlayPalette.glassTint.opacity(colorScheme == .dark ? 0.52 : 0.45)
                    LinearGradient(colors: [.white.opacity(colorScheme == .dark ? 0.07 : 0.3), .clear],
                                   startPoint: .top, endPoint: .bottom)
                }
            }
            .frame(height: topInset)
            Rectangle()
                .fill(InlayPalette.line.opacity(contrast == .increased ? 1 : 0.55))
                .frame(height: 0.5)
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
}

private struct InlayBehindWindowMaterial: NSViewRepresentable {
    func makeNSView(context: Context) -> NSVisualEffectView {
        let view = NSVisualEffectView()
        view.material = .underWindowBackground
        view.blendingMode = .behindWindow
        view.state = .followsWindowActiveState
        return view
    }

    func updateNSView(_ view: NSVisualEffectView, context: Context) {}
}

/// NSPopover already provides the native glass. Give its contents a quiet slate
/// tint without adding a second glass container, corner, or hit-testing layer.
struct InlayMenuSurface: View {
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @Environment(\.colorSchemeContrast) private var contrast

    var body: some View {
        if colorScheme == .dark {
            if reduceTransparency || contrast == .increased {
                InlayPalette.surface
            } else {
                InlayPalette.glassTint.opacity(0.71)
                    .overlay {
                        LinearGradient(colors: [.white.opacity(0.07), .clear],
                                       startPoint: .topLeading, endPoint: .bottomTrailing)
                    }
            }
        } else {
            Color.clear
        }
    }
}

struct InlayMark: View {
    var color: Color = InlayPalette.ink
    var size: CGFloat = 26

    var body: some View {
        InlayLogo()
            .fill(color)
            .frame(width: size, height: size)
            .accessibilityHidden(true)
    }
}

/// Delegate interaction, focus, disabled states, and sizing to the system styles.
struct InlayPrimaryButtonStyle: PrimitiveButtonStyle {
    var prominent = true

    @ViewBuilder
    func makeBody(configuration: Configuration) -> some View {
        if prominent {
            Button(configuration)
                .buttonStyle(.borderedProminent)
                .foregroundStyle(InlayPalette.onAccent)
                .controlSize(.regular)
        } else {
            Button(configuration)
                .buttonStyle(.bordered)
                .controlSize(.regular)
        }
    }
}

struct InlayQuietButtonStyle: PrimitiveButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        Button(configuration)
            .buttonStyle(.borderless)
            .controlSize(.regular)
    }
}

/// A consistent label and hit area for compact, icon-only settings actions.
struct InlayControlIcon: View {
    var systemName: String

    var body: some View {
        Image(systemName: systemName)
            .font(.system(size: 13, weight: .medium))
            .frame(width: 28, height: 28)
            .contentShape(Rectangle())
    }
}

/// A grouped settings surface for content that needs a flexible, non-Form layout.
struct InlaySettingsGroup<Content: View>: View {
    @Environment(\.colorSchemeContrast) private var contrast
    private let content: Content

    init(@ViewBuilder content: () -> Content) { self.content = content() }

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 10, style: .continuous)
        content
            .background {
                shape.fill(InlayPalette.surface)
            }
            .clipShape(shape)
            .overlay {
                shape.strokeBorder(InlayPalette.line, lineWidth: contrast == .increased ? 1 : 0.5)
            }
    }
}

struct SettingsIcon: View {
    var symbol: String
    var color: Color

    var body: some View {
        Image(systemName: symbol)
            .font(.system(size: 13, weight: .medium))
            .foregroundStyle(.white)
            .frame(width: 24, height: 24)
            .background(color.gradient, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
            .accessibilityHidden(true)
    }
}

/// Keep the live waveform and controls out of the glass compositor.
struct InlayFloatingSurface: ViewModifier {
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @Environment(\.colorSchemeContrast) private var contrast

    private let shape = Capsule()
    private var dark: Bool { colorScheme == .dark }

    @ViewBuilder
    func body(content: Content) -> some View {
        if reduceTransparency || contrast == .increased {
            content
                .background(InlayPalette.surface, in: shape)
                .overlay { shape.strokeBorder(InlayPalette.ink.opacity(0.35), lineWidth: 1) }
        } else {
            content.background {
                glass
                    .overlay { shape.fill(reflection) }
                    .overlay { shape.strokeBorder(rim, lineWidth: 1) }
                    .overlay { shape.stroke(.black.opacity(0.18), lineWidth: 0.5) }
                    .allowsHitTesting(false)
            }
        }
    }

    @ViewBuilder private var glass: some View {
        if #available(macOS 26.0, *) {
            Color.clear.glassEffect(.clear, in: shape)
                // Preserve contrast over a desktop of either brightness.
                .overlay {
                    shape.fill(dark ? .black.opacity(0.52) : .white.opacity(0.62))
                        .shadow(color: .black.opacity(0.24), radius: 5, y: 3)
                }
        } else {
            shape.fill(.thinMaterial)
                .shadow(color: .black.opacity(0.15), radius: 5, y: 3)
        }
    }

    // A broad reflection from the upper left and a smaller return at the
    // opposite edge leave the center clear for the moving ribbon.
    private var reflection: LinearGradient {
        LinearGradient(stops: [
            .init(color: .white.opacity(dark ? 0.42 : 0.90), location: 0),
            .init(color: .clear, location: 0.4),
            .init(color: .white.opacity(dark ? 0.13 : 0.25), location: 0.8),
            .init(color: .clear, location: 1)
        ], startPoint: UnitPoint(x: 0.36, y: -0.84), endPoint: UnitPoint(x: 0.64, y: 1.84))
    }

    private var rim: LinearGradient {
        LinearGradient(colors: [
            .white.opacity(dark ? 0.78 : 0.96), .white.opacity(0.18),
            .white.opacity(0.08), .white.opacity(dark ? 0.62 : 0.90)
        ], startPoint: .top, endPoint: .bottom)
    }
}

struct StatusDot: View {
    var isReady: Bool
    var size: CGFloat = 6
    @Environment(\.accessibilityDifferentiateWithoutColor) private var differentiateWithoutColor

    var body: some View {
        Group {
            if differentiateWithoutColor {
                Image(systemName: isReady ? "checkmark.circle.fill" : "exclamationmark.triangle.fill")
                    .font(.caption)
                    .foregroundStyle(isReady ? InlayPalette.success : InlayPalette.warning)
            } else {
                Circle()
                    .fill(isReady ? InlayPalette.success : InlayPalette.warning)
                    .frame(width: size, height: size)
            }
        }
        .accessibilityHidden(true)
    }
}

struct MicrophoneTestLabel: View {
    var inputName: String
    var isCapturing: Bool
    var isHeldFn = false

    var body: some View {
        HStack(spacing: 9) {
            Image(systemName: isHeldFn ? "waveform" : (isCapturing ? "stop.fill" : "mic"))
                .font(.system(size: 12))
                .frame(width: 16)
                .foregroundStyle(InlayPalette.accentInk)
            Text(isHeldFn ? "Release fn to finish" : inputName)
                .lineLimit(1)
                .truncationMode(.middle)
                .frame(maxWidth: .infinity, alignment: .center)
            Image(systemName: isHeldFn ? "arrow.up" : (isCapturing ? "checkmark" : "play.fill"))
                .font(.system(size: 10, weight: .medium))
                .frame(width: 16)
                .foregroundStyle(InlayPalette.muted)
        }
        .frame(maxWidth: .infinity, minHeight: 24)
        .contentShape(Rectangle())
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(isHeldFn ? "Release fn to finish" : (isCapturing ? "Finish dictation" : "Test \(inputName)"))
    }
}

struct KeyCap: View {
    var key: HoldKey
    var isPressed = false

    var body: some View {
        HStack(spacing: 7) {
            Text(key.symbol)
                .font(.system(size: 15, weight: .medium))
            if key != .fn {
                Text(key.title)
                    .font(.callout)
                    .lineLimit(1)
            }
        }
        .foregroundStyle(isPressed ? InlayPalette.accentInk : InlayPalette.muted)
        .padding(.horizontal, 9)
        .frame(height: 27)
        .background {
            RoundedRectangle(cornerRadius: 5, style: .continuous)
                .fill(isPressed ? InlayPalette.tint : InlayPalette.surface)
                .overlay {
                    RoundedRectangle(cornerRadius: 5, style: .continuous)
                        .strokeBorder(isPressed ? InlayPalette.accentInk : InlayPalette.line, lineWidth: 0.5)
                }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(key.title)
        .accessibilityValue(isPressed ? "Pressed" : "Not pressed")
    }
}

struct InlayHoldKeyCap: View {
    var key: HoldKey
    var titleOverride: String?
    var isPressed = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.colorSchemeContrast) private var contrast

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 12, style: .continuous)
        ZStack(alignment: .top) {
            shape.fill(InlayPalette.line)
                .frame(height: 60)
                .offset(y: 4)
            Text(titleOverride ?? key.symbol)
                .font(.system(size: titleOverride != nil ? 20 : (key == .fn ? 27 : 30), weight: .regular))
                .foregroundStyle(InlayPalette.accentInk)
                .frame(width: 64, height: 60)
                .background(isPressed ? InlayPalette.tint : InlayPalette.surface, in: shape)
                .overlay { shape.strokeBorder(InlayPalette.line, lineWidth: contrast == .increased ? 1.5 : 0.7) }
                .offset(y: isPressed ? 3 : 0)
        }
        .frame(width: 64, height: 64)
        .animation(reduceMotion ? nil : .easeOut(duration: 0.1), value: isPressed)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(titleOverride ?? key.title)
        .accessibilityValue(isPressed ? "Pressed" : "Not pressed")
    }
}

/// Both silhouettes follow the microphone history. The lighter trail shows the
/// same signal a few samples earlier, with no independent motion during silence.
struct RecordingRibbon: View {
    @ObservedObject var feedback: RecordingFeedback
    var height: CGFloat = 24
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let sequence = feedback.levelSequence
        ZStack {
            Ribbon(levels: feedback.levels, sequence: sequence, delay: 2.8)
                .fill(InlayPalette.ribbon.opacity(0.35))
            Ribbon(levels: feedback.levels, sequence: sequence, delay: 0)
                .fill(InlayPalette.ribbon)
        }
        .frame(width: 56, height: height)
        .animation(reduceMotion ? nil : .linear(duration: 0.025), value: sequence)
        .accessibilityHidden(true)
    }

    private struct Ribbon: Shape {
        let levels: [Float]
        let sequence: Double
        let delay: Double
        var animatableData: Double

        init(levels: [Float], sequence: Double, delay: Double) {
            self.levels = levels
            self.sequence = sequence
            self.delay = delay
            animatableData = sequence
        }

        func path(in rect: CGRect) -> Path {
            // Scroll the sampling window by one position between 25 ms updates.
            let end = Double(levels.count - 1) - delay - min(1, max(0, sequence - animatableData))
            let steps = max(1, Int(rect.width))
            var path = Path()
            var bottom: [CGPoint] = []
            for step in 0...steps {
                let x = Double(step) / Double(steps)
                let index = max(0, end - (1 - x) * 8.5)
                let left = Int(index)
                let right = min(left + 1, levels.count - 1)
                let mix = (1 - cos(.pi * (index - Double(left)))) / 2
                let level = Double(levels[left]) + mix * Double(levels[right] - levels[left])
                let taper = pow(max(0, sin(.pi * x)), 0.65)
                let halfHeight = 0.6 + (rect.height / 2 - 1.4) * taper * level
                let top = CGPoint(x: rect.minX + rect.width * x, y: rect.midY - halfHeight)
                if step == 0 { path.move(to: top) } else { path.addLine(to: top) }
                bottom.append(CGPoint(x: top.x, y: rect.midY + halfHeight))
            }
            for point in bottom.reversed() { path.addLine(to: point) }
            path.closeSubpath()
            return path
        }
    }
}

/// A clock subscribes to whole seconds, not individual meter samples.
struct RecordingElapsedTime: View {
    let feedback: RecordingFeedback
    var alignment: Alignment = .trailing
    @State private var seconds = 0

    var body: some View {
        Text(verbatim: "0:00:00")
            .hidden()
            .overlay(alignment: alignment) { Text(inlayDuration(Double(seconds))) }
            .monospacedDigit()
            .lineLimit(1)
            .minimumScaleFactor(0.9)
            .accessibilityElement(children: .ignore)
            .onReceive(feedback.$elapsedSeconds.removeDuplicates()) { seconds = $0 }
            .accessibilityLabel("Recording time")
            .accessibilityValue(inlayDuration(Double(seconds)))
    }
}

struct InlayRule: View {
    var body: some View {
        Divider()
            .accessibilityHidden(true)
    }
}

struct PermissionRow: View {
    var title: String
    var detail: String
    var granted: Bool
    var reviewGranted = false
    var action: () -> Void

    var body: some View {
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 3) {
                Text(title)
                    .font(.body)
                    .foregroundStyle(InlayPalette.ink)
                Text(detail)
                    .font(.caption)
                    .foregroundStyle(InlayPalette.muted)
            }

            Spacer(minLength: 10)

            if granted {
                HStack(spacing: 8) {
                    Text("Allowed")
                        .foregroundStyle(.secondary)
                    if reviewGranted {
                        Button(action: action) {
                            InlayControlIcon(systemName: "info.circle")
                                .foregroundStyle(.secondary)
                        }
                        .buttonStyle(.borderless)
                        .help("Open \(title) settings")
                        .accessibilityLabel("\(title) allowed. Open settings.")
                    }
                }
            } else {
                Button("Allow", action: action)
                    .buttonStyle(InlayPrimaryButtonStyle(prominent: false))
                    .accessibilityLabel("Allow \(title)")
            }
        }
        .frame(minHeight: 45)
    }
}

struct InlineNotice: View {
    var message: String
    var isError = false

    var body: some View {
        HStack(alignment: .top, spacing: 9) {
            Image(systemName: isError ? "exclamationmark.circle" : "info.circle")
                .font(.system(size: 13))
                .padding(.top, 1)
            Text(message)
                .font(.caption)
                .lineSpacing(3)
                .fixedSize(horizontal: false, vertical: true)
        }
        .foregroundStyle(isError ? InlayPalette.warning : InlayPalette.muted)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(12)
        .background((isError ? InlayPalette.warning : InlayPalette.muted).opacity(0.06))
        .clipShape(RoundedRectangle(cornerRadius: 9))
    }
}

func inlayDuration(_ seconds: Double) -> String {
    let total = max(0, Int(seconds.isFinite ? seconds : 0))
    if total >= 3_600 { return String(format: "%d:%02d:%02d", total / 3_600, total / 60 % 60, total % 60) }
    return String(format: "%d:%02d", total / 60, total % 60)
}

/// Reserve the action-feedback slot so an error never moves the controls below it.
struct InlayActionMessage: View {
    var message: String?

    var body: some View {
        Text(message ?? "")
            .font(.caption)
            .foregroundStyle(InlayPalette.warning)
            .lineLimit(2)
            .frame(maxWidth: .infinity, alignment: .leading)
            .frame(height: 32, alignment: .topLeading)
            .help(message ?? "")
            .accessibilityHidden(message == nil)
    }
}
