using System.Security.Cryptography;

namespace Memoed.Store;

internal static class OriginalIntegrity
{
    internal static byte[] Verify(byte[] plaintext, string expectedSha256)
    {
        if (Convert.ToHexStringLower(SHA256.HashData(plaintext)) == expectedSha256) return plaintext;
        CryptographicOperations.ZeroMemory(plaintext);
        throw new InvalidOperationException("ORIGINAL_INTEGRITY_FAILED");
    }
}
