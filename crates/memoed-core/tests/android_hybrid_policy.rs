//! Android text questions: Core's route for the Firebase AI Logic host when the
//! on-device model is ready and Cloud AI is allowed (PREFER_ON_DEVICE).
use memoed_core::process_json;
use serde_json::{Value, json};

fn android_text(local_ready: bool, maximum: u32) -> Value {
    json!({"schemaVersion":1,"operation":"runtime_policy","policy":{
        "host":{"platform":"android","surface":"firebase_android","sdkVersion":"18.2.0+ondevice16.0.0-beta08",
            "localApi":true,"localReady":local_ready,"secureContext":true,"userActivation":false,
            "noCloudGuardVerified":local_ready,"cloudApi":true,"appCheckReady":true},
        "mode":"prefer_on_device","cloudAllowed":true,"localAllowed":true,
        "task":"plan","features":[],"transportId":"android-text-firebase-v1",
        "modelProfile":{"id":"android-text-firebase-v1","cloudModel":"gemini-3.5-flash-lite",
            "localModel":"synthetic-nano","configDigest":"android-text-firebase-v1","evidenceId":"android-text-firebase-v1",
            "inputTokenLimit":4096,"outputTokenLimit":1024,"modalities":["text"],"features":[],"languages":["ko","en"]},
        "input":{"inputTokenUpperBound":1024,"outputTokens":256,"imageCount":0,
            "audioMs":0,"videoMs":0,"documentCount":0,"serializedBytes":8192},
        "dispatchBound":{"maximum":maximum,"cloudMaximum":1,"evidenceId":"android-text-firebase-v1",
            "binding":{"platform":"android","surface":"firebase_android","sdkVersion":"18.2.0+ondevice16.0.0-beta08",
                "mode":"prefer_on_device","task":"plan","features":[],"transportId":"android-text-firebase-v1",
                "modelProfileId":"android-text-firebase-v1","modelConfigDigest":"android-text-firebase-v1"}},
        "remainingGoalAttempts":4,"remainingStageAttempts":2
    }})
}

fn run(input: &Value) -> Value {
    serde_json::from_slice(&process_json(&serde_json::to_vec(input).unwrap())).unwrap()
}

#[test]
fn ready_android_prefer_on_device_is_official_hybrid_with_two_attempts() {
    let r = run(&android_text(true, 2));
    assert_eq!(r["result"]["status"], "ready", "{r}");
    assert_eq!(r["result"]["route"], "official_hybrid");
    assert_eq!(r["result"]["mode"], "prefer_on_device");
    assert_eq!(r["result"]["reservedAttempts"], 2);
    assert_eq!(r["result"]["reservedCloudAttempts"], 1);
    // The SDK may dispatch locally and then fall back to the cloud: a one-attempt bound is refused.
    let r = run(&android_text(true, 1));
    assert_ne!(r["result"]["status"], "ready", "{r}");
    assert_eq!(r["result"]["reason"], "dispatch_bound_unverified", "{r}");
}

#[test]
fn unready_android_prefer_on_device_narrows_to_one_cloud_attempt() {
    let r = run(&android_text(false, 2));
    assert_eq!(r["result"]["status"], "ready", "{r}");
    assert_eq!(r["result"]["route"], "cloud_only");
    assert_eq!(r["result"]["mode"], "only_in_cloud");
    assert_eq!(r["result"]["reservedAttempts"], 1);
    assert_eq!(r["result"]["reservedCloudAttempts"], 1);
}
