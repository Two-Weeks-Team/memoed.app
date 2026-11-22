import SwiftUI
import UIKit

enum MemoedStyle {
    static let paper = color(light: 0xFFFFFF, dark: 0x171916)
    static let ink = color(light: 0x20211F, dark: 0xF5F5F1)
    static let muted = color(light: 0x606660, dark: 0xB2B8AF)
    static let line = color(light: 0xD7DCD6, dark: 0x494E47)
    static let surface = color(light: 0xFAF9F6, dark: 0x242722)
    static let accent = color(light: 0x264DAE, dark: 0xA7BDFF)
    static let largerReadingTextKey = "memoed.largerReadingText"

    static func passageFont(for locale: Locale) -> Font {
        let korean = locale.language.languageCode?.identifier == "ko"
        return .custom(korean ? "NanumMyeongjo" : "Georgia", size: 17, relativeTo: .body)
    }

    private static func color(light: UInt32, dark: UInt32) -> Color {
        Color(uiColor: UIColor { traits in
            let rgb = traits.userInterfaceStyle == .dark ? dark : light
            return UIColor(red: CGFloat((rgb >> 16) & 255) / 255,
                           green: CGFloat((rgb >> 8) & 255) / 255,
                           blue: CGFloat(rgb & 255) / 255,
                           alpha: 1)
        })
    }
}

struct ProductSettingsSheet: View {
    @AppStorage(MemoedStyle.largerReadingTextKey) private var largerReadingText = false
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast

    init() {}

    private var secondaryTextColor: Color {
        colorSchemeContrast == .increased ? MemoedStyle.ink.opacity(0.82) : MemoedStyle.muted
    }

    var body: some View {
        NavigationStack {
            List {
                Section("Text size") {
                    Toggle("Larger reading text", isOn: $largerReadingText)
                    .tint(MemoedStyle.accent)
                    .accessibilityIdentifier("settings.largeText")
                    .listRowBackground(MemoedStyle.surface)
                }

                Section("Storage and sharing") {
                    VStack(alignment: .leading, spacing: 4) {
                        Text("Stored on this device")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(MemoedStyle.ink)
                        Text("Your originals and preparation plans are encrypted on this iPhone.")
                            .font(.caption)
                            .foregroundStyle(secondaryTextColor)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .padding(.vertical, 3)
                    .accessibilityElement(children: .combine)
                    .accessibilityIdentifier("settings.storageStatus")
                    .listRowBackground(MemoedStyle.surface)

                    VStack(alignment: .leading, spacing: 4) {
                        Text("Excerpt review before sharing")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(MemoedStyle.ink)
                        Text("Review the selected excerpt before sharing it.")
                            .font(.caption)
                            .foregroundStyle(secondaryTextColor)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .padding(.vertical, 3)
                    .accessibilityElement(children: .combine)
                    .accessibilityIdentifier("settings.shareInfo")
                    .listRowBackground(MemoedStyle.surface)
                }

                Section("Permissions") {
                    if let settingsURL = URL(string: UIApplication.openSettingsURLString) {
                        Button {
                            openURL(settingsURL)
                        } label: {
                            HStack(spacing: 12) {
                                Text("Camera and microphone")
                                    .font(.body)
                                    .foregroundStyle(MemoedStyle.accent)
                                Spacer()
                                Image(systemName: "arrow.up.forward.app")
                                    .font(.subheadline.weight(.medium))
                                    .foregroundStyle(MemoedStyle.muted)
                                    .accessibilityHidden(true)
                            }
                            .frame(minHeight: 44)
                            .contentShape(Rectangle())
                        }
                        .accessibilityIdentifier("settings.openAppSettings")
                        .listRowBackground(MemoedStyle.surface)
                    }
                }
            }
            .listStyle(.insetGrouped)
            .scrollContentBackground(.hidden)
            .background(MemoedStyle.paper)
            .accessibilityIdentifier("settings.sheet")
            .navigationTitle("Settings")
            .navigationBarTitleDisplayMode(.inline)
            .toolbarBackground(MemoedStyle.paper, for: .navigationBar)
            .toolbarBackground(.visible, for: .navigationBar)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Done") {
                        dismiss()
                    }
                    .fontWeight(.semibold)
                    .foregroundStyle(MemoedStyle.ink)
                    .accessibilityIdentifier("settings.done")
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .presentationBackground(MemoedStyle.paper)
    }
}
