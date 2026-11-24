using System.Runtime.Versioning;
using System.Text;
using System.Text.Json.Nodes;
using Memoed.Store;

[SupportedOSPlatform("windows")]
internal static class ProjectionSearchChecks
{
    private const string Owner = "owner-synthetic";
    private const string Source = "source-synthetic";
    private const string Authority = """{"schemaVersion":1,"policyVersion":1,"ownerId":"owner-synthetic","confirmed":true,"sequence":0,"tombstones":[]}""";

    private static void Check(bool condition, string message)
    {
        if (!condition) throw new InvalidOperationException(message);
    }

    private static void Reject(string code, Action action)
    {
        try { action(); }
        catch (InvalidOperationException error) when (error.Message == code) { return; }
        throw new InvalidOperationException("Expected " + code);
    }

    private static void Apply(JsonObject fixture, string name, ProtectedStore store, bool skipIndex = false)
    {
        var scenario = fixture["scenarios"]!.AsArray().Single(s => (string?)s!["name"] == name)!;
        var id = (string)scenario["begin"]!["state"]!["source"]!["id"]!;
        var original = Encoding.UTF8.GetBytes((string)fixture["originalText"]!);
        foreach (var step in scenario["steps"]!.AsArray())
        {
            var effect = step!["prepared"]!["effect"]!;
            if (skipIndex && (string?)effect["kind"] == "apply_index") continue;
            store.Execute(effect.ToJsonString(), id, store.Generation, original);
        }
    }

    private static void InStore(Action<ProtectedStore> action)
    {
        var root = Path.Combine(Path.GetTempPath(), "memoed-windows-search-" + Guid.NewGuid());
        try
        {
            using var store = new ProtectedStore(root, Owner);
            action(store);
        }
        finally { if (Directory.Exists(root)) Directory.Delete(root, true); }
    }

    internal static void RecoveryRace(JsonObject fixture)
    {
        InStore(reader =>
        {
            using var rebuilding = new ProtectedStore(reader.Root, Owner);
            reader.Recover(Authority);
            Apply(fixture, "ingest-a", reader);
            using var main = new SQLite(Path.Combine(reader.Root, "main.sqlite"));
            using var cache = new SQLite(Path.Combine(reader.Root, "cache.sqlite"));
            // Model the prior connection publishing the same authority between
            // the new recovery's start and its first cache write.
            main.Exec("""
                CREATE TRIGGER peer_publishes AFTER INSERT ON meta
                WHEN NEW.k='recoveryDigest' AND NEW.v<>'' BEGIN
                    UPDATE meta SET v='1' WHERE k='ready';
                    UPDATE meta SET v='0' WHERE k='recoverySequence';
                    UPDATE meta SET v='' WHERE k IN ('recoveryDigest','recoveryAttempt');
                END
                """);
            cache.Exec("""
                CREATE TRIGGER stop_refill BEFORE INSERT ON records
                WHEN NEW.kind='projection' BEGIN SELECT RAISE(ABORT,'synthetic refill failure'); END
                """);
            var systemDll = Path.Combine(Environment.SystemDirectory, "winsqlite3.dll");
            var fileVersion = System.Diagnostics.FileVersionInfo.GetVersionInfo(systemDll).FileVersion;
            Console.WriteLine($"WINDOWS_SEARCH_ENGINE build={Environment.OSVersion.Version} winsqlite3={SQLite.Version} dll={fileVersion} dotnet={Environment.Version}");
            bool interrupted = false;
            try { rebuilding.Recover(Authority); }
            catch (InvalidOperationException error) when (error.Message is "SQLITE_STEP_19" or "RECOVERY_SUPERSEDED")
            {
                interrupted = true;
            }
            Check(interrupted, "expected interrupted recovery");
            Check(Status(Search(reader, "참고")) == "matches", "peer publication must not expose an empty rebuilt index");
            main.Exec("DROP TRIGGER peer_publishes");
            Reject("SQLITE_STEP_19", () => rebuilding.Recover(Authority));
            Reject("SEARCH_NOT_READY", () => Search(reader, "참고"));
            cache.Exec("DROP TRIGGER stop_refill");
            rebuilding.Recover(Authority);
            Check(Status(Search(reader, "참고")) == "matches", "projection after retry");
        });
    }

    private static JsonObject Plan(string query, string[]? ids = null) => new()
    {
        ["ownerId"] = Owner,
        ["query"] = query,
        ["sourceIds"] = new JsonArray((ids ?? [Source]).Select(id => (JsonNode?)JsonValue.Create(id)).ToArray()),
        ["limit"] = 8,
        ["includeSamples"] = true
    };

    private static JsonObject Result(string response)
    {
        var envelope = ProtectedStore.Object(response);
        Check((bool?)envelope["ok"] == true, "expected Core success in synthetic search");
        return envelope["result"]!.AsObject();
    }

    private static JsonObject Search(ProtectedStore store, string query, params string[] ids) =>
        Result(store.SearchSources(Plan(query, ids.Length == 0 ? null : ids).ToJsonString()));

    private static string? Status(JsonObject result) => (string?)result["status"];

    // Shared synthetic H.264 MP4. Native track ticks are 0, 30030, 60060 at 30000 Hz.
    private static readonly byte[] Video = Convert.FromBase64String("""
        AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAL9bW9vdgAAAGxtdmhkAAAAAAAAAAAAAAAAAAAD6AAAC7sAAQAA
        AQAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA
        AAAAAgAAAkx0cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAABAAAAAAAAC7sAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAA
        AAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAIAAAABAAAAAAAAkZWR0cwAAABxlbHN0AAAAAAAAAAEAAAu7AAAAAAABAAAAAAHE
        bWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAAB1MAABX+pVxAAAAAAALWhkbHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRl
        b0hhbmRsZXIAAAABb21pbmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAA
        AQAAAS9zdGJsAAAAp3N0c2QAAAAAAAAAAQAAAJdhdmMxAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAIAAQABIAAAASAAAAAAA
        AAABDExhdmMgbGlieDI2NAAAAAAAAAAAAAAAAAAAAAAAAAAAGP//AAAALWF2Y0MBQsAK/+EAFWdCwArZAgmhAAADA+kAAAfQ
        DxImSAEABWjLg8sgAAAAFGJ0cnQAAAAAAAAIGwAAAAAAAAAYc3R0cwAAAAAAAAABAAAAAwAAdU4AAAAYc3RzcwAAAAAAAAAC
        AAAAAQAAAAMAAAAcc3RzYwAAAAAAAAABAAAAAQAAAAMAAAABAAAAIHN0c3oAAAAAAAAAAAAAAAMAAAKlAAAANQAAADEAAAAU
        c3RjbwAAAAAAAAABAAADLQAAAD11ZHRhAAAANW1ldGEAAAAAAAAAIWhkbHIAAAAAAAAAAG1kaXJhcHBsAAAAAAAAAAAAAAAA
        CGlsc3QAAAAIZnJlZQAAAxNtZGF0AAACcAYF//9s3EXpvebZSLeWLNgg2SPu73gyNjQgLSBjb3JlIDE2NSByMzIyMiBiMzU2
        MDVhIC0gSC4yNjQvTVBFRy00IEFWQyBjb2RlYyAtIENvcHlsZWZ0IDIwMDMtMjAyNSAtIGh0dHA6Ly93d3cudmlkZW9sYW4u
        b3JnL3gyNjQuaHRtbCAtIG9wdGlvbnM6IGNhYmFjPTAgcmVmPTMgZGVibG9jaz0xOjA6MCBhbmFseXNlPTB4MToweDExMSBt
        ZT1oZXggc3VibWU9NyBwc3k9MSBwc3lfcmQ9MS4wMDowLjAwIG1peGVkX3JlZj0xIG1lX3JhbmdlPTE2IGNocm9tYV9tZT0x
        IHRyZWxsaXM9MSA4eDhkY3Q9MCBjcW09MCBkZWFkem9uZT0yMSwxMSBmYXN0X3Bza2lwPTEgY2hyb21hX3FwX29mZnNldD0t
        MiB0aHJlYWRzPTIgbG9va2FoZWFkX3RocmVhZHM9MSBzbGljZWRfdGhyZWFkcz0wIG5yPTAgZGVjaW1hdGU9MSBpbnRlcmxh
        Y2VkPTAgYmx1cmF5X2NvbXBhdD0wIGNvbnN0cmFpbmVkX2ludHJhPTAgYmZyYW1lcz0wIHdlaWdodHA9MCBrZXlpbnQ9MjUw
        IGtleWludF9taW49MSBzY2VuZWN1dD00MCBpbnRyYV9yZWZyZXNoPTAgcmNfbG9va2FoZWFkPTQwIHJjPWNyZiBtYnRyZWU9
        MSBjcmY9MjMuMCBxY29tcD0wLjYwIHFwbWluPTAgcXBtYXg9NjkgcXBzdGVwPTQgaXBfcmF0aW89MS40MCBhcT0xOjEuMDAA
        gAAAAC1liIQFvEYoAAw1xwABOhjgADYNJycnJycnJ1111111111111111111111114AAAAAxQZo4Cv+o4AY4AA/c4nxPifE+
        J8T4nz+fz+fz+fz+fz+fz+fz+fz+fz+fz+fz+fz+fwAAAC1liIIBbxGKAAP2McAAbBo4AAjQycnJycnJyddddddddddddddd
        dddddddddeA=
        """);
    private const string VideoHash = "bf86815a536d8e3a29b7ce4db53f71e3f9b6acb578d8c0939338d8205b208a9c";

    private static void VerifyVideoOriginalAccess(JsonObject fixture)
    {
        InStore(store =>
        {
            Check(ProtectedStore.Hash(Video) == VideoHash, "preserved MP4 fixture changed");
            store.Recover(Authority);
            const string id = "video-exact";
            JsonObject At(int atMs) => new() { ["kind"] = "video_presentation", ["atMs"] = atMs };
            IngestVideo(fixture, store, id, Video, At(1001));
            foreach (int at in new[] { 0, 1000, 1002, 2002, 3003, 3004 })
                IngestVideo(fixture, store, $"video-{at}", Video, At(at));
            var compatible = Video.ToArray();
            "iso6"u8.CopyTo(compatible.AsSpan(8, 4));
            "iso6"u8.CopyTo(compatible.AsSpan(16, 4));
            const string compatibleHash = "225ff66d4ad17750c2508ecae54239c7f7c427825079b44834796c16e6a56a93";
            Check(ProtectedStore.Hash(compatible) == compatibleHash, "preserved compatible MP4 fixture changed");
            IngestVideo(fixture, store, "video-compatible", compatible, At(1001));
            IngestVideo(fixture, store, "video-truncated", Video[..40], At(1001));
            var nonLocal = Video.ToArray();
            int dataReference = nonLocal.AsSpan().IndexOf("url "u8);
            Check(dataReference >= 0 && nonLocal[dataReference + 7] == 1, "self-contained MP4 fixture changed");
            nonLocal[dataReference + 7] = 0;
            IngestVideo(fixture, store, "video-nonlocal-data", nonLocal, At(1001));
            IngestVideo(fixture, store, "video-remote", Video, At(1001), "other_device");
            IngestVideo(fixture, store, "video-frame", Video,
                new() { ["kind"] = "frame", ["atMs"] = 1001, ["frameSha256"] = VideoHash });
            store.Dispose();
            using var reopened = new ProtectedStore(store.Root, Owner);
            reopened.Recover(Authority);
            var search = ProtectedStore.Object(reopened.SearchSources(Plan("영상", [id]).ToJsonString()));
            var card = search["result"]!["cards"]!.AsArray().Single()!;
            var access = search["originalAccess"]!;
            Check((string?)card["sourceId"] == id && (string?)card["originalSha256"] == VideoHash &&
                (int?)card["originalAnchor"]?["atMs"] == 1001, "ordinary protected search returns the video presentation anchor");
            Check(ProtectedStore.Hash(reopened.Original(id)) == VideoHash, "DPAPI Store reopens exact H.264 MP4 bytes");
            var preflight = Core("source_original_resolve", new()
            {
                ["ownerId"] = Owner, ["expectedGeneration"] = (long)access["generation"]!,
                ["currentGeneration"] = reopened.Generation, ["source"] = JsonNode.Parse(reopened.Source(id)!),
                ["card"] = card.DeepClone()
            });
            Check(Status(preflight) == "video_original_required" && (int?)preflight["atMs"] == 1001,
                "actual Core requires a verified original video presentation timestamp");
            var systemDll = Path.Combine(Environment.SystemDirectory, "winsqlite3.dll");
            var fileVersion = System.Diagnostics.FileVersionInfo.GetVersionInfo(systemDll).FileVersion;
            Console.WriteLine($"WINDOWS_VIDEO_ORIGINAL build={Environment.OSVersion.Version} winsqlite3={SQLite.Version} dll={fileVersion} dotnet={Environment.Version}");
            JsonNode Pick(string sourceId, string query = "영상") => Search(reopened, query, sourceId)["cards"]!.AsArray().Single()!;
            CheckVideoTarget(OpenVideo(reopened, access, card), 1001, VideoHash);
            CheckVideoTarget(OpenVideo(reopened, access, Pick("video-0")), 0, VideoHash);
            CheckVideoTarget(OpenVideo(reopened, access, Pick("video-2002")), 2002, VideoHash);
            CheckVideoTarget(OpenVideo(reopened, access, Pick("video-compatible")), 1001, compatibleHash);
            foreach (var invalid in new[] { "video-1000", "video-1002", "video-3003", "video-3004", "video-truncated", "video-nonlocal-data", "video-frame" })
                CheckVideoUnavailable(OpenVideo(reopened, access, Pick(invalid)), "unverified_anchor");
            CheckVideoUnavailable(OpenVideo(reopened, access, Pick("video-remote")), "other_device");

            var foreign = access.DeepClone().AsObject();
            foreign["ownerId"] = "owner-foreign";
            CheckVideoUnavailable(OpenVideo(reopened, foreign, card), "denied");
            var mismatched = card.DeepClone().AsObject();
            mismatched["originalAnchor"]!["atMs"] = 2002;
            var wrong = OpenVideo(reopened, access, mismatched);
            Check((string?)ProtectedStore.Object(wrong.Response)["error"]?["code"] == "original_mismatch" && wrong.Original is null,
                "Core rejects a different video anchor even at a real frame");

            JsonNode current;
            using (var writer = new ProtectedStore(reopened.Root, Owner))
            {
                reopened.Recover(Authority);
                var corrected = reopened.ResolveVideoOriginal(access.ToJsonString(), card.ToJsonString(), MemoedCore.ProcessText,
                    (raw, selection) =>
                    {
                        var target = WindowsVideo.Target(raw, selection);
                        ChangeMedia(writer, id, "correct_text", 1794691000310L, "정정한 합성 영상");
                        return target;
                    });
                CheckVideoUnavailable(corrected, "stale");
                current = Pick(id, "정정한");
                CheckVideoTarget(OpenVideo(reopened, access, current), 1001, VideoHash);
                var removed = reopened.ResolveVideoOriginal(access.ToJsonString(), current.ToJsonString(), MemoedCore.ProcessText,
                    (raw, selection) =>
                    {
                        var target = WindowsVideo.Target(raw, selection);
                        ChangeMedia(writer, id, "revoke", 1794691000311L, stopBeforeIndex: true);
                        return target;
                    });
                CheckVideoUnavailable(removed, "denied");
            }
            reopened.Dispose();
            using var afterRemoval = new ProtectedStore(store.Root, Owner);
            afterRemoval.Recover(Authority);
            CheckVideoUnavailable(OpenVideo(afterRemoval, access, current), "denied");
            Check(afterRemoval.StagedOriginal(id + "-original") is null, "recovery purges the removed MP4");
            ScanStore(afterRemoval.Root, "합성 원본 영상", "정정한 합성 영상");
        });
        string SystemVersion(string dll) => System.Diagnostics.FileVersionInfo.GetVersionInfo(Path.Combine(Environment.SystemDirectory, dll)).FileVersion!;
        Console.WriteLine($"WINDOWS_VIDEO_ORIGINAL: MF {SystemVersion("mfreadwrite.dll")} / H264 {SystemVersion("msmpeg2vdec.dll")}, PTS 0/1001/2002ms, duration 3003ms, authority and reopen PASS");
    }

    // Three 29.97 fps, single-track H.264 clips. Lengths are stored before their exact MP4 bytes.
    private static readonly byte[] RoundedVideos = Convert.FromBase64String("""
        H4sIAAAAAAACE+1Yb2gcRRSfy8XaVNsGjNgPIZnY6KfksnuXXNODJRdC21OsLYjFqvSc253Lrdm93exOkrt+MalSIxVsEYLt
        KYjUf22EGBVrpTQB8YtYxA9qsIi2Gq1gg0YwSJPzzd6duU1NbFNrEG/Z2ffezPs7b273x7WtRvzCcZY2VdvQESpDnMLwk15Z
        1M1mESHvoG4YvaCn6b0JBbku7w8Ild+LPIjf85fHrbVQDqMlrzK432IW6QL+YdblxPRe7g3ioqXj/GXc/gJTtkNXVMLr15WF
        dfUICA1U3P+BIzQmFM0qrPSqCi3W3AWyESFJRaNcx/O7ribjwFT16o7T4hTqldxatWLReFGKN/dYGs7xnpM2i2nAA7WVIp1j
        vCGLlMmLCqMI0EhBo+oe0A8GfKJPFPxYU2Mpf7C52GJDNgtPAbQ6PApak/0G3doJdPjtyu39gwjVRtCN96HUoRYPKk9Mrf9o
        dmaGW1WaxDbzGfBRFWMWyznE3xY824zZRZnWQfcu5OZte77Fzlot3w2Yl4v08zYOfQ7W9hZlDfNlR4GuW4ERgLE2P6psJhvz
        OXtPACU9CuPHabdOHerkW3x04LhZxDS14jY0qJrNN7D+dWYYztEgjrHTYuhhvNBDEFfHLQpnr/wZHZRgI5KrbshmHz275cKp
        yYnIu0MNX+CJjReneKNxI5YNi2Ix2IKtgN/vx7FAS1BoIbAQ8YFC0/adW7Y1NuP2XR2gqVAZFjoMM63ROMN+QQg0+gV/C0wm
        GDNDTU19fX0+fvINjSR9htXZxKP4EkzXQMcwmWok7RCWSYzIkojhdMNToTHNkLskMSSEBEySREvbVBJSgZCQEsUA1qmUoCls
        98SA82PTToMRPKOWIok+AYzggXU1RZUo9wg8jVok2UklMYjlhGXoJAqmImYW1TTVBo3WVKsiM5iSu3UQFUqUvUYS3IsNoojj
        xGZR0+5STa6Rc9BtRo143KYM1FnCAgMbktEMo4skQIgW5kRsa6pM5ycEnLScELKqE8bTUJOMWhoBJZiPaT0WSUdlQzcJ9y3D
        DsE7TU2CC1C0CNeJW0Sn3FUfVTsTjKfVRdOwLAWEPBeF94kUwLZMk1TuYVKzgB1zviUWtRNgbMnRP/OVRC5LshXHOvw2Kc8L
        BMkf8Am4m2cjCb4gsCb361CSkoKbgbEZNaVmrJqwydBQ6AHEIt3QP94N573po4NP3JT9eKbm+8HjG6LvPR4+M5be89WZl4eN
        L6cbjp3fcfjXuz6r8ZoHv3tjPBT2TIPFmvYjd9Y9Nvf0yENjOWlrThrPSXHX2n7X2isu6UOXNFksZVYVe8m44mVc8TKueJn9
        LskVL+OKl3HFO+KKd/X1jS1R39gS9Y0vs77xy+prooP7vKcnLq0fON+3+445+fmnRsXwb+bJF0c7Dk+eHmoUHpyN/PTqukfw
        jwcG3vzayz+0FbzQ6Fxr+8acsLWubfbnsgPylUGI4RWAEJ9ffwiB6qnifOuqae41nrfI+/WUYEYJZvyTMONsCWaUYEYJZpRg
        xv8NZlRfGczoXxxm8E9tetN1gBnH/x5mQNxr+6di29IQIr1pORDil2uEEKP/VQhxe2ARCFG7DAhRm6cHF0CI2hWCEGvzEGIh
        dBj5N6EDK0GHEnQoQYcSdLgK6FDB6yt8+R3k0PZpqmbq6HSdevHc0AOHwreduOW1QOWz1Z80bLZn7n7nyX2X9rz/wqmd50bQ
        S/1/ACUS7AHKGAAA
        """);

    private static void VerifyVideoDurationQuantization(JsonObject fixture)
    {
        using var stream = new System.IO.Compression.GZipStream(new MemoryStream(RoundedVideos), System.IO.Compression.CompressionMode.Decompress);
        using var media = new BinaryReader(stream);
        InStore(store =>
        {
            store.Recover(Authority);
            var failures = new List<string>();
            foreach (var (id, hash, expectedDurationMs, afterEnd) in new (string, string, double, int)[]
            {
                ("rounded-no-edit", "5f74f1f47856b5261563b254c982c33caccaf799772946a58d365a2a29f4dba7", 1101.1, 1102),
                ("rounded-identity-edit", "ec286ac01ddc9e4a29a8418966def91507b422d76e02f0b4a662ae0ff318b779", 1101.1, 1102),
                ("fractional-100ns", "16024116b01b9ad712b07c71f4d9dc920c992a319018914282af21af8e765a4a", 31031.0 / 30, 1035),
            })
            {
                int length = media.ReadInt32();
                byte[] original = media.ReadBytes(length);
                Check(original.Length == length && ProtectedStore.Hash(original) == hash, "quantization MP4 fixture identity");
                IngestVideo(fixture, store, id, original, new() { ["kind"] = "video_presentation", ["atMs"] = 1001 });
                IngestVideo(fixture, store, id + "-after-end", original, new() { ["kind"] = "video_presentation", ["atMs"] = afterEnd });
                (string Response, byte[]? Original) Open(string sourceId)
                {
                    var selected = ProtectedStore.Object(store.SearchSources(Plan("영상", [sourceId]).ToJsonString()));
                    return OpenVideo(store, selected["originalAccess"]!, selected["result"]!["cards"]!.AsArray().Single()!);
                }
                var opened = Open(id);
                var status = Status(Result(opened.Response));
                Console.WriteLine($"WINDOWS_VIDEO_DURATION fixture={id} expected_pts_ms=1001 status={status}");
                if (status != "local")
                {
                    failures.Add(id + "=" + status);
                    continue;
                }
                CheckVideoTarget(opened, 1001, hash, expectedDurationMs);
                CheckVideoUnavailable(Open(id + "-after-end"), "unverified_anchor");
            }
            Check(failures.Count == 0, "WINDOWS_VIDEO_DURATION: expected exact video sample through legal duration quantization: " + string.Join(", ", failures));
        });
        Console.WriteLine("WINDOWS_VIDEO_DURATION: all three quantized 29.97 fps clips return exact PTS and reject the end boundary PASS");
    }

    private static void IngestVideo(JsonObject fixture, ProtectedStore store, string id, byte[] raw, JsonObject anchor,
        string availability = "local")
    {
        var source = SyntheticSource(fixture, id, "합성 원본 영상", "video", raw, availability, anchor);
        if (availability == "local") source["original"]!["handle"] = id + "-original";
        source["content"]!["method"] = "ocr";
        IngestSynthetic(store, source, availability == "local" ? raw : null);
    }

    private static (string Response, byte[]? Original) OpenVideo(ProtectedStore store, JsonNode access, JsonNode card) =>
        store.OpenVideoOriginal(access.ToJsonString(), card.ToJsonString());

    private static void CheckVideoTarget((string Response, byte[]? Original) opened, int atMs, string hash, double durationMs = 3003.0)
    {
        var result = Result(opened.Response);
        var target = result["target"];
        Check(Status(result) == "local" && opened.Original is { } raw && ProtectedStore.Hash(raw) == hash &&
            (string?)target?["kind"] == "video" && (string?)target?["mimeType"] == "video/mp4" &&
            (int?)target?["atMs"] == atMs && (double?)target?["durationMs"] is { } actualDuration && Math.Abs(actualDuration - durationMs) < 1e-9,
            $"opens exact authenticated PTS {atMs} within duration {durationMs}ms (status={Status(result)})");
    }

    private static void CheckVideoUnavailable((string Response, byte[]? Original) opened, string expected)
    {
        var result = Result(opened.Response);
        Check(Status(result) == expected && result["target"] is null && opened.Original is null,
            $"video access status {expected} (got {Status(result)})");
    }

    // Shared synthetic 16×8 JPEG with EXIF orientation 6 from the Apple and Web probes.
    private static readonly byte[] Portrait = Convert.FromBase64String("""
        /9j/4AAQSkZJRgABAQAAAQABAAD/4QAiRXhpZgAATU0AKgAAAAgAAQESAAMAAAABAAYAAAAAAAD/2wBDAAIBAQEBAQIBAQEC
        AgICAgQDAgICAgUEBAMEBgUGBgYFBgYGBwkIBgcJBwYGCAsICQoKCgoKBggLDAsKDAkKCgr/2wBDAQICAgICAgUDAwUKBwYH
        CgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgr/wAARCAAIABADASIAAhEBAxEB/8QA
        HwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKB
        kaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWG
        h4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QA
        HwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEI
        FEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOE
        hYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oA
        DAMBAAIRAxEAPwD80f8Ahqr/AKkP/wAqn/2qj/hqr/qQ/wDyqf8A2qiiv9Uv+JJfoxf9CD/y6xv/AM0n6B/xN99In/od/wDl
        thP/AJnP/9k=
        """);
    private const string PortraitHash = "6030dcf7568e309bd925cfd3033c311c444182b549c32e4c69a1678f99d6bec9";

    // Synthetic 8,193×1 grayscale JPEG from Pillow 12.1.1.
    private static readonly byte[] WidePhoto = Convert.FromBase64String("""
        /9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcp
        LDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABIAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAAAP/EABQQAQAAAAAAAAAAAAAAAAAA
        AAD/2gAIAQEAAD8AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA
        AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA
        AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA
        AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD//2Q==
        """);

    // Normal 8,064×6,048 JPEG, EXIF 6, generated from two bands of synthetic color with Pillow 12.1.1.
    private static readonly byte[] LargePhotoCompressed = Convert.FromBase64String("""
        H4sIAAAAAAACE+3QMU7cQBQG4Dex19gRILwyu0sEWrHxKkByBwrESiBxDSRukC4chZIyfRokUM4QSBNO4njpgIoWfd907/0z
        b2a6P92/2DhdnCwipYjUr+geY3b8/eI84uwsDiKi7HvDyGLZL+JJ9zeOosjzQZ4Xg8GgKIqVar2qyrIarq19XN8cjkabw6YZ
        f9rdHk+mW02z82VnOvs8n89H2/vf9tqvu+28XR6S+q1VWdVVVbeTZtK+WXcTdTm+ml5maRYf6pTVqbuLUX/lFM/kRV9vNl5U
        +6fcxTill/GyWFnG69fxh1jNUj8pq+Mwfsftr+sAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA
        AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA
        AAAAAAAAAAAAAAAAAAAAAAAAAAAAAADgndlLi/anbwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA
        AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA
        AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAHhvfnT3/wGQAZG2kV0EAA==
        """);
    private const string LargePhotoHash = "f6e1acdbb24622a5f623a84867a1abbe202fd9df6722cf050f8cf248641eea36";

    private static void VerifyPhotoOriginalAccess(JsonObject fixture)
    {
        InStore(store =>
        {
            Check(ProtectedStore.Hash(Portrait) == PortraitHash, "preserved JPEG fixture changed");
            store.Recover(Authority);
            const string id = "photo-oriented";
            var rect = new JsonObject { ["x"] = 3, ["y"] = 6, ["width"] = 2, ["height"] = 4 };
            IngestPhoto(fixture, store, id, Portrait, new() { ["kind"] = "photo_region", ["rect"] = rect.DeepClone() });
            var whole = new JsonObject { ["kind"] = "frame", ["atMs"] = 0, ["frameSha256"] = PortraitHash };
            IngestPhoto(fixture, store, "photo-whole", Portrait, whole.DeepClone().AsObject());
            // The shared fixture's APP1 section contains its EXIF orientation.
            var withoutExif = Portrait[..20].Concat(Portrait[56..]).ToArray();
            var withoutExifHash = ProtectedStore.Hash(withoutExif);
            IngestPhoto(fixture, store, "photo-no-exif", withoutExif,
                new() { ["kind"] = "frame", ["atMs"] = 0, ["frameSha256"] = withoutExifHash });
            var outside = rect.DeepClone().AsObject();
            outside["x"] = 7;
            IngestPhoto(fixture, store, "photo-outside", Portrait, new() { ["kind"] = "photo_region", ["rect"] = outside });
            var shortJpeg = Portrait[..^2];
            IngestPhoto(fixture, store, "photo-truncated", shortJpeg,
                new() { ["kind"] = "frame", ["atMs"] = 0, ["frameSha256"] = ProtectedStore.Hash(shortJpeg) });
            IngestPhoto(fixture, store, "photo-remote", Portrait, whole.DeepClone().AsObject(), "other_device");
            IngestPhoto(fixture, store, "photo-too-wide", WidePhoto,
                new() { ["kind"] = "frame", ["atMs"] = 0, ["frameSha256"] = ProtectedStore.Hash(WidePhoto) });
            store.Dispose();
            using var reopened = new ProtectedStore(store.Root, Owner);
            reopened.Recover(Authority);

            var search = ProtectedStore.Object(reopened.SearchSources(Plan("사진", [id]).ToJsonString()));
            var card = search["result"]!["cards"]!.AsArray().Single()!;
            var access = search["originalAccess"]!;
            Check((string?)card["sourceId"] == id && (string?)card["originalSha256"] == PortraitHash &&
                (string?)card["originalAnchor"]?["kind"] == "photo_region", "ordinary protected search returns the current photo anchor");
            Check(ProtectedStore.Hash(reopened.Original(id)) == PortraitHash, "DPAPI Store reopens the exact JPEG");
            var preflight = Core("source_original_resolve", new()
            {
                ["ownerId"] = Owner, ["expectedGeneration"] = (long)access["generation"]!,
                ["currentGeneration"] = reopened.Generation, ["source"] = JsonNode.Parse(reopened.Source(id)!),
                ["card"] = card.DeepClone()
            });
            Check(Status(preflight) == "photo_original_required" && JsonNode.DeepEquals(preflight["pixelRange"], rect),
                "actual Core requires a verified oriented JPEG selection");
            var systemDll = Path.Combine(Environment.SystemDirectory, "winsqlite3.dll");
            var fileVersion = System.Diagnostics.FileVersionInfo.GetVersionInfo(systemDll).FileVersion;
            Console.WriteLine($"WINDOWS_PHOTO_ORIGINAL build={Environment.OSVersion.Version} winsqlite3={SQLite.Version} dll={fileVersion} dotnet={Environment.Version}");
            CheckPhotoTarget(OpenPhoto(reopened, access, card), rect);

            JsonNode Select(string sourceId, string query = "사진") =>
                Search(reopened, query, sourceId)["cards"]!.AsArray().Single()!;
            var wholeRect = new JsonObject { ["x"] = 0, ["y"] = 0, ["width"] = 8, ["height"] = 16 };
            CheckPhotoTarget(OpenPhoto(reopened, access, Select("photo-whole")), wholeRect);
            var landscapeRect = new JsonObject { ["x"] = 0, ["y"] = 0, ["width"] = 16, ["height"] = 8 };
            CheckPhotoTarget(OpenPhoto(reopened, access, Select("photo-no-exif")), landscapeRect, 16, 8, withoutExifHash);
            foreach (var invalid in new[] { "photo-outside", "photo-truncated", "photo-too-wide" })
                CheckPhotoUnavailable(OpenPhoto(reopened, access, Select(invalid)), "unverified_anchor");
            CheckPhotoUnavailable(OpenPhoto(reopened, access, Select("photo-remote")), "other_device");

            var stale = access.DeepClone().AsObject();
            stale["generation"] = reopened.Generation + 1;
            CheckPhotoUnavailable(OpenPhoto(reopened, stale, card), "stale");
            var foreign = access.DeepClone().AsObject();
            foreign["ownerId"] = "owner-foreign";
            CheckPhotoUnavailable(OpenPhoto(reopened, foreign, card), "denied");
            var shifted = card.DeepClone().AsObject();
            shifted["originalAnchor"]!["rect"]!["x"] = 4;
            var wrong = OpenPhoto(reopened, access, shifted);
            Check((string?)ProtectedStore.Object(wrong.Response)["error"]?["code"] == "original_mismatch" && wrong.Original is null,
                "Core rejects card coordinates that differ from the protected source");

            JsonNode current;
            using (var writer = new ProtectedStore(reopened.Root, Owner))
            {
                reopened.Recover(Authority);
                ChangeMedia(writer, id, "correct_text", 1794691000124L, "정정한 합성 사진");
                CheckPhotoUnavailable(OpenPhoto(reopened, access, card), "stale");
                current = Select(id, "정정한");
                CheckPhotoTarget(OpenPhoto(reopened, access, current), rect);

                string? unavailableKey = null;
                try
                {
                    Reject("KEY_MISSING", () => reopened.ResolvePhotoOriginal(access.ToJsonString(), current.ToJsonString(),
                        MemoedCore.ProcessText, (raw, selection) =>
                        {
                            var target = WindowsImaging.JpegTarget(raw, selection);
                            var version = writer.RotateKey();
                            unavailableKey = Directory.GetFiles(Path.Combine(writer.Root, "Keys"), $"v{version}.key",
                                SearchOption.AllDirectories).Single();
                            File.Move(unavailableKey, unavailableKey + ".fixture-hidden");
                            return target;
                        }));
                }
                finally
                {
                    if (unavailableKey is not null && File.Exists(unavailableKey + ".fixture-hidden"))
                        File.Move(unavailableKey + ".fixture-hidden", unavailableKey);
                }

                var removed = reopened.ResolvePhotoOriginal(access.ToJsonString(), current.ToJsonString(), MemoedCore.ProcessText,
                    (raw, selection) =>
                    {
                        var target = WindowsImaging.JpegTarget(raw, selection);
                        ChangeMedia(writer, id, "delete", 1794691000125L, stopBeforeIndex: true);
                        return target;
                    });
                CheckPhotoUnavailable(removed, "denied");
            }
            reopened.Dispose();
            using var afterDelete = new ProtectedStore(store.Root, Owner);
            afterDelete.Recover(Authority);
            CheckPhotoUnavailable(OpenPhoto(afterDelete, access, current), "denied");
            Check(afterDelete.StagedOriginal(id + "-original") is null, "recovery purges the removed JPEG");
            ScanStore(afterDelete.Root, "합성 방향 사진", "정정한 합성 사진");
        });
        var codecDll = Path.Combine(Environment.SystemDirectory, "WindowsCodecs.dll");
        var codecVersion = System.Diagnostics.FileVersionInfo.GetVersionInfo(codecDll).FileVersion;
        Console.WriteLine($"WINDOWS_PHOTO_ORIGINAL: WIC {codecVersion}, exact JPEG, oriented bounds, authority and reopen PASS");
    }

    private static void VerifyPhotoVerificationConcurrency(JsonObject fixture)
    {
        using var input = new System.IO.Compression.GZipStream(new MemoryStream(LargePhotoCompressed), System.IO.Compression.CompressionMode.Decompress);
        using var output = new MemoryStream();
        input.CopyTo(output);
        var original = output.ToArray();
        Check(ProtectedStore.Hash(original) == LargePhotoHash, "high-resolution synthetic JPEG identity");
        InStore(reader =>
        {
            const string id = "photo-large";
            const int displayWidth = 6_048, displayHeight = 8_064;
            var rect = new JsonObject { ["x"] = 3023, ["y"] = 4030, ["width"] = 2, ["height"] = 4 };
            reader.Recover(Authority);
            IngestPhoto(fixture, reader, id, original, new() { ["kind"] = "photo_region", ["rect"] = rect.DeepClone() });
            using var writer = new ProtectedStore(reader.Root, Owner);
            reader.Recover(Authority);
            var search = ProtectedStore.Object(reader.SearchSources(Plan("사진", [id]).ToJsonString()));
            var access = search["originalAccess"]!;
            var card = search["result"]!["cards"]!.AsArray().Single()!;
            using var process = System.Diagnostics.Process.GetCurrentProcess();
            long before = process.PeakWorkingSet64;
            var timer = System.Diagnostics.Stopwatch.StartNew();
            var opened = reader.ResolvePhotoOriginal(access.ToJsonString(), card.ToJsonString(), MemoedCore.ProcessText, (raw, selection) =>
            {
                var start = System.Diagnostics.Stopwatch.StartNew();
                var target = WindowsImaging.JpegTarget(raw, selection);
                Console.WriteLine($"WINDOWS_PHOTO_WIC_SAMPLE elapsed_ms={start.ElapsedMilliseconds} bytes={raw.Length} display={displayWidth}x{displayHeight}");
                return target;
            });
            process.Refresh();
            Console.WriteLine($"WINDOWS_PHOTO_RESOURCE open_ms={timer.ElapsedMilliseconds} whole_process_peak_before={before} whole_process_peak_after={process.PeakWorkingSet64} process_private_after={process.PrivateMemorySize64}");
            CheckPhotoTarget(opened, rect, displayWidth, displayHeight, LargePhotoHash);

            var raced = reader.ResolvePhotoOriginal(access.ToJsonString(), card.ToJsonString(), MemoedCore.ProcessText, (raw, selection) =>
            {
                var overlap = System.Diagnostics.Stopwatch.StartNew();
                var write = Task.Run(() =>
                {
                    ChangeMedia(writer, id, "correct_text", 1794691000210L, "다시 정정한 합성 사진");
                    return overlap.ElapsedMilliseconds;
                });
                var target = WindowsImaging.JpegTarget(raw, selection);
                long wicMs = overlap.ElapsedMilliseconds;
                long peerMs = write.WaitAsync(TimeSpan.FromSeconds(12)).GetAwaiter().GetResult();
                Console.WriteLine($"WINDOWS_PHOTO_WIC_RACE wic_ms={wicMs} peer_commit_ms={peerMs} transaction_during_validation=PASS");
                return target;
            });
            CheckPhotoUnavailable(raced, "stale");
        });
        Console.WriteLine("WINDOWS_PHOTO_WIC_RACE: peer correction during verification invalidates the selected JPEG PASS");
    }

    private static void IngestPhoto(JsonObject fixture, ProtectedStore store, string id, byte[] raw, JsonObject anchor,
        string availability = "local")
    {
        var source = SyntheticSource(fixture, id, "합성 방향 사진", "photo", raw, availability, anchor);
        source["origin"] = "own_capture";
        if (availability == "local") source["original"]!["handle"] = id + "-original";
        source["content"]!["method"] = "ocr";
        IngestSynthetic(store, source, availability == "local" ? raw : null);
    }

    private static void ChangeMedia(ProtectedStore store, string id, string operation, long timestamp,
        string? correction = null, bool stopBeforeIndex = false)
    {
        var source = ProtectedStore.Object(store.Source(id)!);
        var mutation = new JsonObject { ["type"] = operation, ["source"] = source, ["recordedAtMs"] = timestamp };
        if (correction is not null) mutation["body"] = correction;
        MutateSynthetic(store, id, (long)source["sourceEpoch"]!, operation + "-" + id, mutation, stopBeforeIndex: stopBeforeIndex);
    }

    private static (string Response, byte[]? Original) OpenPhoto(ProtectedStore store, JsonNode access, JsonNode card) =>
        store.OpenPhotoOriginal(access.ToJsonString(), card.ToJsonString());

    private static void CheckPhotoTarget((string Response, byte[]? Original) opened, JsonObject rect,
        int width = 8, int height = 16, string hash = PortraitHash)
    {
        var result = Result(opened.Response);
        var target = result["target"];
        Check(Status(result) == "local" && opened.Original is { } original && ProtectedStore.Hash(original) == hash &&
            (string?)target?["kind"] == "photo" && (string?)target?["mimeType"] == "image/jpeg" &&
            (string?)target?["orientation"] == "from-image" && (string?)target?["coordinateSpace"] == "oriented_image_pixels" &&
            (int?)target?["rasterWidth"] == width && (int?)target?["rasterHeight"] == height && JsonNode.DeepEquals(target?["pixelRange"], rect),
            $"opens the authenticated JPEG at the exact oriented pixel range ({Status(result)}, expected {width}×{height})");
    }

    private static void CheckPhotoUnavailable((string Response, byte[]? Original) opened, string expected)
    {
        var result = Result(opened.Response);
        Check(Status(result) == expected && result["target"] is null && opened.Original is null, "photo access status " + expected);
    }

    private static void VerifyTextOriginalAccess(JsonObject fixture)
    {
        InStore(store =>
        {
            store.Recover(Authority);
            Apply(fixture, "ingest-a", store);
            Apply(fixture, "ingest-revoke", store);
            store.Dispose();
            using var reopened = new ProtectedStore(store.Root, Owner);
            reopened.Recover(Authority);
            var response = ProtectedStore.Object(reopened.SearchSources(Plan("참고").ToJsonString()));
            var card = response["result"]!["cards"]!.AsArray().Single()!;
            Check((string?)card["sourceId"] == Source && (string?)card["matchOrigin"] == "original_text",
                "ordinary protected search returns the original text card");
            Check(reopened.Original(Source).SequenceEqual(Encoding.UTF8.GetBytes((string)fixture["originalText"]!)),
                "ordinary protected original read authenticates the fixture bytes");
            var preflight = Result(MemoedCore.ProcessText(new JsonObject
            {
                ["schemaVersion"] = 1, ["operation"] = "source_original_resolve", ["ownerId"] = Owner,
                ["expectedGeneration"] = reopened.Generation, ["currentGeneration"] = reopened.Generation,
                ["source"] = JsonNode.Parse(reopened.Source(Source)!), ["card"] = card.DeepClone()
            }.ToJsonString()));
            Check(Status(preflight) == "verification_required", "actual Core requires authenticated original bytes");
            var systemDll = Path.Combine(Environment.SystemDirectory, "winsqlite3.dll");
            var fileVersion = System.Diagnostics.FileVersionInfo.GetVersionInfo(systemDll).FileVersion;
            Console.WriteLine($"WINDOWS_TEXT_ORIGINAL build={Environment.OSVersion.Version} winsqlite3={SQLite.Version} dll={fileVersion} dotnet={Environment.Version}");
            Check(response["originalAccess"] is JsonObject access && (string?)access["ownerId"] == Owner &&
                (long?)access["generation"] == reopened.Generation,
                "WINDOWS_TEXT_ORIGINAL: protected search did not bind owner and generation for original opening");
            var selection = response["originalAccess"]!.AsObject();
            CheckTextTarget(OpenText(reopened, selection, card), 7, 13, 3, 5, "참고");

            var wrongOwner = selection.DeepClone().AsObject();
            wrongOwner["ownerId"] = "owner-foreign";
            Check(Status(OpenText(reopened, wrongOwner, card)) == "denied", "original ownership fence");
            var wrongHash = card.DeepClone().AsObject();
            wrongHash["originalSha256"] = new string('0', 64);
            var mismatch = ProtectedStore.Object(reopened.OpenTextOriginal(selection.ToJsonString(), wrongHash.ToJsonString()));
            Check((string?)mismatch["error"]?["code"] == "original_mismatch" && mismatch["result"] is null,
                "card digest must match the authenticated source");

            var keyVersion = reopened.RotateKey();
            var key = Directory.GetFiles(Path.Combine(reopened.Root, "Keys"), $"v{keyVersion}.key", SearchOption.AllDirectories).Single();
            var moved = key + ".fixture-hidden";
            File.Move(key, moved);
            try { Reject("KEY_MISSING", () => OpenText(reopened, selection, card)); }
            finally { File.Move(moved, key); }
            CheckTextTarget(OpenText(reopened, selection, card), 7, 13, 3, 5, "참고");

            var revokeCard = Search(reopened, "참고", "source-revoke")["cards"]!.AsArray().Single()!;
            using (var writer = new ProtectedStore(reopened.Root, Owner))
            {
                Reject("SEARCH_NOT_READY", () => OpenText(reopened, selection, card));
                reopened.Recover(Authority);
                Apply(fixture, "correct-a", writer, skipIndex: true);
                Check(Status(OpenText(reopened, selection, card)) == "stale", "original open fences correction before projection rebuild");
                reopened.Recover(Authority);
                var corrected = Search(reopened, "수정된")["cards"]!.AsArray().Single()!;
                CheckTextTarget(OpenText(reopened, selection, corrected), 0, 27, 0, 11, (string)fixture["originalText"]!);
                Apply(fixture, "hide-a", writer);
                Check(Status(OpenText(reopened, selection, corrected)) == "denied", "hidden original access is denied");
                Apply(fixture, "unhide-a", writer);
                var beforeDelete = Search(reopened, "수정된")["cards"]!.AsArray().Single()!;
                Apply(fixture, "revoke-b", writer, skipIndex: true);
                Apply(fixture, "delete-a", writer, skipIndex: true);
                Check(Status(OpenText(reopened, selection, revokeCard)) == "denied" &&
                    Status(OpenText(reopened, selection, beforeDelete)) == "denied", "opening rechecks deletion and revocation before cache purge");
            }

            reopened.Dispose();
            using var afterRemoval = new ProtectedStore(store.Root, Owner);
            afterRemoval.Recover(Authority);
            Check(Status(OpenText(afterRemoval, selection, card)) == "denied" &&
                Status(OpenText(afterRemoval, selection, revokeCard)) == "denied", "removed originals stay denied after reopen");
            Check(!Directory.EnumerateFiles(Path.Combine(afterRemoval.Root, "Media")).Any(), "recovery purges removed originals");

            Check(afterRemoval.DeleteAll() == (long)selection["generation"]! + 1, "erase advances the work generation");
            afterRemoval.Recover(Authority);
            VerifyWebTextOriginal(fixture, afterRemoval, selection);
            ScanStore(afterRemoval.Root, (string)fixture["originalText"]!, "Cafe\u0301 주차");
        });
        Console.WriteLine("WINDOWS_TEXT_ORIGINAL: exact note and 4 MiB Web quote, peer mutations, key, erase and reopen PASS");
    }

    private static JsonObject OpenText(ProtectedStore store, JsonNode access, JsonNode card) =>
        Result(store.OpenTextOriginal(access.ToJsonString(), card.ToJsonString()));

    private static void CheckTextTarget(JsonObject result, int startByte, int endByte, int startUtf16, int endUtf16, string quote)
    {
        var expected = new JsonObject
        {
            ["kind"] = "text", ["startByte"] = startByte, ["endByte"] = endByte,
            ["startUtf16"] = startUtf16, ["endUtf16"] = endUtf16, ["quote"] = quote
        };
        Check(Status(result) == "local" && JsonNode.DeepEquals(result["target"], expected), "exact original UTF-8 and UTF-16 range");
    }

    private static void VerifyWebTextOriginal(JsonObject fixture, ProtectedStore store, JsonNode previousAccess)
    {
        const string prefix = "\uFEFF앞😀 ";
        const string body = "Cafe\u0301 주차";
        var original = new byte[4 * 1024 * 1024];
        original.AsSpan().Fill((byte)'x');
        Encoding.UTF8.GetBytes(prefix + body).CopyTo(original, 0);
        var endByte = Encoding.UTF8.GetByteCount(prefix + body);
        var source = SyntheticSource(fixture, "web-local", body, "web", original, "local",
            new() { ["kind"] = "text", ["startByte"] = 11, ["endByte"] = endByte });
        source["content"]!["method"] = "original_text_excerpt";
        source["original"]!["handle"] = "web-local-original";
        IngestSynthetic(store, source, original);

        var response = ProtectedStore.Object(store.SearchSources(Plan("café", ["web-local"]).ToJsonString()));
        var card = response["result"]!["cards"]!.AsArray().Single()!;
        var access = response["originalAccess"]!;
        Check(Status(OpenText(store, previousAccess, card)) == "stale", "a fresh card cannot use a pre-erase generation");
        CheckTextTarget(OpenText(store, access, card), 11, 17, 5, 10, "Cafe\u0301");
        Reject("INVALID_ORIGINAL_SELECTION", () => store.OpenTextOriginal(new string(' ', 65_537), card.ToJsonString()));
    }

    private static void VerifyCurrentRevision(JsonObject fixture)
    {
        InStore(store =>
        {
            Reject("SEARCH_NOT_READY", () => Search(store, "참고"));
            store.Recover(Authority);
            Apply(fixture, "ingest-a", store);
            Apply(fixture, "ingest-revoke", store);

            var cards = Search(store, "합성 \"참고\"")["cards"]!.AsArray();
            var card = cards.Single()!;
            Check((string?)card["matchOrigin"] == "original_text" &&
                (string?)card["visitStatus"] == "unconfirmed" &&
                (int?)card["originalTextRange"]?["endByte"] == 6, "scope, text anchor and reference status");
            Check(Status(Search(store, "합성 OR")) == "no_matches", "user text never enters MATCH grammar");
            Check(Status(Search(store, "?!")) == "needs_query", "Core no-term status");
            var foreign = Plan("참고");
            foreign["ownerId"] = "owner-foreign";
            Reject("INVALID_SEARCH_SCOPE", () => store.SearchSources(foreign.ToJsonString()));
            var oversizedScope = Enumerable.Range(0, 129).Select(i => $"scope-{i:000}").ToArray();
            Reject("INVALID_SEARCH_SCOPE", () => Search(store, "참고", oversizedScope));
            // 342 characters fit the character bound but require 1026 UTF-8 bytes.
            Reject("INVALID_SEARCH_QUERY", () => Search(store, new string('한', 342)));

            using (var cache = new SQLite(Path.Combine(store.Root, "cache.sqlite")))
            {
                var row = cache.Rows("SELECT * FROM records WHERE kind='projection' AND id=?", Source).Single();
                Apply(fixture, "correct-a", store, skipIndex: true);
                cache.Exec("INSERT INTO records VALUES(?,?,?,?,?,?,?)", row.Select(value => value!).ToArray());
            }
            Check(Status(Search(store, "참고")) == "no_matches" &&
                Status(Search(store, "수정된")) == "no_matches", "stale projection after canonical commit");

            // Use another leased connection after closing the old reader.
            store.Dispose();
            using var reopened = new ProtectedStore(store.Root, Owner);
            Reject("SEARCH_NOT_READY", () => Search(reopened, "수정된"));
            reopened.Recover(Authority);
            var corrected = Search(reopened, "수정된 계획")["cards"]!.AsArray().Single()!;
            Check((string?)corrected["matchOrigin"] == "user_correction" &&
                (long?)corrected["version"]?["rowRevision"] == 2 &&
                (long?)corrected["version"]?["contentRevision"] == 1 &&
                (long?)corrected["correctionRevision"] == 1 && corrected["originalTextRange"] is null,
                "replayed correction and current revisions");
            Check(reopened.Original(Source).SequenceEqual(Encoding.UTF8.GetBytes((string)fixture["originalText"]!)),
                "correction preserves original bytes");
            Apply(fixture, "hide-a", reopened);
            Check(Status(Search(reopened, "수정된")) == "no_matches", "hidden projection excluded");
            Apply(fixture, "unhide-a", reopened);
            Check(Status(Search(reopened, "수정된")) == "matches", "unhidden current projection");
            VerifyPeerRevoke(fixture, reopened);
            ScanStore(reopened.Root, (string)fixture["originalText"]!);
            Apply(fixture, "delete-a", reopened);
            reopened.Recover(Authority);
            Check(Status(Search(reopened, "수정된")) == "no_matches", "deletion survives recovery");
            Reject("ORIGINAL_UNAVAILABLE", () => reopened.Original(Source));
        });
    }

    private static void VerifyPeerRevoke(JsonObject fixture, ProtectedStore reader)
    {
        using var writer = new ProtectedStore(reader.Root, Owner);
        reader.Recover(Authority);
        var spec = Plan("참고", ["source-revoke"]).ToJsonString();
        var before = Result(reader.ProjectionIndex().Search(spec, request =>
        {
            if ((string?)ProtectedStore.Object(request)["operation"] == "source_search")
                Reject("SQLITE_STEP_5", () => Apply(fixture, "revoke-b", writer));
            return MemoedCore.ProcessText(request);
        }));
        Check(Status(before) == "matches", "peer writes wait for final Core validation");
        Apply(fixture, "revoke-b", writer);
        Check(Status(Search(reader, "참고", "source-revoke")) == "no_matches", "revocation excludes result");
        Reject("ORIGINAL_UNAVAILABLE", () => reader.Original("source-revoke"));
    }

    private static void ScanStore(string root, string original, params string[] additionalCanaries)
    {
        foreach (var file in Directory.EnumerateFiles(root, "*", SearchOption.AllDirectories))
        {
            using var input = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            using var copy = new MemoryStream();
            input.CopyTo(copy);
            var persisted = copy.ToArray();
            foreach (var canary in new[] { original, "수정된 합성 계획", "CREATE VIRTUAL TABLE candidates" }.Concat(additionalCanaries))
                Check(persisted.AsSpan().IndexOf(Encoding.UTF8.GetBytes(canary)) < 0, "plaintext on disk");
        }
    }

    private static void VerifyActiveKey(JsonObject fixture)
    {
        InStore(store =>
        {
            store.Recover(Authority);
            Apply(fixture, "ingest-a", store);
            var version = store.RotateKey();
            var key = Directory.GetFiles(Path.Combine(store.Root, "Keys"), $"v{version}.key", SearchOption.AllDirectories).Single();
            var moved = key + ".fixture-hidden";
            File.Move(key, moved);
            try
            {
                Reject("KEY_MISSING", () => Search(store, "참고"));
                Reject("KEY_MISSING", () => Search(store, "참고", "unseen"));
            }
            finally { File.Move(moved, key); }
            Check(Status(Search(store, "참고")) == "matches", "rotated key available, older ciphertext readable");
        });
    }

    private static JsonObject Core(string operation, JsonObject fields)
    {
        fields["schemaVersion"] = 1;
        fields["operation"] = operation;
        return Result(MemoedCore.ProcessText(fields.ToJsonString(ProtectedStore.JsonOptions)));
    }

    private static void IngestSynthetic(ProtectedStore store, JsonObject source, byte[]? original = null)
    {
        var id = (string)source["id"]!;
        MutateSynthetic(store, id, (long)source["sourceEpoch"]!, "search-" + id,
            new() { ["type"] = "ingest", ["source"] = source }, original);
    }

    private static void MutateSynthetic(ProtectedStore store, string id, long epoch, string runId,
        JsonObject mutation, byte[]? original = null, bool stopBeforeIndex = false)
    {
        var result = Core("source_begin", new()
        {
            ["spec"] = new JsonObject
            {
                ["runId"] = runId,
                ["clockDomain"] = "search-fixture",
                ["startedAtMs"] = 10,
                ["stopAtMs"] = 1000,
                ["mutation"] = mutation
            }
        });
        JsonObject Fields(JsonObject response) => new()
        {
            ["state"] = response["state"]!.DeepClone(),
            ["expectedRevision"] = response["state"]!["revision"]!.DeepClone(),
            ["nowMs"] = 20,
            ["clockDomain"] = "search-fixture",
            ["authority"] = ProtectedStore.Object(store.Authority(id, epoch, 20))
        };
        while (result["state"]!["pending"] is not null)
        {
            var prepared = Core("source_prepare_effect", Fields(result));
            if (stopBeforeIndex && (string?)prepared["effect"]!["kind"] == "apply_index") return;
            var effect = prepared["effect"]!.ToJsonString();
            var advance = Fields(prepared);
            advance["event"] = ProtectedStore.Object(store.Execute(effect, id, store.Generation, original));
            result = Core("source_advance", advance);
        }
    }

    private static JsonObject SyntheticSource(JsonObject fixture, string id, string body, string kind,
        byte[] original, string availability, JsonObject anchor)
    {
        var source = fixture["source"]!.DeepClone().AsObject();
        var digest = ProtectedStore.Hash(original);
        source["id"] = id;
        source["kind"] = kind;
        source["status"] = availability == "missing" ? "origin_missing" : "active";
        source["original"] = new JsonObject { ["availability"] = availability, ["sha256"] = digest, ["bytes"] = original.Length };
        var content = source["content"]!.AsObject();
        content["originalSha256"] = digest;
        content["body"] = body;
        content["anchor"] = anchor;
        return source;
    }

    private static void VerifyLargeScope(JsonObject fixture)
    {
        InStore(store =>
        {
            store.Recover(Authority);
            var ids = Enumerable.Range(0, 128).Select(i => $"scope-{i:000}").ToArray();
            for (int i = 0; i < ids.Length; i++)
            {
                string prefix = i is 0 or 64 ? "needle needle duplicate " :
                    i <= 80 && i % 8 == 0 ? $"needle distinct {i} " : $"absent {i} ";
                string body = prefix.PadRight(32_768, '"');
                var source = SyntheticSource(fixture, ids[i], body, "note", Encoding.UTF8.GetBytes(body), "missing",
                    new() { ["kind"] = "text", ["startByte"] = 0, ["endByte"] = body.Length });
                if (i == 127) source["content"] = null;
                IngestSynthetic(store, source);
            }
            var result = Search(store, "needle", ids.Reverse().ToArray());
            var expected = Enumerable.Range(0, 8).Select(i => ids[i * 8]);
            Check(result["cards"]!.AsArray().Select(x => (string?)x!["sourceId"]).SequenceEqual(expected),
                "global rank and stable ties across native byte-bounded batches");
            Check((int?)result["duplicateLineageCount"] == 1 && (int?)result["sourcesWithoutText"] == 1 &&
                (bool?)result["truncated"] == true, "global lineage, coverage and clipping");
        });
    }

    private static void VerifyMedia(JsonObject fixture)
    {
        InStore(store =>
        {
            store.Recover(Authority);
            var anchor = new JsonObject { ["kind"] = "audio", ["startMs"] = 1000, ["endMs"] = 3000 };
            var audio = SyntheticSource(fixture, "audio", "ＰＡＲＫＩＮＧ 주차는", "audio",
                "synthetic audio"u8.ToArray(), "other_device", anchor.DeepClone().AsObject());
            audio["origin"] = "own_capture";
            audio["content"]!["purpose"] = "own_record";
            audio["content"]!["method"] = "asr";
            IngestSynthetic(store, audio);
            const string article = "parking 주차 참고 글";
            var articleBytes = Encoding.UTF8.GetBytes(article);
            var web = SyntheticSource(fixture, "web", article, "web", articleBytes, "other_device",
                new() { ["kind"] = "text", ["startByte"] = 0, ["endByte"] = articleBytes.Length });
            web["origin"] = "shared";
            IngestSynthetic(store, web);
            var cards = Search(store, "parking　주차가", "web", "audio")["cards"]!.AsArray();
            Check(cards.Select(x => (string?)x!["purpose"]).SequenceEqual(["own_record", "reference"]) &&
                (string?)cards[0]!["matchOrigin"] == "extraction" && (string?)cards[1]!["visitStatus"] == "unconfirmed",
                "own speech and web article remain distinct");
            Check(JsonNode.DeepEquals(cards[0]!["originalAnchor"], anchor) &&
                (string?)cards[0]!["originalAvailability"] == "other_device", "audio acquisition anchor and access");

            var access = new JsonObject { ["ownerId"] = Owner, ["generation"] = store.Generation };
            Check(Status(OpenText(store, access, cards[1]!)) == "denied", "shared original needs fresh authority");
            foreach (var availability in new[] { "other_device", "missing" })
            {
                var id = "web-" + availability;
                var remote = SyntheticSource(fixture, id, article, "web", articleBytes, availability,
                    new() { ["kind"] = "text", ["startByte"] = 0, ["endByte"] = articleBytes.Length });
                IngestSynthetic(store, remote);
                var selected = Search(store, "parking", id)["cards"]!.AsArray().Single()!;
                Check(Status(OpenText(store, access, selected)) == availability, "unavailable original preserves access status");
            }
        });
    }

    private static void ApplySecondCorrection(ProtectedStore store)
    {
        const string clock = "store-fixture-clock";
        var source = ProtectedStore.Object(store.Source(Source)!);
        var state = Core("source_begin", new()
        {
            ["spec"] = new JsonObject
            {
                ["runId"] = "correct-twice", ["clockDomain"] = clock, ["startedAtMs"] = 10, ["stopAtMs"] = 1000,
                ["mutation"] = new JsonObject
                {
                    ["type"] = "correct_text", ["source"] = source,
                    ["body"] = "최신 합성 일정", ["recordedAtMs"] = 1794691000006L
                }
            }
        });
        JsonObject Fields(JsonObject value) => new()
        {
            ["state"] = value["state"]!.DeepClone(), ["expectedRevision"] = value["state"]!["revision"]!.DeepClone(),
            ["nowMs"] = 20, ["clockDomain"] = clock, ["authority"] = ProtectedStore.Object(store.Authority(Source, 3, 20))
        };
        foreach (var kind in new[] { "commit_source", "apply_index" })
        {
            var prepared = Core("source_prepare_effect", Fields(state));
            var effect = prepared["effect"]!;
            Check((string?)effect["kind"] == kind, "expected second correction effect");
            var advance = Fields(prepared);
            advance["event"] = ProtectedStore.Object(store.Execute(effect.ToJsonString(), Source, store.Generation));
            advance["authority"] = ProtectedStore.Object(store.Authority(Source, 3, 20));
            state = Core("source_advance", advance);
        }
    }

    private static void VerifyAuthenticatedLayers(JsonObject fixture)
    {
        var failures = new List<string>();
        InStore(store =>
        {
            store.Recover(Authority);
            Apply(fixture, "ingest-a", store);
            Apply(fixture, "correct-a", store);
            object?[] older;
            using (var records = new SQLite(Path.Combine(store.Root, "main.sqlite")))
                older = records.Rows("SELECT * FROM records WHERE kind='correction' AND id=?", Source).Single();
            ApplySecondCorrection(store);
            var latest = Search(store, "최신")["cards"]!.AsArray().Single()!;
            Check((long?)latest["version"]?["rowRevision"] == 3 && (long?)latest["correctionRevision"] == 2,
                "expected current second correction");
            using (var records = new SQLite(Path.Combine(store.Root, "main.sqlite")))
                records.Exec("INSERT OR REPLACE INTO records VALUES(?,?,?,?,?,?,?)", older.Select(value => value!).ToArray());

            JsonObject? replay = null;
            try { replay = Search(store, "계획"); }
            catch (InvalidOperationException error) when (error.Message == "RECORD_BINDING_FAILED") { }
            if (replay is not null)
            {
                failures.Add("Restored correction appeared in protected search: " + replay["cards"]?.ToJsonString());
                return;
            }
            Reject("RECORD_BINDING_FAILED", () => store.Source(Source));
            var deletion = ProtectedStore.Object(Authority);
            deletion["sequence"] = 1;
            deletion["tombstones"] = new JsonArray(new JsonObject { ["sourceId"] = Source, ["sourceEpoch"] = 4 });
            store.Recover(deletion.ToJsonString());
            var marker = ProtectedStore.Object(store.Tombstone(Source)!);
            Check((long?)marker["sourceEpoch"] == 4 && store.StagedOriginal("original-synthetic") is null &&
                Status(Search(store, "계획")) == "no_matches", "server tombstone must purge a stale layer");
        });

        InStore(store =>
        {
            store.Recover(Authority);
            Apply(fixture, "ingest-a", store);
            using (var records = new SQLite(Path.Combine(store.Root, "main.sqlite")))
            {
                var layer = records.Rows("SELECT payload FROM records WHERE kind='interpretation' AND id=?", Source).Single();
                var envelope = JsonNode.Parse((byte[])layer[0]!)!.AsObject();
                var ciphertext = Convert.FromBase64String((string)envelope["Ciphertext"]!);
                ciphertext[0] ^= 1;
                envelope["Ciphertext"] = Convert.ToBase64String(ciphertext);
                records.Exec("UPDATE records SET payload=? WHERE kind='interpretation' AND id=?",
                    Encoding.UTF8.GetBytes(envelope.ToJsonString()), Source);
            }
            var rejected = false;
            try { _ = store.Source(Source); }
            catch (System.Security.Cryptography.CryptographicException) { rejected = true; }
            Check(rejected, "unreadable layer consumed as Source");
            long generation;
            try { generation = store.DeleteAll(); }
            catch (System.Security.Cryptography.CryptographicException)
            {
                failures.Add("Full erase blocked by unreadable derived layer");
                return;
            }
            Check(generation == 2 && store.Source(Source) is null && store.StagedOriginal("original-synthetic") is null,
                "full erase must finish with authenticated Source metadata");
            Check((long?)ProtectedStore.Object(store.Tombstone(Source)!)["sourceEpoch"] == 4, "full erase tombstone epoch");
        });
        Check(failures.Count == 0, string.Join(Environment.NewLine, failures));
    }

    private static void VerifyPreparedDeletionWithStaleLayer(JsonObject fixture)
    {
        InStore(store =>
        {
            store.Recover(Authority);
            Apply(fixture, "ingest-a", store);
            Apply(fixture, "correct-a", store);
            object?[] older;
            using (var records = new SQLite(Path.Combine(store.Root, "main.sqlite")))
                older = records.Rows("SELECT * FROM records WHERE kind='correction' AND id=?", Source).Single();
            Apply(fixture, "hide-a", store);
            Apply(fixture, "unhide-a", store);
            var scenario = fixture["scenarios"]!.AsArray().Single(scenario => (string?)scenario!["name"] == "delete-a")!;
            var journal = store.Journal("delete-a", Source, store.Generation);
            Check(journal.CommitAsync(0, scenario["begin"]!.ToJsonString()).GetAwaiter().GetResult(), "persist deletion intent");
            using (var records = new SQLite(Path.Combine(store.Root, "main.sqlite")))
                records.Exec("INSERT OR REPLACE INTO records VALUES(?,?,?,?,?,?,?)", older.Select(value => value!).ToArray());
            Reject("RECORD_BINDING_FAILED", () => Search(store, "계획"));
            Reject("RECORD_BINDING_FAILED", () => store.Original(Source));

            foreach (var step in scenario["steps"]!.AsArray())
            {
                string? saved;
                try { saved = journal.LoadAsync("delete-a").GetAwaiter().GetResult(); }
                catch (InvalidOperationException error) when (error.Message == "RECORD_BINDING_FAILED")
                {
                    throw new InvalidOperationException("Prepared deletion blocked by stale layer in durable Journal.Load", error);
                }
                var prior = (long)ProtectedStore.Object(saved!)["state"]!["revision"]!;
                var prepared = step!["prepared"]!;
                var revision = (long)prepared["state"]!["revision"]!;
                var effect = prepared["effect"]!;
                var id = (string)effect["id"]!;
                var kind = (string)effect["kind"]!;
                Check(journal.CommitAsync(prior, prepared.ToJsonString()).GetAwaiter().GetResult(), "persist prepared deletion");
                Check(journal.ClaimAsync(id, revision).GetAwaiter().GetResult(), "claim prepared deletion");
                Check(!journal.ClaimAsync(id, revision).GetAwaiter().GetResult(), "block duplicate claim");
                var receipt = store.Execute(effect.ToJsonString(), Source, store.Generation);
                Check(JsonNode.DeepEquals(JsonNode.Parse(receipt), step["event"]), "exact deletion receipt");
                Check(JsonNode.DeepEquals(JsonNode.Parse(store.Execute(effect.ToJsonString(), Source, store.Generation)), step["event"]),
                    "deletion effect is retryable with exact receipt");
                journal.RecordOutcomeAsync(effect.ToJsonString(), receipt).GetAwaiter().GetResult();
                Check(JsonNode.DeepEquals(JsonNode.Parse(journal.LoadOutcomeAsync(id, kind).GetAwaiter().GetResult()!), step["event"]),
                    "load durable deletion outcome");
                Check(journal.CommitAsync(revision, step["next"]!.ToJsonString()).GetAwaiter().GetResult(), "finish deletion step");
            }
            Reject("ORIGINAL_UNAVAILABLE", () => store.Original(Source));
            Check(store.StagedOriginal("original-synthetic") is null && Status(Search(store, "계획")) == "no_matches",
                "journal-driven deletion purged source data");
        });
    }

    internal static void Run(JsonObject fixture)
    {
        VerifyProductLibraryOriginals(fixture);
        VerifyQuestionSourcePurge(fixture);
        VerifyVideoOriginalAccess(fixture);
        VerifyVideoDurationQuantization(fixture);
        VerifyPhotoOriginalAccess(fixture);
        VerifyPhotoVerificationConcurrency(fixture);
        VerifyTextOriginalAccess(fixture);
        RecoveryRace(fixture);
        VerifyCurrentRevision(fixture);
        VerifyAuthenticatedLayers(fixture);
        VerifyPreparedDeletionWithStaleLayer(fixture);
        VerifyActiveKey(fixture);
        VerifyLargeScope(fixture);
        VerifyMedia(fixture);
        Console.WriteLine("WINDOWS_PROTECTED_SEARCH: 7 fixture groups PASS");
    }

    private static void VerifyQuestionSourcePurge(JsonObject fixture)
    {
        foreach (var deletion in new[] { "delete", "revoke", "recovery" })
        {
            InStore(store =>
            {
                store.Recover(Authority);
                const string sourceId = "question-purge-note";
                const string run = "question-with-source";
                const string unrelated = "question-without-source";
                byte[] original = "question-purge synthetic source"u8.ToArray();
                var note = SyntheticSource(fixture, sourceId, Encoding.UTF8.GetString(original), "note", original, "local",
                    new() { ["kind"] = "text", ["startByte"] = 0, ["endByte"] = original.Length });
                note["original"]!["handle"] = sourceId + "-original";
                IngestSynthetic(store, note, original);
                long generation = store.Generation;
                var current = ProtectedStore.Object(store.Source(sourceId)!);
                var version = new JsonObject { ["sourceId"] = sourceId, ["rowRevision"] = current["rowRevision"]!.DeepClone(),
                    ["contentRevision"] = current["contentRevision"]!.DeepClone(), ["accessEpoch"] = current["sourceEpoch"]!.DeepClone(),
                    ["contentDigest"] = new string('a', 64), ["tombstoneGeneration"] = 0 };
                JsonObject Envelope(string id, bool scoped)
                {
                    var versions = scoped ? new JsonArray(version.DeepClone()) : new JsonArray();
                    var refs = scoped ? new JsonArray(new JsonObject { ["originalId"] = sourceId, ["revision"] = version["rowRevision"]!.DeepClone() }) : new JsonArray();
                    var record = new JsonObject { ["original"] = new JsonObject { ["id"] = sourceId }, ["content"] = "synthetic sensitive excerpt" };
                    var spec = new JsonObject { ["runId"] = id, ["kind"] = "text_goal",
                        ["scope"] = new JsonObject { ["sourceVersions"] = versions, ["sources"] = refs },
                        ["records"] = scoped ? new JsonArray(record.DeepClone()) : new JsonArray() };
                    return new JsonObject { ["snapshot"] = new JsonObject { ["state"] = new JsonObject { ["spec"] = spec, ["revision"] = 1 } },
                        ["claims"] = new JsonObject { ["pending"] = scoped ? record.DeepClone() : new JsonObject() },
                        ["outcomes"] = new JsonObject { ["returned"] = scoped ? record.DeepClone() : new JsonObject() },
                        ["evidence"] = scoped ? new JsonArray(new JsonObject { ["version"] = version.DeepClone() }) : new JsonArray() };
                }

                Check(store.SaveQuestionRow(unrelated, generation, null, Envelope(unrelated, false).ToJsonString()), "unrelated question seeded");
                string candidate = Envelope(run, true).ToJsonString(); // same unversioned layout as 21c5b66
                Check(store.SaveQuestionRow(run, generation, null, candidate), "legacy scoped question stored");
                Check(store.LatestQuestion(generation) == run, "dependent latest pointer");
                using var casReady = new ManualResetEventSlim();
                using var casReleased = new ManualResetEventSlim();
                var pendingCas = Task.Run(() =>
                {
                    string prior;
                    try { prior = store.ReadQuestionRow(run, generation)!; }
                    finally { casReady.Set(); }
                    Check(casReleased.Wait(TimeSpan.FromSeconds(10)), "canonical deletion finished");
                    Check(prior is not null, "CAS read completed before deletion");
                    return store.SaveQuestionRow(run, generation, prior, candidate);
                });
                try
                {
                    Check(casReady.Wait(TimeSpan.FromSeconds(10)), "CAS worker read the row");
                    if (deletion == "recovery")
                    {
                        var snapshot = ProtectedStore.Object(Authority);
                        snapshot["sequence"] = 1;
                        snapshot["tombstones"] = new JsonArray(new JsonObject { ["sourceId"] = sourceId,
                            ["rowRevision"] = (long)current["rowRevision"]! + 1, ["sourceEpoch"] = (long)current["sourceEpoch"]! + 1 });
                        store.Recover(snapshot.ToJsonString());
                    }
                    else ChangeMedia(store, sourceId, deletion, (long)current["recordedAtMs"]! + 50, stopBeforeIndex: true);
                }
                finally
                {
                    casReleased.Set();
                    pendingCas.GetAwaiter().GetResult();
                }

                using var database = new SQLite(Path.Combine(store.Root, "main.sqlite"));
                Check(database.Rows("SELECT id FROM records WHERE kind='question_workflow' AND id=?", run).Count == 0,
                    "dependent encrypted workflow is removed by canonical deletion");
                Check(database.Rows("SELECT id FROM records WHERE kind='question_latest' AND id='latest'").Count == 0, "latest pointer removed");
                Check(store.ReadQuestionRow(run, generation) is null && store.LatestQuestion(generation) is null, "read side does not reopen revoked question");
                Check(!pendingCas.Result, "in-flight CAS cannot publish after deletion");
                Check(!store.SaveQuestionRow(run, generation, null, Envelope(run, false).ToJsonString()), "retired run cannot reappear without old bindings");
                Check(!store.SaveQuestionRow("late-start", generation, null, Envelope("late-start", true).ToJsonString()), "deleted dependency blocks a delayed first save");
                Check(store.ReadQuestionRow(unrelated, generation) is not null, "unrelated question preserved");
            });
        }
        Console.WriteLine("WINDOWS_QUESTION_PURGE: delete/revoke/recovery and late CAS PASS");
    }

    private static void VerifyProductLibraryOriginals(JsonObject fixture)
    {
        InStore(store =>
        {
            store.Recover(Authority);
            foreach (var (kind, original) in new[] { ("note", "local synthetic original"u8.ToArray()),
                ("photo", new byte[] { 255, 216, 255, 217 }), ("audio", "RIFFsyntheticWAVE"u8.ToArray()) })
            {
                string id = "product-test-" + kind, handle = id + "-original";
                var source = SyntheticSource(fixture, id, "local synthetic original", kind, original, "local",
                    new() { ["kind"] = "text", ["startByte"] = 0, ["endByte"] = original.Length });
                source["original"]!["handle"] = handle;
                if (kind != "note") source["content"] = null;
                IngestSynthetic(store, source, original);
                string expected = store.Source(id)!;
                Check(store.LocalOriginal(id, store.Generation, expected).AsSpan().SequenceEqual(original), "correct product original opens");
                Reject("STALE_WORK_GENERATION", () => store.LocalOriginal(id, store.Generation + 1, expected));

                using (var database = new SQLite(Path.Combine(store.Root, "main.sqlite")))
                {
                    database.Exec("UPDATE records SET generation=generation+1 WHERE kind='media' AND id=?", handle);
                    Reject("RECORD_BINDING_FAILED", () => store.LocalOriginal(id, store.Generation, expected));
                    database.Exec("UPDATE records SET generation=generation-1 WHERE kind='media' AND id=?", handle);
                }
                string path = Path.Combine(store.Root, "Media", ProtectedStore.Hash(Encoding.UTF8.GetBytes(handle)) + ".blob");
                var envelope = ProtectedStore.Object(File.ReadAllText(path));
                var ciphertext = Convert.FromBase64String((string)envelope["Ciphertext"]!);
                ciphertext[0] ^= 1;
                envelope["Ciphertext"] = Convert.ToBase64String(ciphertext);
                File.WriteAllText(path, envelope.ToJsonString());
                bool rejected = false;
                try { _ = store.LocalOriginal(id, store.Generation, expected); }
                catch (System.Security.Cryptography.CryptographicException) { rejected = true; }
                Check(rejected, "altered product original must not return plaintext");
            }
        });
        Console.WriteLine("WINDOWS_PRODUCT_ORIGINALS: text/photo/audio generation, descriptor and altered original checks PASS");
    }

}
