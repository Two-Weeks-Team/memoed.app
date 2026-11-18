using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

internal static class Program
{
    public static async Task Main(string[] args)
    {
        if(args.Length==2 && args[0]=="--sdk-companion-proof") { await SdkCompanionProof.RunAsync(args[1]);return; }
        using var vectors = JsonDocument.Parse(File.ReadAllBytes(args.Single()));
        var count = 0;
        foreach (var vector in vectors.RootElement.EnumerateArray())
        {
            var bytes = Encoding.UTF8.GetBytes(vector.GetProperty("input").GetRawText());
            var result = JsonNode.Parse(MemoedCore.Process(bytes));
            var expected = JsonNode.Parse(vector.GetProperty("expected").GetRawText());
            if (!JsonNode.DeepEquals(result, expected)) throw new Exception($"Vector failed: {vector.GetProperty("id")}");
            count++;
        }
        var invalid = JsonNode.Parse(MemoedCore.Process([255]));
        if (invalid?["error"]?["code"]?.GetValue<string>() != "invalid_utf8") throw new Exception("Invalid UTF8 accepted");
        Console.WriteLine($"C# P/Invoke: actual {(OperatingSystem.IsWindows() ? "Windows DLL" : "host native library")}, {count} shared vectors + invalid UTF8 PASS");
        await RuntimeConformance.RunAsync(Path.Combine(Path.GetDirectoryName(Path.GetFullPath(args.Single()))!, "runtime-begin.json"));
        await SdkCompanionConformance.RunAsync(Path.GetFullPath(args.Single()));
    }
}
