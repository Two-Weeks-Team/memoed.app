import Foundation
import CMemoed

enum MemoedTransportError: Error { case status(UInt32) }
/// Host owns both arrays; no Rust allocation/free or retained pointer crosses the ABI.
func memoedProcess(_ input: Data) throws -> Data {
    try input.withUnsafeBytes { source in
        let bytes = source.bindMemory(to: UInt8.self)
        let size = memoed_process_v1(bytes.baseAddress, bytes.count, nil, 0)
        guard size.status == 3, size.len <= Int(MEMOED_MAX_OUTPUT_BYTES) else {
            throw MemoedTransportError.status(size.status)
        }
        var output = Data(count: size.len)
        let written = output.withUnsafeMutableBytes { destination in
            memoed_process_v1(bytes.baseAddress, bytes.count,
                destination.bindMemory(to: UInt8.self).baseAddress, destination.count)
        }
        guard written.status == 0 else { throw MemoedTransportError.status(written.status) }
        return output.prefix(written.len)
    }
}
// Command-line example. The same function can be linked into iOS/macOS application targets.
let input = CommandLine.arguments.count > 1
    ? try Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[1]))
    : Data(#"{"schemaVersion":1,"operation":"check_answer","records":[],"claim":{"placeId":"gangmun","visited":false,"sources":[]}}"#.utf8)
FileHandle.standardOutput.write(try memoedProcess(input))
