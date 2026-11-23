package co.twoweeks.memoed;

import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.os.ParcelFileDescriptor;
import android.os.Process;
import android.provider.MediaStore;
import android.util.Base64;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.util.Objects;

public class SyntheticCameraActivity extends Activity {
    @Override
    @SuppressWarnings("deprecation")
    public void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        Intent intent = getIntent();
        Uri output = Objects.requireNonNull(intent.getParcelableExtra(MediaStore.EXTRA_OUTPUT));
        require(output.equals(Objects.requireNonNull(intent.getClipData()).getItemAt(0).getUri()));
        try {
            require(Process.myUid() != getPackageManager().getPackageUid(Objects.requireNonNull(getCallingPackage()), 0));
            require(checkUriPermission(output, Process.myPid(), Process.myUid(), Intent.FLAG_GRANT_WRITE_URI_PERMISSION) ==
                PackageManager.PERMISSION_GRANTED);
            require(checkUriPermission(output, Process.myPid(), Process.myUid(), Intent.FLAG_GRANT_READ_URI_PERMISSION) ==
                PackageManager.PERMISSION_DENIED);
            try (ParcelFileDescriptor ignored = getContentResolver().openFileDescriptor(output, "rw")) {
                throw new IllegalStateException("Camera must not be able to open a read-write descriptor");
            } catch (SecurityException expected) {
                // The grant permits writes to the output, not reads.
            }
            String mode = intent.getStringExtra("syntheticCameraMode");
            if (!"empty".equals(mode)) {
                try (OutputStream stream = Objects.requireNonNull(getContentResolver().openOutputStream(output))) {
                    stream.write(cameraBytes(intent.getAction()));
                }
            }
            setResult("cancel".equals(mode) ? RESULT_CANCELED : RESULT_OK);
            finish();
        } catch (IOException | PackageManager.NameNotFoundException error) {
            throw new IllegalStateException(error);
        }
    }

    static byte[] cameraBytes(String action) {
        if (MediaStore.ACTION_IMAGE_CAPTURE.equals(action)) {
            Bitmap bitmap = Bitmap.createBitmap(8, 6, Bitmap.Config.ARGB_8888);
            try {
                bitmap.eraseColor(Color.BLUE);
                ByteArrayOutputStream bytes = new ByteArrayOutputStream();
                require(bitmap.compress(Bitmap.CompressFormat.JPEG, 100, bytes));
                return bytes.toByteArray();
            } finally {
                bitmap.recycle();
            }
        }
        require(MediaStore.ACTION_VIDEO_CAPTURE.equals(action));
        return Base64.decode(
            "AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAAIZnJlZQAAACBtZGF0AAAAFGWIhAV8RigADqDHAAGwaOAAI0OA"
                + "AAADD21vb3YAAABsbXZoZAAAAAAAAAAAAAAAAAAAA+gAAAPoAAEAAAEAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAQAA"
                + "AAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAIAAAI5dHJhawAAAFx0a2hkAAAAAwAAAAAAAAAA"
                + "AAAAAQAAAAAAAAPoAAAAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAQAAAAAAQAAAAEAAA"
                + "AAAAJGVkdHMAAAAcZWxzdAAAAAAAAAABAAAD6AAAAAAAAQAAAAABsW1kaWEAAAAgbWRoZAAAAAAAAAAAAAAAAAAAQAAAAEAA"
                + "VcQAAAAAAC1oZGxyAAAAAAAAAAB2aWRlAAAAAAAAAAAAAAAAVmlkZW9IYW5kbGVyAAAAAVxtaW5mAAAAFHZtaGQAAAABAAAA"
                + "AAAAAAAAAAAkZGluZgAAABxkcmVmAAAAAAAAAAEAAAAMdXJsIAAAAAEAAAEcc3RibAAAALhzdHNkAAAAAAAAAAEAAACoYXZj"
                + "MQAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAQABAASAAAAEgAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
                + "AAAAABj//wAAAC5hdmNDAULACv/hABZnQsAK2R7ARAAAAwAEAAADAAg8SJkgAQAFaMuDyyAAAAAQcGFzcAAAAAEAAAABAAAA"
                + "FGJ0cnQAAAAAAAAAwAAAAMAAAAAYc3R0cwAAAAAAAAABAAAAAQAAQAAAAAAcc3RzYwAAAAAAAAABAAAAAQAAAAEAAAABAAAA"
                + "FHN0c3oAAAAAAAAAGAAAAAEAAAAUc3RjbwAAAAAAAAABAAAAMAAAAGJ1ZHRhAAAAWm1ldGEAAAAAAAAAIWhkbHIAAAAAAAAA"
                + "AG1kaXJhcHBsAAAAAAAAAAAAAAAALWlsc3QAAAAlqXRvbwAAAB1kYXRhAAAAAQAAAABMYXZmNTguNzYuMTAw",
            Base64.DEFAULT);
    }

    private static void require(boolean condition) {
        if (!condition) throw new IllegalStateException("Invalid synthetic camera request");
    }
}
