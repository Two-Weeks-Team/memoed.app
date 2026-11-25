import Foundation
import FirebaseAppCheck
import FirebaseAuth
import FirebaseCore

/// Firebase session pieces the iOS question host needs: the App Check provider,
/// App Check tokens for the Memoed authority, and a Firebase ID token.
/// docs/execution/v5.5/ios-question-authority-contract.md §2.
public enum MemoedFirebaseSession {
    public enum AppCheckProvider: String, Sendable {
        /// `AppCheckDebugProviderFactory`. The SDK reads a pre-registered token from
        /// the `FIRAAppCheckDebugToken` launch environment variable; without it the
        /// SDK makes up a random token that the console has not registered.
        case debug
    }

    public enum SessionError: Error, Equatable { case appCheckUnavailable }

    /// Installs the provider. It must run before `FirebaseApp.configure`.
    public static func installAppCheckProvider(_ provider: AppCheckProvider) {
        switch provider {
        case .debug: AppCheck.setAppCheckProviderFactory(AppCheckDebugProviderFactory())
        }
    }

    /// A regular (cached) App Check token for `X-Firebase-AppCheck` on authority requests.
    /// AI Logic requests use limited-use tokens through `aiPort`.
    public static func appCheckToken(app: FirebaseApp, limitedUse: Bool = false) async throws -> String {
        guard let appCheck = AppCheck.appCheck(app: app) else { throw SessionError.appCheckUnavailable }
        let token = limitedUse ? try await appCheck.limitedUseToken() : try await appCheck.token(forcingRefresh: false)
        return token.token
    }

    /// Firebase ID token for `Authorization`. iOS Google sign-in is deferred (Sync is
    /// Android scope), so the question host signs in anonymously once and keeps that user.
    public static func idToken(app: FirebaseApp) async throws -> (uid: String, token: String) {
        let auth = Auth.auth(app: app)
        let user: User
        if let current = auth.currentUser {
            user = current
        } else {
            user = try await auth.signInAnonymously().user
        }
        return (user.uid, try await user.getIDToken())
    }

    /// Local sign-out: removes the anonymous user Firebase Auth keeps in the Keychain (return cleanup).
    public static func signOut(app: FirebaseApp) throws {
        try Auth.auth(app: app).signOut()
    }

    /// The Apple SDK port for the cloud question route. AI Logic requests carry
    /// limited-use App Check tokens.
    public static func aiPort(app: FirebaseApp,
                              media: @escaping MemoedAppleSdkPort.MediaResolver) -> MemoedAppleSdkPort {
        nonisolated(unsafe) let app = app
        return MemoedAppleSdkPort(app: { app }, media: media, useLimitedUseAppCheckTokens: true)
    }
}
