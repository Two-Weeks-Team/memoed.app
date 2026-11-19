package example.memoed;
/** Kotlin and Java call this byte-oriented JNI entry point; no modified-UTF8 conversion. */
public final class MemoedCore {
    static { System.loadLibrary("memoed_jni"); }
    private MemoedCore() {}
    public static native byte[] process(byte[] utf8Json);
    /** Metadata and original bytes have independent limits and are copied as-is. */
    public static native byte[] processOriginal(byte[] utf8Json, byte[] original);
}
