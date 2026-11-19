using System.Security.Cryptography;
using System.Text.Json.Nodes;
using Memoed.Store;

internal static partial class ContextStoreChecks
{
    private enum ScreenCase { Exact, InteriorTime, WrongHash, Truncated, MissingEnd, Oversized, Revoke }

    private static readonly byte[] ScreenPng = Convert.FromBase64String(
        "iVBORw0KGgoAAAANSUhEUgAAAAQAAAADCAYAAAC09K7GAAAAHUlEQVR4nGPkEpH7L88izgDDLBz2nAwcLAiMIQAAbaoDEZjssB8AAAAASUVORK5CYII=");

    private static async Task SelectScreenRegion(MemoedRuntime runtime, Capture capture, string clockDomain)
    {
        capture.Now = 2150;
        await runtime.SendAsync("""{"type":"set_region_mode","enabled":true}""");
        foreach (var (at, action, x, y) in new[] { (2200L, "down", 21, 33), (2250L, "up", 25, 36) })
        {
            capture.Now = at;
            await runtime.SendAsync(new JsonObject
            {
                ["type"] = "input_observed", ["input"] = new JsonObject
                {
                    ["eventId"] = "region-" + action, ["gestureId"] = "synthetic-region", ["action"] = action,
                    ["routing"] = "region_selection", ["targetId"] = "synthetic-window",
                    ["x"] = x, ["y"] = y, ["coordinateSpace"] = "fixture-screen-px",
                    ["timing"] = new JsonObject
                    {
                        ["rawClockDomain"] = clockDomain, ["rawTicks"] = at.ToString(System.Globalization.CultureInfo.InvariantCulture),
                        ["rawUnit"] = "ms", ["mappingId"] = "fixture-screen-map", ["mappedClockDomain"] = clockDomain,
                        ["verified"] = true, ["lowerMs"] = at, ["upperMs"] = at
                    }
                }
            }.ToJsonString());
        }
        capture.Now = 2310;
    }

    private static JsonObject ScreenContent(JsonObject template, JsonObject descriptor, byte[] frame, ScreenCase screenCase)
    {
        var content = template["content"]!.DeepClone().AsObject();
        content["purpose"] = "own_record";
        content["method"] = "ocr";
        content["methodVersion"] = "fixture-ocr-v1";
        content["body"] = "합성 화면 영역에 있는 기록";
        content["originalSha256"] = descriptor["sha256"]!.DeepClone();
        content["anchor"] = new JsonObject
        {
            ["kind"] = "frame", ["atMs"] = screenCase == ScreenCase.InteriorTime ? 301 : 300,
            ["frameSha256"] = screenCase == ScreenCase.WrongHash ? new string('f', 64) : ProtectedStore.Hash(frame)
        };
        return content;
    }

    private static (string Access, string Card) FindPng(ProtectedStore store, string owner, string id)
    {
        var search = ProtectedStore.Object(store.SearchSources(new JsonObject
        {
            ["ownerId"] = owner, ["query"] = "화면", ["sourceIds"] = new JsonArray(id), ["limit"] = 8, ["includeSamples"] = true
        }.ToJsonString()));
        Check((bool?)search["ok"] == true && (string?)search["result"]?["status"] == "matches", "protected PNG search did not match");
        return (search["originalAccess"]!.ToJsonString(), search["result"]!["cards"]!.AsArray().Single()!.ToJsonString());
    }

    private static JsonNode PngResult((string Response, byte[]? Original) opened)
    {
        var response = ProtectedStore.Object(opened.Response);
        Check((bool?)response["ok"] == true, "PNG open did not return an access state");
        return response["result"]!;
    }

    private static void CheckPngUnavailable((string Response, byte[]? Original) opened, string status)
    {
        var result = PngResult(opened);
        Check((string?)result["status"] == status && result["target"] is null && opened.Original is null,
            $"PNG open expected {status}, received {result["status"]} and {opened.Original?.Length ?? 0} bytes");
    }

    private static void CheckPngTarget((string Response, byte[]? Original) opened, string clockDomain)
    {
        var result = PngResult(opened);
        var target = result["target"];
        var selection = target?["selection"];
        var pixels = target?["pixelRange"];
        Check((string?)result["status"] == "local" && (string?)target?["kind"] == "context_screen" &&
            (string?)target?["assetId"] == "synthetic-frame" && (string?)target?["targetId"] == "synthetic-window" &&
            (string?)target?["clockDomain"] == clockDomain && (int?)target?["acquiredStartMs"] == 300 && (int?)target?["acquiredEndMs"] == 302 &&
            (int?)selection?["x"] == 21 && (int?)selection?["y"] == 33 && (int?)selection?["width"] == 4 && (int?)selection?["height"] == 3 &&
            (string?)selection?["coordinateSpace"] == "fixture-screen-px" && (int?)pixels?["x"] == 0 && (int?)pixels?["y"] == 0 &&
            (int?)pixels?["width"] == 4 && (int?)pixels?["height"] == 3 &&
            opened.Original is { } raw && raw.AsSpan().SequenceEqual(ScreenPng), "exact selected screen PNG or reference rectangles did not open");
    }

    private static async Task<(string Access, string Card)> VerifyPng(ProtectedStore store, JsonObject source, string clockDomain,
        string authority, ScreenCase screenCase)
    {
        var owner = (string)source["ownerId"]!;
        var id = (string)source["id"]!;
        var selection = FindPng(store, owner, id);
        var opened = store.OpenContextPngOriginal(selection.Access, selection.Card);
        if (screenCase is ScreenCase.Exact or ScreenCase.Revoke) CheckPngTarget(opened, clockDomain);
        else CheckPngUnavailable(opened, "unverified_anchor");
        Console.WriteLine($"WINDOWS_CONTEXT_PNG case={screenCase} status={PngResult(opened)["status"]} bytes={opened.Original?.Length ?? 0} PASS");
        if (screenCase != ScreenCase.Exact) return selection;

        var raster = WindowsImaging.DecodePng(opened.Original!) ?? throw new InvalidOperationException("WINDOWS_CONTEXT_PNG: native raster missing");
        try
        {
            const string rasterSha256 = "ac68ce46a36710d6051a14f544a96e7a54f26b82568c74d16bc510e504e47f8a";
            Check(raster.Width == 4 && raster.Height == 3 && raster.Pixels.Length == 48 &&
                ProtectedStore.Hash(raster.Pixels) == rasterSha256, "WIC decoded different BGRA pixel channels");
            var codec = Path.Combine(Environment.SystemDirectory, "WindowsCodecs.dll");
            Console.WriteLine($"WINDOWS_CONTEXT_PNG_WIC version={System.Diagnostics.FileVersionInfo.GetVersionInfo(codec).FileVersion} bgraSha256={rasterSha256} PASS");
        }
        finally { CryptographicOperations.ZeroMemory(raster.Pixels); }

        var obsolete = ProtectedStore.Object(selection.Access);
        obsolete["generation"] = store.Generation + 1;
        CheckPngUnavailable(store.OpenContextPngOriginal(obsolete.ToJsonString(), selection.Card), "stale");
        obsolete["ownerId"] = "foreign-owner";
        obsolete["generation"] = store.Generation;
        CheckPngUnavailable(store.OpenContextPngOriginal(obsolete.ToJsonString(), selection.Card), "denied");
        await RejectOrdinaryScreen(store, source, clockDomain);

        using var writer = new ProtectedStore(store.Root, owner);
        writer.Recover(authority);
        byte[]? verified = null;
        var raced = store.ResolveContextPngOriginal(selection.Access, selection.Card, MemoedCore.ProcessText, MemoedCore.ProcessOriginal,
            (raw, target) =>
            {
                var decoded = WindowsImaging.PngTarget(raw, target);
                Check(decoded is not null, "WIC did not decode the race fixture");
                verified = raw;
                Task.Run(() => MutateSource(writer, ProtectedStore.Object(writer.Source(id)!), "correct_text", clockDomain,
                    "합성 화면 내용을 정정했습니다.")).WaitAsync(TimeSpan.FromSeconds(12)).GetAwaiter().GetResult();
                return decoded;
            });
        CheckPngUnavailable(raced, "stale");
        Check(verified is not null && verified.All(value => value == 0), "stale PNG was not released after correction");
        var corrected = FindPng(store, owner, id);
        Check((string?)ProtectedStore.Object(corrected.Card)["matchOrigin"] == "user_correction", "screen search did not use the current correction");
        CheckPngTarget(store.OpenContextPngOriginal(corrected.Access, corrected.Card), clockDomain);
        Console.WriteLine("WINDOWS_CONTEXT_PNG: owner/generation denial, ordinary staging denial, peer correction after WIC before final snapshot PASS");
        return corrected;
    }

    private static async Task RejectOrdinaryScreen(ProtectedStore store, JsonObject template, string clockDomain)
    {
        const string id = "ordinary-screen-import";
        var original = new JsonObject
        {
            ["sha256"] = ProtectedStore.Hash(ScreenPng), ["bytes"] = ScreenPng.Length, ["availability"] = "local", ["handle"] = id
        };
        var source = template.DeepClone().AsObject();
        source["id"] = id;
        source["original"] = original;
        source["content"] = ScreenContent(template, original, ScreenPng, ScreenCase.Exact);
        store.PutOriginal(id, id, ScreenPng);
        await MutateSource(store, source, "ingest", clockDomain);
        var selection = FindPng(store, (string)source["ownerId"]!, id);
        Check(store.ContextOriginal(id) is null, "ordinary staging acquired screen provenance");
        CheckPngUnavailable(store.ResolveContextPngOriginal(selection.Access, selection.Card, MemoedCore.ProcessText,
            (_, _) => throw new InvalidOperationException("ordinary PNG reached original validation")), "unverified_anchor");
        await MutateSource(store, ProtectedStore.Object(store.Source(id)!), "delete", clockDomain);
    }
}
