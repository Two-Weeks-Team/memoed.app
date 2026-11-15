import Foundation
import CMemoed

public enum MemoedNativeError: Error { case abi(UInt32) }
public enum MemoedNative {
    public static func process(_ input: Data) throws -> Data {
        try input.withUnsafeBytes { source in
            let bytes = source.bindMemory(to: UInt8.self)
            let size = memoed_process_v1(bytes.baseAddress, bytes.count, nil, 0)
            guard size.status == 3, size.len <= Int(MEMOED_MAX_OUTPUT_BYTES) else {
                throw MemoedNativeError.abi(size.status)
            }
            var output = Data(count: size.len)
            let written = output.withUnsafeMutableBytes { destination in
                memoed_process_v1(bytes.baseAddress, bytes.count,
                    destination.bindMemory(to: UInt8.self).baseAddress, destination.count)
            }
            guard written.status == 0 else { throw MemoedNativeError.abi(written.status) }
            return output.prefix(written.len)
        }
    }
}
