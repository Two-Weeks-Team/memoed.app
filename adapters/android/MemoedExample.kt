package example.memoed
// Framework-independent Kotlin call; load the packaged JNI library on an Android host.
fun checkMemoed(requestJson: String): String =
    MemoedCore.process(requestJson.toByteArray(Charsets.UTF_8)).toString(Charsets.UTF_8)
