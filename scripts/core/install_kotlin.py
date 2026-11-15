"""Project-local exact compiler for the Kotlin/JNI consumer; no global installation."""
import hashlib,subprocess,urllib.request
from pathlib import Path
root=Path(__file__).resolve().parents[2]
archive=root/'target/kotlin.zip';archive.parent.mkdir(exist_ok=True)
url='https://github.com/JetBrains/kotlin/releases/download/v2.4.21/kotlin-compiler-2.4.21.zip'
if not archive.exists(): urllib.request.urlretrieve(url,archive)
assert hashlib.sha256(archive.read_bytes()).hexdigest()=='7cc140e76daf416a0424a5557f99afd7ca89ebd463ea1101261e3e01c33e75cd'
subprocess.run(['unzip','-q','-o',str(archive),'-d',str(root/'target/tools')],check=True)
