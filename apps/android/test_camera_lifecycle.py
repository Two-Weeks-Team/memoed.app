"""Process lifecycle regression with the cameraLifecycle Debug APK and AndroidTest APK installed."""

import argparse
import re
import subprocess
import time
import xml.etree.ElementTree as ET


APP = "co.twoweeks.memoedagent.debug"
TEST = APP + ".test"
PACKAGE = "co.twoweeks.memoed"
RUNNER = TEST + "/" + PACKAGE + ".NavigationTestRunner"
MAIN = APP + "/" + PACKAGE + ".MainActivity"
PROBE = TEST + "/" + PACKAGE + ".SyntheticCameraProbe"
CACHE = "cache/camera-output"
UI_DUMP = "/data/local/tmp/memoed-camera-test.xml"


def wait_for(description, check, timeout=35):
    until = time.monotonic() + timeout
    while time.monotonic() < until:
        value = check()
        if value:
            return value
        time.sleep(0.3)
    raise AssertionError(description)


def verify(adb, serial):
    target = [adb, "-s", serial]

    def shell(*args, check=True):
        result = subprocess.run([*target, "shell", *args], text=True, capture_output=True, check=check, timeout=30)
        return result.stdout.strip()

    def partial_video():
        paths = shell("run-as", APP, "ls", CACHE, check=False).splitlines()
        if len(paths) == 1 and re.fullmatch(r"[0-9a-f-]{36}\.mp4", paths[0]):
            name = paths[0]
            size = shell("run-as", APP, "stat", "-c", "%s", f"{CACHE}/{name}", check=False)
            if size.isdigit() and int(size) > 0:
                return name, size
        return None

    def tap_node(attribute, value):
        if UI_DUMP not in shell("uiautomator", "dump", UI_DUMP, check=False):
            return False
        ui = ET.fromstring(shell("cat", UI_DUMP))
        for node in ui.iter("node"):
            if node.get(attribute) == value and node.get("enabled") == "true":
                x1, y1, x2, y2 = map(int, re.findall(r"\d+", node.attrib["bounds"]))
                shell("input", "tap", str((x1 + x2) // 2), str((y1 + y2) // 2))
                return True
        return False

    def grant_probe(*args):
        return shell("am", "broadcast", "-n", PROBE, *args)

    def verify_result(test):
        result = subprocess.run(
            [*target, "shell", "am", "instrument", "-w", "-r", "-e", "class",
             f"{PACKAGE}.CameraLifecycleProbe#{test}", RUNNER],
            text=True, capture_output=True, check=True, timeout=45,
        ).stdout
        assert "OK (1 test)" in result, result
        print(f"{test}: OK (1 test)", flush=True)

    for restore in (True, False):
        assert shell("pm", "clear", APP) == "Success"
        assert shell("pm", "clear", TEST) == "Success"
        shell("am", "start", "-W", "-n", MAIN)
        wait_for("video capture button was not available",
                 lambda: tap_node("resource-id", f"{APP}:id/capture_video"))
        partial = wait_for("external camera did not write a partial video", partial_video)
        name, _ = partial
        pid = wait_for("Memoed did not have a running PID", lambda: shell("pidof", APP, check=False))
        uri = f"content://{APP}.camera-output/capture/{name}"
        if restore:
            def state_saved():
                activities = shell("dumpsys", "activity", "-a", "activities")
                main = next((record for record in re.split(r"\n\s+\* Hist ", activities)[1:]
                             if MAIN in record.splitlines()[0]), "")
                return "haveState=true" in main or "mHaveState=true" in main

            wait_for("Android did not save the stopped MainActivity state", state_saved)
            shell("run-as", APP, "kill", "-9", pid)
            wait_for("old Memoed PID survived", lambda: shell("pidof", APP, check=False) != pid)
            assert partial_video() == partial, "partial output changed before camera returned"
            result = grant_probe("--ez", "complete", "true")
            assert 'data="completed"' in result, result
            fresh = wait_for("Android did not restart Memoed after the camera returned",
                             lambda: shell("pidof", APP, check=False))
            assert fresh != pid
        else:
            shell("am", "force-stop", APP)
            shell("am", "force-stop", TEST)
            assert partial_video() == partial, "fixture did not leave an abandoned partial file"
            launch = shell("am", "start", "-W", "-n", MAIN)
            assert "Status: ok" in launch and "brought to the front" not in launch, launch
        wait_for("temporary camera output was not removed",
                 lambda: not shell("run-as", APP, "ls", CACHE, check=False))
        result = grant_probe("--es", "uri", uri)
        assert 'data="SecurityException (r,rw,w)"' in result, result
        print(f"{'restored' if restore else 'lost'}: separate UID -> SecurityException (r,rw,w)", flush=True)
        verify_result("testReadRestoredVideo" if restore else "testLostRequestSavedNothing")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--adb", default="adb")
    parser.add_argument("--serial", required=True)
    parser.add_argument("--clear-fixtures", action="store_true", help="Clear the Memoed debug and test packages before each scenario")
    args = parser.parse_args()
    if not args.clear_fixtures or not re.fullmatch(r"emulator-\d+", args.serial):
        parser.error("requires --clear-fixtures on a disposable emulator")
    verify(args.adb, args.serial)
