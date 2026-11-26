"""Writes tests/vectors/ios-question-vector.json from the iOS client's own Swift code.

    python3 tests/vectors/generate-ios-vector.py <ios-host checkout>

It copies, unchanged, the client's WireJSON, IOSRegistration, signers and
IOSAuthorityClient (apps/ios/Memoed/IOSCloudQuestions.swift up to the question run
host), IOSEnrollment.Config and IOSEnrollment.register (IOSCloudHost.swift) and
IOSQuestionRun.deviceReceipt with its receipt constants, compiles them with
ios-vector-main.swift for macOS (CryptoKit software P-256 key, the simulator
signer), and runs the client's enrollment, two proven commands and a signed
receipt against a recording stand-in for the HTTP boundary. Only the Firebase
import and the actor wrapper around deviceReceipt are not the client's text.
Synthetic identifiers and a per-run software key only.
"""
import hashlib
import json
import re
import subprocess
import sys
import tempfile
from pathlib import Path

root = Path(sys.argv[1]).resolve()
questions_file = root / 'apps/ios/Memoed/IOSCloudQuestions.swift'
host_file = root / 'apps/ios/Memoed/IOSCloudHost.swift'
here = Path(__file__).resolve().parent
questions = questions_file.read_text(encoding='utf-8')
host = host_file.read_text(encoding='utf-8')


def between(text, start, end, include_end=True):
    begin = text.index(start)
    stop = text.index(end, begin)
    return text[begin:stop + (len(end) if include_end else 0)]


# 1. Everything before the question run host, without the Firebase module import.
transport = questions[:questions.index('// MARK: - Question run host')]
if 'import MemoedFirebase\n' not in transport:
    sys.exit('IOSCloudQuestions.swift layout changed: MemoedFirebase import not found')
transport = transport.replace('import MemoedFirebase\n', '')
# 2. IOSEnrollment.Config and IOSEnrollment.register.
config = between(host, '    struct Config: Decodable {', '\n    }\n')
register = between(host, '    /// Challenge, proof of possession and registration', '\n        return registration\n    }\n')
# 3. The receipt constants and IOSQuestionRun.deviceReceipt.
constants = between(questions, '    static let receiptVersion =', '"outcome", "observedAtMs"]\n')
receipt = between(questions, '    /// base64url JSON of the 12 receipt fields', '\n        return WireJSON.base64url(try WireJSON.encode(receipt))\n    }\n')

monotonic = between(questions, "enum IOSMonotonic {", "\n}")

extracted = f"""{transport}
{monotonic}
enum IOSEnrollment {{
{config}
{register}}}

/// Holds the properties IOSQuestionRun.deviceReceipt reads (the actor itself needs Core).
final class ReceiptHost: @unchecked Sendable {{
    struct Question {{ let runID: String; let scopeDigest: String; let inputSHA256: String }}
{constants}
    let registration: IOSRegistration
    let client: IOSAuthorityClient
    let question: Question
    let clock: @Sendable () -> Int64
    init(registration: IOSRegistration, client: IOSAuthorityClient, question: Question, clock: @escaping @Sendable () -> Int64) {{
        self.registration = registration
        self.client = client
        self.question = question
        self.clock = clock
    }}

{receipt}}}
"""

def commit_of(path):
    try:
        head = subprocess.run(['git', '-C', str(root), 'rev-parse', 'HEAD'], capture_output=True, text=True, check=True).stdout.strip()
        dirty = subprocess.run(['git', '-C', str(root), 'status', '--porcelain', '--', str(path)], capture_output=True, text=True,
                               check=True).stdout.strip()
        return head, bool(dirty)
    except (OSError, subprocess.CalledProcessError):
        return None, None

with tempfile.TemporaryDirectory() as work:
    work = Path(work)
    (work / 'Client.swift').write_text(extracted, encoding='utf-8')
    (work / 'main.swift').write_text((here / 'ios-vector-main.swift').read_text(encoding='utf-8'), encoding='utf-8')
    binary = work / 'ios-vector'
    subprocess.run(['xcrun', 'swiftc', '-swift-version', '6', '-O', '-o', str(binary), str(work / 'Client.swift'),
                    str(work / 'main.swift')], check=True)
    output = subprocess.run([str(binary)], capture_output=True, text=True, check=True).stdout

vector = json.loads(output)
head, dirty = commit_of(questions_file)
vector['client'] = {
    'files': {
        'apps/ios/Memoed/IOSCloudQuestions.swift': hashlib.sha256(questions.encode()).hexdigest(),
        'apps/ios/Memoed/IOSCloudHost.swift': hashlib.sha256(host.encode()).hexdigest(),
    },
    'commit': head, 'uncommittedChanges': dirty,
    'compiled': ['WireJSON', 'IOSRegistration', 'SoftwareSigner', 'IOSAuthorityClient', 'IOSEnrollment.register',
                 'IOSQuestionRun.deviceReceipt', 'IOSCaptureInput.manifest', 'IOSCaptureInput.claim'],
}
target = here / 'ios-question-vector.json'
target.write_text(json.dumps(vector, indent=2, ensure_ascii=False) + '\n', encoding='utf-8')
print(json.dumps({'written': str(target), 'proofs': len(vector['proofs'])}))
