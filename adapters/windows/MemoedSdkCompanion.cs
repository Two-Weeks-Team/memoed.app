using System.Diagnostics;
using System.Text;
using System.Text.Json.Nodes;

/// Explicit SDK-only transport. Rust and MemoedRuntime retain all workflow policy.
/// The caller owns credential retrieval and supplies initialization only in RAM.
public sealed class MemoedSdkCompanion : IAsyncDisposable
{
    private const int MaximumFrameBytes = 4 * 1024 * 1024;
    private readonly TextReader input;
    private readonly TextWriter output;
    private readonly Process? child;
    private readonly SemaphoreSlim serial = new(1,1), writes = new(1,1);
    private readonly CancellationTokenSource lifetime = new();
    private readonly char[] buffer = new char[4096];
    private int position, available;
    private bool faulted, disposed;
    private Task? stderr;
    private MemoedSdkCompanion(TextReader input, TextWriter output, Process? child=null)
    { this.input=input;this.output=output;this.child=child; }
    public int? OwnedProcessId => child?.Id;

    /// Attach to a caller-owned stream or broker. No process/credential copying.
    public static async Task<MemoedSdkCompanion> ConnectAsync(TextReader input, TextWriter output, CancellationToken cancellation=default)
    {
        var port=new MemoedSdkCompanion(input,output);
        try { await port.HandshakeAsync(cancellation);return port; }
        catch { await port.DisposeAsync();throw; }
    }
    /// Start one owned child. Executable/entry paths are public; config is stdin.
    public static async Task<MemoedSdkCompanion> StartAsync(string nodeExecutable, string entryPath, JsonObject initialization, CancellationToken cancellation=default)
    {
        var info=new ProcessStartInfo(nodeExecutable) { UseShellExecute=false,RedirectStandardInput=true,RedirectStandardOutput=true,RedirectStandardError=true,CreateNoWindow=true,
            StandardInputEncoding=new UTF8Encoding(false,true),StandardOutputEncoding=new UTF8Encoding(false,true),StandardErrorEncoding=new UTF8Encoding(false,true) };
        info.ArgumentList.Add(Path.GetFullPath(entryPath));
        var process=new Process { StartInfo=info };
        if(!process.Start())throw new InvalidOperationException("SDK_COMPANION_START_FAILED");
        var port=new MemoedSdkCompanion(process.StandardOutput,process.StandardInput,process);
        // Discard child diagnostics; SDK errors may contain input or credentials.
        port.stderr=DrainAsync(process.StandardError);
        try { await port.WriteFrameAsync(initialization,cancellation);await port.HandshakeAsync(cancellation);return port; }
        catch { await port.DisposeAsync();throw; }
    }
    private static async Task DrainAsync(TextReader reader)
    {
        var discarded=new char[4096];try { while(await reader.ReadAsync(discarded)>0) { } } catch { }
    }
    private async Task HandshakeAsync(CancellationToken cancellation)
    {
        var frame=await ReadFrameAsync(cancellation).WaitAsync(TimeSpan.FromSeconds(5),cancellation);
        if(frame.Count!=6||frame["type"]?.GetValue<string>()!="ready"||frame["protocol"]?.GetValue<string>()!="memoed-sdk-stdio@1"
           ||frame["surface"]?.GetValue<string>()!="firebase_web"||frame["sdkVersion"]?.GetValue<string>()!="13.3.0"
           ||frame["localApi"]?.GetValue<bool>()!=false||frame["transportId"]?.GetValue<string>()!="node-sdk-stdio-v1")
            throw new InvalidOperationException("SDK_COMPANION_HANDSHAKE_REJECTED");
    }
    public async Task<string> ExecuteAsync(string effect, CancellationToken cancellation=default)
    {
        ObjectDisposedException.ThrowIf(disposed,this);
        var value=JsonNode.Parse(effect) as JsonObject ?? throw new InvalidOperationException();
        var id=value["id"]?.GetValue<string>() ?? throw new InvalidOperationException();
        string Undispatched(string error="deadline"){bool measuring=value["kind"]?.GetValue<string>()=="measure_input";
            var result=new JsonObject { ["type"]=measuring?"input_measurement_failed":"sdk_failed",["effectId"]=id,["error"]=error };
            if(!measuring)result["noDispatchVerified"]=true;return result.ToJsonString();}
        bool acquired=false,dispatchStarted=false;
        try {
            await serial.WaitAsync(cancellation);acquired=true;
            // The earlier dispatched request stays uncertain. This new effect
            // cannot reach a faulted stream, so it consumes no SDK attempt.
            if(faulted)return Undispatched("network");
            using var linked=CancellationTokenSource.CreateLinkedTokenSource(cancellation,lifetime.Token);
            // Cancellation before dispatch cannot send an execute frame.
            linked.Token.ThrowIfCancellationRequested();
            dispatchStarted=true; // A partial write is not proof of no dispatch.
            await WriteFrameAsync(new JsonObject { ["type"]="execute",["effect"]=value },linked.Token);
            var reading=ReadFrameAsync(CancellationToken.None);
            var cancelled=new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            using var registration=linked.Token.Register(()=>cancelled.TrySetResult());
            if(await Task.WhenAny(reading,cancelled.Task)==cancelled.Task) {
                await WriteFrameAsync(new JsonObject { ["type"]="cancel",["effectId"]=id },CancellationToken.None);
                await reading.WaitAsync(TimeSpan.FromSeconds(5));
            }
            var frame=await reading;
            if(frame.Count!=2||frame["type"]?.GetValue<string>()!="outcome"||frame["event"] is not JsonObject result
               ||result["effectId"]?.GetValue<string>()!=id)throw new InvalidOperationException();
            return result.ToJsonString();
        }
        catch(OperationCanceledException) when(!dispatchStarted) { return Undispatched(); }
        catch(OperationCanceledException) { faulted=true;throw; }
        catch { faulted=true;throw new InvalidOperationException("SDK_COMPANION_TRANSPORT_FAILED"); }
        finally { if(acquired)serial.Release(); }
    }
    private async Task WriteFrameAsync(JsonObject frame, CancellationToken cancellation)
    {
        var line=frame.ToJsonString();if(Encoding.UTF8.GetByteCount(line)>MaximumFrameBytes)throw new InvalidOperationException("SDK_COMPANION_FRAME_TOO_LARGE");
        await writes.WaitAsync(cancellation);
        try { await output.WriteLineAsync(line.AsMemory(),cancellation);await output.FlushAsync(cancellation); }
        finally { writes.Release(); }
    }
    private async Task<JsonObject> ReadFrameAsync(CancellationToken cancellation)
    {
        var line=new StringBuilder();
        for(;;) {
            if(position==available) {available=await input.ReadAsync(buffer.AsMemory(),cancellation);position=0;if(available==0)throw new EndOfStreamException("SDK_COMPANION_CLOSED");}
            var c=buffer[position++];
            if(c=='\n')break;
            if(line.Length>=MaximumFrameBytes)throw new InvalidOperationException("SDK_COMPANION_FRAME_TOO_LARGE");
            line.Append(c);
        }
        var text=line.ToString();if(Encoding.UTF8.GetByteCount(text)>MaximumFrameBytes)throw new InvalidOperationException("SDK_COMPANION_FRAME_TOO_LARGE");
        return JsonNode.Parse(text) as JsonObject ?? throw new InvalidOperationException("SDK_COMPANION_INVALID_FRAME");
    }
    public async ValueTask DisposeAsync()
    {
        if(disposed)return;disposed=true;lifetime.Cancel();
        if(child!=null) {
            child.StandardInput.Close();
            try { await child.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(5)); }
            catch(TimeoutException) { if(!child.HasExited)child.Kill(entireProcessTree:true);await child.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(5)); }
            if(stderr!=null)await stderr.WaitAsync(TimeSpan.FromSeconds(5));
            child.Dispose();
        }
        lifetime.Dispose();
    }
}
