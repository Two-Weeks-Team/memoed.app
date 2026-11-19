using System.Text;
using System.Text.Json.Nodes;
using Memoed.Store;

internal static partial class ContextStoreChecks
{
    private enum WavCase { Exact, Gap, Partial, ShortClock, Revoke }

    private static JsonObject AudioContent(JsonObject template, JsonObject descriptor, WavCase wavCase)
    {
        var content = template["content"]!.DeepClone().AsObject();
        content["purpose"] = "own_record";
        content["method"] = "asr";
        content["methodVersion"] = "fixture-asr-v1";
        content["body"] = "숙소 주차에 관한 합성 발언";
        content["originalSha256"] = descriptor["sha256"]!.DeepClone();
        var (start, end) = wavCase switch
        {
            WavCase.Gap => (325, 575),
            WavCase.Partial => (76, 325),
            WavCase.ShortClock => (75, 324),
            _ => (75, 325)
        };
        content["anchor"] = new JsonObject { ["kind"] = "audio", ["startMs"] = start, ["endMs"] = end };
        return content;
    }

    private static (string Access, string Card) FindWav(ProtectedStore store, string owner, string id)
    {
        var search = ProtectedStore.Object(store.SearchSources(new JsonObject
        {
            ["ownerId"] = owner, ["query"] = "주차", ["sourceIds"] = new JsonArray(id), ["limit"] = 8, ["includeSamples"] = true
        }.ToJsonString()));
        Check((bool?)search["ok"] == true && (string?)search["result"]?["status"] == "matches", "protected WAV search did not match");
        return (search["originalAccess"]!.ToJsonString(), search["result"]!["cards"]!.AsArray().Single()!.ToJsonString());
    }

    private static JsonNode WavResult((string Response, byte[]? Original) opened)
    {
        var response = ProtectedStore.Object(opened.Response);
        Check((bool?)response["ok"] == true, "WAV open did not return an access state");
        return response["result"]!;
    }

    private static void CheckWavUnavailable((string Response, byte[]? Original) opened, string status)
    {
        var result = WavResult(opened);
        Check((string?)result["status"] == status && result["target"] is null && opened.Original is null, "WAV open expected " + status);
    }

    private static void CheckWavTarget((string Response, byte[]? Original) opened, string clockDomain)
    {
        var result = WavResult(opened);
        var target = result["target"];
        Check((string?)result["status"] == "local" && (string?)target?["kind"] == "context_audio" &&
            (string?)target?["assetId"] == "synthetic-wav" && (string?)target?["clockDomain"] == clockDomain &&
            (int?)target?["startMs"] == 75 && (int?)target?["endMs"] == 325 &&
            opened.Original is { } wav && wav.AsSpan().SequenceEqual(Audio), "exact acquired [75,325) WAV did not open");
    }

    private static async Task<(string Access, string Card)> VerifyWav(ProtectedStore store, JsonObject source, string clockDomain,
        string authority, byte[] manifest, WavCase wavCase)
    {
        var owner = (string)source["ownerId"]!;
        var id = (string)source["id"]!;
        var selection = FindWav(store, owner, id);
        var opened = store.OpenContextWavOriginal(selection.Access, selection.Card);

        if (wavCase is WavCase.Exact or WavCase.Revoke) CheckWavTarget(opened, clockDomain);
        else CheckWavUnavailable(opened, "unverified_anchor");
        Console.WriteLine($"WINDOWS_CONTEXT_WAV case={wavCase} status={WavResult(opened)["status"]} bytes={opened.Original?.Length ?? 0} PASS");
        if (wavCase != WavCase.Exact) return selection;

        var obsolete = ProtectedStore.Object(selection.Access);
        obsolete["generation"] = store.Generation + 1;
        CheckWavUnavailable(store.OpenContextWavOriginal(obsolete.ToJsonString(), selection.Card), "stale");
        obsolete["ownerId"] = "foreign-owner";
        obsolete["generation"] = store.Generation;
        CheckWavUnavailable(store.OpenContextWavOriginal(obsolete.ToJsonString(), selection.Card), "denied");
        await RejectStagedWav(store, source, clockDomain, manifest);

        using var writer = new ProtectedStore(store.Root, owner);
        writer.Recover(authority);
        byte[]? verified = null;
        var raced = store.ResolveContextWavOriginal(selection.Access, selection.Card, MemoedCore.ProcessText, (request, bytes) =>
        {
            string result = MemoedCore.ProcessOriginal(request, bytes);
            if ((string?)ProtectedStore.Object(request)["operation"] == "audio_gate")
            {
                verified = bytes;
                Task.Run(() => MutateSource(writer, ProtectedStore.Object(writer.Source(id)!), "correct_text", clockDomain,
                    "합성 주차 발언을 정정했습니다.")).WaitAsync(TimeSpan.FromSeconds(12)).GetAwaiter().GetResult();
            }
            return result;
        });
        CheckWavUnavailable(raced, "stale");
        Check(verified is not null && verified.All(value => value == 0), "stale WAV was not released after correction");
        var corrected = FindWav(store, owner, id);
        Check((string?)ProtectedStore.Object(corrected.Card)["matchOrigin"] == "user_correction", "search did not use the current correction");
        CheckWavTarget(store.OpenContextWavOriginal(corrected.Access, corrected.Card), clockDomain);
        Console.WriteLine("WINDOWS_CONTEXT_WAV: owner/generation denial, ordinary staging denial, peer correction during sample validation PASS");
        return corrected;
    }

    private static async Task RejectStagedWav(ProtectedStore store, JsonObject template, string clockDomain, byte[] manifest)
    {
        const string id = "ordinary-context-import", handle = "ordinary-import-wav";
        var imported = ProtectedStore.Object(Encoding.UTF8.GetString(manifest));
        imported["contextId"] = id;
        imported["audio"]![0]!["handle"] = handle;
        var raw = Encoding.UTF8.GetBytes(imported.ToJsonString());
        var original = new JsonObject
        {
            ["sha256"] = ProtectedStore.Hash(raw), ["bytes"] = raw.Length, ["availability"] = "local", ["handle"] = id + "-manifest"
        };
        var source = template.DeepClone().AsObject();
        source["id"] = id;
        source["original"] = original;
        source["content"] = AudioContent(template, original, WavCase.Exact);
        store.PutOriginal(id, handle, Audio);
        store.PutOriginal(id, (string)original["handle"]!, raw);
        await MutateSource(store, source, "ingest", clockDomain);
        var selection = FindWav(store, (string)source["ownerId"]!, id);
        Check(store.ContextOriginal(id) is null, "ordinary staging acquired ContextSet provenance");
        CheckWavUnavailable(store.OpenContextWavOriginal(selection.Access, selection.Card), "unverified_anchor");
        await MutateSource(store, ProtectedStore.Object(store.Source(id)!), "delete", clockDomain);
    }
}
