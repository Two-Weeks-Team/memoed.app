using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using System.Text;

namespace Memoed.Store;

/// <summary>Windows system winsqlite3, never a silently substituted provider.</summary>
[SupportedOSPlatform("windows")]
internal sealed class SQLite : IDisposable
{
    private IntPtr db;
    private const string Dll="winsqlite3.dll";
    [DllImport(Dll,CallingConvention=CallingConvention.StdCall)]private static extern int sqlite3_open_v2([MarshalAs(UnmanagedType.LPUTF8Str)]string path,out IntPtr db,int flags,IntPtr vfs);
    [DllImport(Dll,CallingConvention=CallingConvention.StdCall)]private static extern int sqlite3_close(IntPtr db);
    [DllImport(Dll,CallingConvention=CallingConvention.StdCall)]private static extern int sqlite3_prepare_v2(IntPtr db,byte[] sql,int size,out IntPtr statement,IntPtr tail);
    [DllImport(Dll,CallingConvention=CallingConvention.StdCall)]private static extern int sqlite3_finalize(IntPtr statement);
    [DllImport(Dll,CallingConvention=CallingConvention.StdCall)]private static extern int sqlite3_step(IntPtr statement);
    [DllImport(Dll,CallingConvention=CallingConvention.StdCall)]private static extern int sqlite3_bind_text(IntPtr statement,int index,byte[] value,int size,IntPtr destructor);
    [DllImport(Dll,CallingConvention=CallingConvention.StdCall)]private static extern int sqlite3_bind_blob(IntPtr statement,int index,byte[] value,int size,IntPtr destructor);
    [DllImport(Dll,CallingConvention=CallingConvention.StdCall)]private static extern int sqlite3_bind_int64(IntPtr statement,int index,long value);
    [DllImport(Dll,CallingConvention=CallingConvention.StdCall)]private static extern int sqlite3_column_count(IntPtr statement);
    [DllImport(Dll,CallingConvention=CallingConvention.StdCall)]private static extern int sqlite3_column_type(IntPtr statement,int column);
    [DllImport(Dll,CallingConvention=CallingConvention.StdCall)]private static extern long sqlite3_column_int64(IntPtr statement,int column);
    [DllImport(Dll,CallingConvention=CallingConvention.StdCall)]private static extern IntPtr sqlite3_column_text(IntPtr statement,int column);
    [DllImport(Dll,CallingConvention=CallingConvention.StdCall)]private static extern IntPtr sqlite3_column_blob(IntPtr statement,int column);
    [DllImport(Dll,CallingConvention=CallingConvention.StdCall)]private static extern int sqlite3_column_bytes(IntPtr statement,int column);
    [DllImport(Dll,CallingConvention=CallingConvention.StdCall)]private static extern IntPtr sqlite3_libversion();
    public static string Version => Marshal.PtrToStringUTF8(sqlite3_libversion())!;
    public SQLite(string file){int code=sqlite3_open_v2(file,out db,2|4|0x10000,IntPtr.Zero);if(code!=0){if(db!=IntPtr.Zero)sqlite3_close(db);db=IntPtr.Zero;throw new InvalidOperationException("SQLITE_OPEN_"+code);}}
    public List<object?[]> Rows(string query,params object[] arguments)
    {
        if(db==IntPtr.Zero)throw new ObjectDisposedException(nameof(SQLite));var sql=Encoding.UTF8.GetBytes(query+"\0");int code=sqlite3_prepare_v2(db,sql,sql.Length,out var statement,IntPtr.Zero);if(code!=0){if(statement!=IntPtr.Zero)sqlite3_finalize(statement);throw new InvalidOperationException("SQLITE_PREPARE_"+code);}
        try {
            for(int i=0;i<arguments.Length;i++) {
                int index=i+1;
                code=arguments[i] switch { byte[] b=>sqlite3_bind_blob(statement,index,b,b.Length,new IntPtr(-1)),string s=>BindText(statement,index,s),int n=>sqlite3_bind_int64(statement,index,n),long n=>sqlite3_bind_int64(statement,index,n),_=>throw new ArgumentException("INVALID_SQL_BINDING") };
                if(code!=0)throw new InvalidOperationException("SQLITE_BIND_"+code);
            }
            var result=new List<object?[]>();
            while((code=sqlite3_step(statement))==100){var row=new object?[sqlite3_column_count(statement)];for(int i=0;i<row.Length;i++)row[i]=sqlite3_column_type(statement,i) switch {1=>sqlite3_column_int64(statement,i),3=>Marshal.PtrToStringUTF8(sqlite3_column_text(statement,i)),4=>Blob(statement,i),_=>null};result.Add(row);}
            if(code!=101)throw new InvalidOperationException("SQLITE_STEP_"+code);return result;
        } finally { sqlite3_finalize(statement); }
    }
    private static int BindText(IntPtr statement,int index,string value){var data=Encoding.UTF8.GetBytes(value);return sqlite3_bind_text(statement,index,data,data.Length,new IntPtr(-1));}
    private static byte[] Blob(IntPtr statement,int index){var data=new byte[sqlite3_column_bytes(statement,index)];if(data.Length>0)Marshal.Copy(sqlite3_column_blob(statement,index),data,0,data.Length);return data;}
    public void Exec(string query,params object[] arguments)=>Rows(query,arguments);
    public void Dispose(){if(db==IntPtr.Zero)return;int code=sqlite3_close(db);if(code!=0)throw new InvalidOperationException("SQLITE_CLOSE_"+code);db=IntPtr.Zero;}
}
