import Foundation
import CMemoed

public enum MemoedNativeError: Error { case abi(UInt32) }
public enum MemoedNative {
    public static func process(_ input: Data) throws -> Data {
        try input.withUnsafeBytes { source in
            let bytes = source.bindMemory(to: UInt8.self)
            return try response { output, capacity in
                memoed_process_v1(bytes.baseAddress, bytes.count, output, capacity)
            }
        }
    }

    public static func processOriginal(_ input: Data, _ original: Data) throws -> Data {
        try input.withUnsafeBytes { source in
            try original.withUnsafeBytes { raw in
                let bytes = source.bindMemory(to: UInt8.self), original = raw.bindMemory(to: UInt8.self)
                return try response { output, capacity in
                    memoed_process_original_v1(bytes.baseAddress, bytes.count, original.baseAddress, original.count, output, capacity)
                }
            }
        }
    }

    private static func response(_ invoke: (UnsafeMutablePointer<UInt8>?, Int) -> memoed_result_v1) throws -> Data {
        let size = invoke(nil, 0)
        guard size.status == 3, size.len > 0, size.len <= Int(MEMOED_MAX_OUTPUT_BYTES) else {
            throw MemoedNativeError.abi(size.status)
        }
        var output = Data(count: size.len)
        let written = output.withUnsafeMutableBytes { destination in
            invoke(destination.bindMemory(to: UInt8.self).baseAddress, destination.count)
        }
        guard written.status == 0, written.len <= output.count else { throw MemoedNativeError.abi(written.status) }
        return output.prefix(written.len)
    }
}
