package co.twoweeks.memoed;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.os.Process;
import java.io.FileNotFoundException;
import java.io.IOException;
import java.util.Objects;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

public class SyntheticCameraProbe extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        try {
            if (intent.getBooleanExtra("complete", false)) {
                Objects.requireNonNull(SyntheticCameraActivity.held).completeCapture();
                setResultData("completed");
                return;
            }
            Uri uri = Uri.parse(Objects.requireNonNull(intent.getStringExtra("uri")));
            JSONArray modes = new JSONArray();
            int pid = Process.myPid();
            int uid = Process.myUid();
            for (String mode : new String[]{"r", "w", "rw"}) {
                modes.put(new JSONObject().put("mode", mode)
                    .put("read", context.checkUriPermission(uri, pid, uid, Intent.FLAG_GRANT_READ_URI_PERMISSION))
                    .put("write", context.checkUriPermission(uri, pid, uid, Intent.FLAG_GRANT_WRITE_URI_PERMISSION))
                    .put("outcome", openOutcome(context, uri, mode)));
            }
            setResultData(new JSONObject().put("uid", uid).put("modes", modes).toString());
        } catch (IOException | JSONException | RuntimeException failure) {
            setResultData(failure.toString());
        }
    }

    private static String openOutcome(Context context, Uri uri, String mode) {
        ParcelFileDescriptor file;
        try {
            file = context.getContentResolver().openFileDescriptor(uri, mode);
        } catch (SecurityException denied) {
            return "SecurityException";
        } catch (FileNotFoundException missing) {
            return "FileNotFoundException";
        } catch (RuntimeException other) {
            return "other:" + other.getClass().getName();
        }
        if (file == null) return "null";
        try {
            file.close();
        } catch (IOException failure) {
            return "non-null FD (close: " + failure.getClass().getName() + ")";
        }
        return "non-null FD";
    }
}
