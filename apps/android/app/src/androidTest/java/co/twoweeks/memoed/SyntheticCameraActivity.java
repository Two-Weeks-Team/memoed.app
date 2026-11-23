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
import java.util.Objects;

public class SyntheticCameraActivity extends Activity {
    static SyntheticCameraActivity held;
    private Uri heldOutput;

    @Override
    @SuppressWarnings("deprecation")
    public void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        Intent intent = getIntent();
        Uri output = Objects.requireNonNull(intent.getParcelableExtra(MediaStore.EXTRA_OUTPUT));
        require(output.equals(Objects.requireNonNull(intent.getClipData()).getItemAt(0).getUri()));
        try {
            boolean video = MediaStore.ACTION_VIDEO_CAPTURE.equals(intent.getAction());
            require(Process.myUid() != getPackageManager().getPackageUid(Objects.requireNonNull(getCallingPackage()), 0));
            require(checkUriPermission(output, Process.myPid(), Process.myUid(), Intent.FLAG_GRANT_WRITE_URI_PERMISSION) ==
                PackageManager.PERMISSION_GRANTED);
            require(checkUriPermission(output, Process.myPid(), Process.myUid(), Intent.FLAG_GRANT_READ_URI_PERMISSION) ==
                (video ? PackageManager.PERMISSION_GRANTED : PackageManager.PERMISSION_DENIED));
            requireDenied(output.buildUpon().path("/capture/00000000-0000-0000-0000-000000000000.mp4").build(), "rw");
            requireDenied(output.buildUpon().path("/files/MemoedStore/main.sqlite").build(), "r");
            requireDenied(output, video ? "rwt" : "rw");
            if (video) {
                try (ParcelFileDescriptor file = Objects.requireNonNull(getContentResolver().openFileDescriptor(output, "r"))) {
                    require(file.getStatSize() == 0);
                }
            }
            String mode = intent.getStringExtra("syntheticCameraMode");
            byte[] bytes = cameraBytes(intent.getAction());
            if (!"empty".equals(mode)) {
                write(output, video ? "rw" : "w", bytes, 0, "hold".equals(mode) ? bytes.length / 2 : bytes.length);
            }
            if ("hold".equals(mode)) {
                try (ParcelFileDescriptor file = Objects.requireNonNull(getContentResolver().openFileDescriptor(output, "r"))) {
                    require(file.getStatSize() == bytes.length / 2);
                }
                heldOutput = output;
                held = this;
                return;
            }
            setResult("cancel".equals(mode) ? RESULT_CANCELED : RESULT_OK);
            finish();
        } catch (IOException | PackageManager.NameNotFoundException error) {
            throw new IllegalStateException(error);
        }
    }

    void completeCapture() throws IOException {
        byte[] bytes = cameraBytes(getIntent().getAction());
        int split = bytes.length / 2;
        write(heldOutput, "rw", bytes, split, bytes.length - split);
        setResult(RESULT_OK);
        finish();
    }

    @Override
    protected void onDestroy() {
        if (held == this) held = null;
        super.onDestroy();
    }

    private void write(Uri output, String mode, byte[] bytes, int start, int length) throws IOException {
        try (ParcelFileDescriptor.AutoCloseOutputStream stream = new ParcelFileDescriptor.AutoCloseOutputStream(
                Objects.requireNonNull(getContentResolver().openFileDescriptor(output, mode)))) {
            stream.getChannel().position(start);
            stream.write(bytes, start, length);
        }
    }

    private void requireDenied(Uri uri, String mode) throws IOException {
        try (ParcelFileDescriptor ignored = getContentResolver().openFileDescriptor(uri, mode)) {
            throw new IllegalStateException("Camera unexpectedly accessed " + uri + " in " + mode);
        } catch (SecurityException expected) {
            // Expected outside the requested output and its modes.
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
