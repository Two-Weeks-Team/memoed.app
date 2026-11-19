using System.Text.Json.Nodes;
using Memoed.Store;

internal static partial class ContextStoreChecks
{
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

    private static JsonObject ScreenContent(JsonObject template, JsonObject descriptor, byte[] frame)
    {
        var content = template["content"]!.DeepClone().AsObject();
        content["purpose"] = "own_record";
        content["method"] = "ocr";
        content["methodVersion"] = "fixture-ocr-v1";
        content["body"] = "합성 화면 영역에 있는 기록";
        content["originalSha256"] = descriptor["sha256"]!.DeepClone();
        content["anchor"] = new JsonObject { ["kind"] = "frame", ["atMs"] = 300, ["frameSha256"] = ProtectedStore.Hash(frame) };
        return content;
    }

    private static void VerifyPng(ProtectedStore store, string owner, string id, string clockDomain, byte[] manifest)
    {
        var search = ProtectedStore.Object(store.SearchSources(new JsonObject
        {
            ["ownerId"] = owner, ["query"] = "화면", ["sourceIds"] = new JsonArray(id), ["limit"] = 8, ["includeSamples"] = true
        }.ToJsonString()));
        var access = search["originalAccess"]!;
        var card = search["result"]!["cards"]!.AsArray().Single()!;
        var coreRequest = new JsonObject
        {
            ["schemaVersion"] = 1, ["operation"] = "source_original_resolve", ["ownerId"] = owner,
            ["expectedGeneration"] = access["generation"]!.DeepClone(), ["currentGeneration"] = store.Generation,
            ["source"] = ProtectedStore.Object(store.Source(id)!), ["card"] = card.DeepClone()
        }.ToJsonString();
        var required = ProtectedStore.Object(MemoedCore.ProcessOriginal(coreRequest, manifest))["result"]!;
        var pending = required["pendingTarget"]!;
        Check((string?)required["status"] == "context_member_required" && (string?)required["handle"] == "protected-synthetic-frame" &&
            (string?)pending["clockDomain"] == clockDomain && (int?)pending["acquiredStartMs"] == 300 &&
            (int?)pending["acquiredEndMs"] == 302 && (int?)pending["selection"]?["x"] == 21 &&
            (int?)pending["selection"]?["width"] == 4, "actual Core did not select the exact acquired PNG and region");
        Check(store.StagedOriginal("protected-synthetic-frame")!.AsSpan().SequenceEqual(ScreenPng), "protected PNG did not survive reopen");
        var opened = store.OpenPhotoOriginal(access.ToJsonString(), card.ToJsonString());
        var result = ProtectedStore.Object(opened.Response)["result"]!;
        Console.WriteLine($"WINDOWS_CONTEXT_PNG: actual search and Core selected [300,302] and 4x3 region after reopen, host status={result["status"]}");
        Check((string?)result["status"] == "local" && result["target"] is not null && opened.Original is not null,
            "WINDOWS_CONTEXT_PNG: selected screen has no Windows open target");
    }
}
