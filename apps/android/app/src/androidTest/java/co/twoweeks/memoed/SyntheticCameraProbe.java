package co.twoweeks.memoed;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import java.io.IOException;
import java.util.Objects;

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
            for (String mode : new String[]{"r", "rw", "w"}) {
                try (ParcelFileDescriptor ignored = context.getContentResolver().openFileDescriptor(uri, mode)) {
                    throw new IllegalStateException("Camera retained access in mode " + mode);
                } catch (SecurityException expected) {
                    // Expected after return or abandonment.
                }
            }
            setResultData("SecurityException (r,rw,w)");
        } catch (IOException | RuntimeException failure) {
            setResultData(failure.toString());
        }
    }
}
