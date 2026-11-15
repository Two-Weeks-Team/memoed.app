package example.memoed;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
public final class Consumer {
    public static void main(String[] args) throws Exception {
        if(args.length==1) {
            System.out.write(MemoedCore.process(Files.readAllBytes(Path.of(args[0]))));return;
        }
        String request="{\"schemaVersion\":1,\"operation\":\"create\",\"original\":{\"id\":\"o1\",\"kind\":\"note\",\"capturedAt\":\"합성시각\"}}";
        String result=new String(MemoedCore.process(request.getBytes(StandardCharsets.UTF_8)),StandardCharsets.UTF_8);
        if(!result.contains("합성시각") || !result.contains("\"ok\":true")) throw new AssertionError(result);
        String bad=new String(MemoedCore.process(new byte[]{(byte)255}),StandardCharsets.UTF_8);
        if(!bad.contains("invalid_utf8")) throw new AssertionError(bad);
        try {MemoedCore.process(null);throw new AssertionError("accepted null");}catch(IllegalArgumentException expected){}
        try {MemoedCore.process(new byte[4*1024*1024+1]);throw new AssertionError("accepted oversize");}catch(IllegalArgumentException expected){}
        System.out.println("JVM JNI Unicode/invalid UTF8/null/oversize PASS");
    }
}
