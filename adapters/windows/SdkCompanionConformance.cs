using System.Text.Json.Nodes;

internal static class SdkCompanionConformance
{
    private static JsonObject Effect(string id, bool hold=false) => new() {
        ["id"]=id,["kind"]="invoke_sdk",["inputVerified"]=true,["inputRef"]=hold?"held-request":"synthetic-request",
        ["request"]=new JsonObject { ["surface"]="firebase_web",["sdkVersion"]="13.3.0",["transportId"]="node-sdk-stdio-v1",["mode"]="only_in_cloud",["media"]=null }
    };
    private static async Task BrokeredProofAsync(string root,string fixturePath)
    {
        var request=JsonNode.Parse(await File.ReadAllTextAsync(Path.Combine(Path.GetDirectoryName(fixturePath)!,"runtime-begin.json")))!;
        var now=DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        request["spec"]!["nowMs"]=now;request["spec"]!["deadlineMs"]=now+45000;request["spec"]!["stopAtMs"]=now+90000;request["spec"]!["lease"]!["expiresAtMs"]=now+60000;
        request["configuration"]!["host"]!["platform"]="windows";request["configuration"]!["host"]!["companionApi"]=true;request["configuration"]!["host"]!["secureContext"]=false;
        request["configuration"]!["transportId"]="node-sdk-stdio-v1";
        var path=Path.Combine(Path.GetTempPath(),"memoed-synthetic-companion-"+Guid.NewGuid().ToString("N")+".json");
        await File.WriteAllTextAsync(path,request.ToJsonString());
        using var process=new System.Diagnostics.Process { StartInfo=new System.Diagnostics.ProcessStartInfo(Environment.ProcessPath!) {
            UseShellExecute=false,RedirectStandardInput=true,RedirectStandardOutput=true,RedirectStandardError=true,CreateNoWindow=true,WorkingDirectory=root } };
        process.StartInfo.ArgumentList.Add("--sdk-companion-proof");process.StartInfo.ArgumentList.Add(path);
        try {
            if(!process.Start())throw new Exception("PROOF_CHILD_START_FAILED");
            var stderr=process.StandardError.ReadToEndAsync();
            await process.StandardInput.WriteLineAsync(new JsonObject { ["type"]="ready",["protocol"]="memoed-sdk-stdio@1",["surface"]="firebase_web",["sdkVersion"]="13.3.0",["localApi"]=false,["transportId"]="node-sdk-stdio-v1" }.ToJsonString());await process.StandardInput.FlushAsync();
            int sdkFrames=0;
            for(;;) {
                var line=await process.StandardOutput.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(5))??throw new Exception("PROOF_CHILD_CLOSED");
                var frame=JsonNode.Parse(line)!;
                if(frame["type"]!.GetValue<string>()=="proof_result") {
                    if(frame["result"]!["view"]!["status"]!.GetValue<string>()!="completed"||frame["generations"]!.GetValue<int>()!=2||frame["measurements"]!.GetValue<int>()!=2||sdkFrames!=4)throw new Exception("PROOF_FLOW_FAILED");break;
                }
                if(frame["type"]!.GetValue<string>()!="execute")throw new Exception("PROOF_UNEXPECTED_FRAME");
                sdkFrames++;var e=frame["effect"]!;var r=e["request"]!;var id=e["id"]!.GetValue<string>();var at=DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
                JsonObject result;
                if(e["kind"]!.GetValue<string>()=="measure_input") result=new JsonObject { ["type"]="input_measured",["effectId"]=id,["measurements"]=new JsonArray(new JsonObject {
                    ["method"]="firebase_cloud_count_tokens",["sdkVersion"]="13.3.0",["modelId"]=r["modelProfile"]!["cloudModel"]!.DeepClone(),["modelConfigDigest"]=r["modelProfile"]!["configDigest"]!.DeepClone(),["payloadSha256"]=r["payload"]!["sha256"]!.DeepClone(),["mediaSha256"]=null,["totalTokens"]=1,["startedAtMs"]=at,["finishedAtMs"]=at,["completeEnvelope"]=true,["responseSha256"]=new string('a',64) }) };
                else result=new JsonObject { ["type"]="sdk_completed",["effectId"]=id,["request"]=r.DeepClone(),["provenance"]="in_cloud",["observedLocal"]=0,["observedCloud"]=1,["verifiedUnused"]=0,["finishReason"]="stop",
                    ["output"]=e["task"]!.GetValue<string>()=="plan"?new JsonObject { ["type"]="plan",["steps"]=new JsonArray() }:new JsonObject { ["type"]="explain",["claim"]=new JsonObject { ["placeId"]=null,["visited"]=false,["sources"]=new JsonArray() } },
                    ["observation"]=new JsonObject { ["sdkVersion"]="13.3.0",["modelId"]=r["modelProfile"]!["cloudModel"]!.DeepClone(),["startedAtMs"]=r["dispatchedAtMs"]!.DeepClone(),["finishedAtMs"]=at,["traceId"]="synthetic-sdk",["usage"]=null } };
                await process.StandardInput.WriteLineAsync(new JsonObject { ["type"]="outcome",["event"]=result }.ToJsonString());await process.StandardInput.FlushAsync();
            }
            process.StandardInput.Close();await process.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(5));if(process.ExitCode!=0||await stderr!="")throw new Exception("PROOF_CHILD_FAILED");
        }
        finally { try {if(!process.HasExited){process.Kill(entireProcessTree:true);await process.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(5));}}finally{File.Delete(path);} }
    }
    public static async Task RunAsync(string fixturePath)
    {
        var ready = new JsonObject { ["type"]="ready",["protocol"]="memoed-sdk-stdio@1",["surface"]="firebase_web",["sdkVersion"]="13.3.0",["localApi"]=false,["transportId"]="node-sdk-stdio-v1" };
        using(var input = new StringReader(ready.ToJsonString()+"\n"+new JsonObject { ["type"]="outcome",["event"]=new JsonObject { ["effectId"]="wrong-owned-effect" } }.ToJsonString()+"\n"))
        using(var output = new StringWriter())
        await using(var broken = await MemoedSdkCompanion.ConnectAsync(input, output)) {
            bool failed=false;
            try { await broken.ExecuteAsync(Effect("first-dispatch-is-unknown").ToJsonString()); }
            catch(InvalidOperationException error) when(error.Message=="SDK_COMPANION_TRANSPORT_FAILED") { failed=true; }
            if(!failed)throw new Exception("COMPANION_WRONG_EVENT_ACCEPTED");
            var written=output.ToString();
            var unused=JsonNode.Parse(await broken.ExecuteAsync(Effect("never-dispatched-after-fault").ToJsonString()))!;
            if(unused["type"]!.GetValue<string>()!="sdk_failed"||!unused["noDispatchVerified"]!.GetValue<bool>()||output.ToString()!=written)throw new Exception("COMPANION_FAULTED_CALL_IS_NOT_UNUSED");
            var measurement=Effect("never-measured-after-fault");measurement["kind"]="measure_input";
            var unmeasured=JsonNode.Parse(await broken.ExecuteAsync(measurement.ToJsonString()))!;
            if(unmeasured["type"]!.GetValue<string>()!="input_measurement_failed"||unmeasured.AsObject().ContainsKey("noDispatchVerified")||output.ToString()!=written)throw new Exception("COMPANION_FAULTED_MEASUREMENT_SHAPE");
        }
        var root=Path.GetFullPath(Path.Combine(Path.GetDirectoryName(fixturePath)!,"../.."));
        var entry=Path.Combine(root,"scripts/core/sdk-smoke/companion-fixture.mjs");
        var node=Environment.GetEnvironmentVariable("MEMOED_NODE")??"node";
        int pid;
        await using(var port=await MemoedSdkCompanion.StartAsync(node,entry,new JsonObject { ["type"]="initialize",["syntheticSecret"]="NEVER_ECHO_THIS_INITIALIZATION" })) {
            pid=port.OwnedProcessId!.Value;
            using(var before=new CancellationTokenSource()) {
                before.Cancel();var unused=JsonNode.Parse(await port.ExecuteAsync(Effect("never-dispatched").ToJsonString(),before.Token))!;
                if(unused["type"]!.GetValue<string>()!="sdk_failed"||!unused["noDispatchVerified"]!.GetValue<bool>())throw new Exception("COMPANION_PRE_DISPATCH_CANCEL");
            }
            var result=JsonNode.Parse(await port.ExecuteAsync(Effect("owned-1").ToJsonString(),CancellationToken.None))!;
            if(result["effectId"]!.GetValue<string>()!="owned-1"||result["error"]!.GetValue<string>()!="unsupported")throw new Exception("COMPANION_EXACT_EVENT");
            using var cancelled=new CancellationTokenSource(TimeSpan.FromMilliseconds(100));
            var ended=JsonNode.Parse(await port.ExecuteAsync(Effect("owned-2",true).ToJsonString(),cancelled.Token))!;
            if(ended["error"]!.GetValue<string>()!="deadline"||ended["noDispatchVerified"]!.GetValue<bool>())throw new Exception("COMPANION_CANCEL");
            var following=JsonNode.Parse(await port.ExecuteAsync(Effect("owned-after-cancel").ToJsonString(),CancellationToken.None))!;
            if(following["effectId"]!.GetValue<string>()!="owned-after-cancel")throw new Exception("COMPANION_CANCEL_POISONED_FOLLOWING_CALL");
        }
        try { using var process=System.Diagnostics.Process.GetProcessById(pid);if(!process.HasExited)throw new Exception("COMPANION_CHILD_LEAK"); }
        catch(ArgumentException) { }
        await BrokeredProofAsync(root,fixturePath);
        Console.WriteLine("C# bounded SDK companion: exact handshake/effect/event, responsive cancellation, owned child exit PASS; synthetic SDK, provider calls0");
    }
}
