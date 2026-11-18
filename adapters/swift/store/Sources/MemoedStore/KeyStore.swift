import Foundation
import CryptoKit
import Security
import LocalAuthentication

public enum StoreError: Error, Equatable {
    case closed, invalidInput, unsupportedSchema, keyUnavailable, keychain(Int32)
    case sqlite(Int32), conflict, staleGeneration, removed, notReady, missingOriginal
    case authentication, incompletePurge, nonceExhausted, authorityRequired, erasePending, cacheCorrupt, protectionUnavailable
}
public protocol StoreKeyProvider: Sendable {
    /// Creation is permitted only for a newly initialized Store or explicit
    /// rotation. Missing keys on reopen must fail; no implicit replacement.
    func key(version: Int, create: Bool) throws -> SymmetricKey
}
public struct KeyStore: StoreKeyProvider {
    public let namespace: String
    public init(namespace: String) { self.namespace = namespace }
    public func key(version: Int, create: Bool) throws -> SymmetricKey {
        let context = LAContext(); context.interactionNotAllowed = true
        let query: [String: Any] = [kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: namespace, kSecAttrAccount as String: "v\(version)",
            kSecUseDataProtectionKeychain as String: true,
            kSecUseAuthenticationContext as String: context]
        var read = query; read[kSecReturnData as String] = true
        var result: CFTypeRef?
        let status = SecItemCopyMatching(read as CFDictionary, &result)
        if status == errSecSuccess {
            guard let bytes = result as? Data, bytes.count == 32 else { throw StoreError.keyUnavailable }
            return SymmetricKey(data: bytes)
        }
        guard status == errSecItemNotFound, create else {
            if status == errSecItemNotFound { throw StoreError.keyUnavailable }
            throw StoreError.keychain(status)
        }
        let key = SymmetricKey(size: .bits256)
        var insertion = query
        insertion[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        insertion[kSecValueData as String] = key.withUnsafeBytes { Data($0) }
        let added = SecItemAdd(insertion as CFDictionary, nil)
        // Concurrent initialization uses the winning key; never return a loser.
        if added == errSecDuplicateItem { return try self.key(version: version, create: false) }
        guard added == errSecSuccess else { throw StoreError.keychain(added) }
        return key
    }
}
