using System.Text.Json.Nodes;
using Memoed.Store;

// This subset is runnable without Windows; it proves only the production parser.
internal static class AuthorityInputChecks
{
    internal static int Run()
    {
        if(AuthorityInput.RowRevision(new JsonObject())!=1||AuthorityInput.RowRevision(JsonNode.Parse("{\"rowRevision\":9}")!.AsObject())!=9)throw new InvalidOperationException("optional revision controls");
        int rejected=0;
        foreach(var value in new[]{"null","false","0","-1","1.5","\"1\"","9007199254740992"}){
            bool failed=false;try{AuthorityInput.RowRevision(JsonNode.Parse("{\"rowRevision\":"+value+"}")!.AsObject());}catch(InvalidOperationException){failed=true;}
            if(!failed)throw new InvalidOperationException("provided invalid rowRevision accepted: "+value);rejected++;
        }
        return rejected+2;
    }
}
