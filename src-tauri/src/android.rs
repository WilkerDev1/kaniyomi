//! Android-only JNI helpers (compiled for `target_os = "android"`, and type-checked by desktop
//! `cargo test` builds so the Android code can never silently rot).
//!
//! * [`open_url`] — `ACTION_VIEW` intent for `http(s)` / `mailto` links (replaces the desktop
//!   `open` crate, which does not support Android).
//! * [`launch_apk_installer`] — hands a downloaded `.apk` to Android's package installer via an
//!   `androidx.core.content.FileProvider` `content://` URI (`file://` URIs are rejected since
//!   API 24).
//!
//! Requirements in the generated Android project (`src-tauri/gen/android`, created by
//! `tauri android init`):
//!
//! * `AndroidManifest.xml` must declare
//!   `<uses-permission android:name="android.permission.REQUEST_INSTALL_PACKAGES" />`
//!   (otherwise Android silently refuses to open the installer for an APK).
//! * The Tauri template already registers a `FileProvider` with authority
//!   `${applicationId}.fileprovider` whose `@xml/file_paths` include `<cache-path path="." />`;
//!   the updater stores the APK in the app cache dir so that provider can serve it.
#![cfg_attr(not(target_os = "android"), allow(dead_code))]

use std::path::Path;

use jni::objects::{JClass, JObject, JValue};
use jni::{JNIEnv, JavaVM};

const ACTION_VIEW: &str = "android.intent.action.VIEW";
const ACTION_SEND: &str = "android.intent.action.SEND";
const EXTRA_STREAM: &str = "android.intent.extra.STREAM";
const EXTRA_SUBJECT: &str = "android.intent.extra.SUBJECT";
const APK_MIME: &str = "application/vnd.android.package-archive";
const FLAG_GRANT_READ_URI_PERMISSION: i32 = 0x0000_0001;
const FLAG_ACTIVITY_NEW_TASK: i32 = 0x1000_0000;

/// FileProvider authority registered by the Tauri Android template for `identifier`.
pub fn fileprovider_authority(identifier: &str) -> String {
    format!("{identifier}.fileprovider")
}

/// Runs `f` with a JNI env attached to the current thread and the current Activity/Context.
fn with_activity<T>(f: impl FnOnce(&mut JNIEnv, &JObject) -> jni::errors::Result<T>) -> Result<T, String> {
    let ctx = ndk_context::android_context();
    if ctx.vm().is_null() || ctx.context().is_null() {
        return Err("Android context is not available".into());
    }
    // SAFETY: both pointers come from `ndk_context`, initialised by the Tauri/tao runtime with
    // the process-wide JavaVM and a global reference to the main Activity.
    let vm = unsafe { JavaVM::from_raw(ctx.vm().cast()) }.map_err(|e| format!("JavaVM: {e}"))?;
    let mut env = vm.attach_current_thread().map_err(|e| format!("JNI attach: {e}"))?;
    let activity = unsafe { JObject::from_raw(ctx.context().cast()) };
    let result = f(&mut env, &activity);
    if env.exception_check().unwrap_or(false) {
        let _ = env.exception_describe();
        let _ = env.exception_clear();
    }
    result.map_err(|e| format!("JNI: {e}"))
}

/// `new Intent(ACTION_VIEW)` with `FLAG_ACTIVITY_NEW_TASK | extra_flags`.
fn view_intent<'l>(env: &mut JNIEnv<'l>, extra_flags: i32) -> jni::errors::Result<JObject<'l>> {
    let action = env.new_string(ACTION_VIEW)?;
    let intent = env.new_object("android/content/Intent", "(Ljava/lang/String;)V", &[JValue::Object(&action)])?;
    env.call_method(
        &intent,
        "addFlags",
        "(I)Landroid/content/Intent;",
        &[JValue::Int(FLAG_ACTIVITY_NEW_TASK | extra_flags)],
    )?;
    Ok(intent)
}

/// Opens `url` with the system handler (browser, mail client, …).
pub fn open_url(url: &str) -> Result<(), String> {
    with_activity(|env, activity| {
        let jurl = env.new_string(url)?;
        let uri = env
            .call_static_method(
                "android/net/Uri",
                "parse",
                "(Ljava/lang/String;)Landroid/net/Uri;",
                &[JValue::Object(&jurl)],
            )?
            .l()?;
        let intent = view_intent(env, 0)?;
        env.call_method(
            &intent,
            "setData",
            "(Landroid/net/Uri;)Landroid/content/Intent;",
            &[JValue::Object(&uri)],
        )?;
        env.call_method(activity, "startActivity", "(Landroid/content/Intent;)V", &[JValue::Object(&intent)])?;
        Ok(())
    })
    .map_err(|e| format!("Cannot open URL: {e}"))
}

/// Authority of the FileProvider that the `kaniyomi-android-installer` plugin declares. Its paths
/// include `<cacheDir>/exports/`.
pub fn plugin_fileprovider_authority(identifier: &str) -> String {
    format!("{identifier}.kaniyomi.fileprovider")
}

/// `content://` URI of `path`, served by the FileProvider `authority`.
fn content_uri<'l>(env: &mut JNIEnv<'l>, activity: &JObject, path: &str, authority: &str) -> jni::errors::Result<JObject<'l>> {
    let jpath = env.new_string(path)?;
    let file = env.new_object("java/io/File", "(Ljava/lang/String;)V", &[JValue::Object(&jpath)])?;
    // androidx classes live in the app's class loader, not the system one that `FindClass` uses
    // on natively-attached threads.
    let loader = env.call_method(activity, "getClassLoader", "()Ljava/lang/ClassLoader;", &[])?.l()?;
    let class_name = env.new_string("androidx.core.content.FileProvider")?;
    let provider = env
        .call_method(&loader, "loadClass", "(Ljava/lang/String;)Ljava/lang/Class;", &[JValue::Object(&class_name)])?
        .l()?;
    let provider = JClass::from(provider);
    let jauthority = env.new_string(authority)?;
    env.call_static_method(
        &provider,
        "getUriForFile",
        "(Landroid/content/Context;Ljava/lang/String;Ljava/io/File;)Landroid/net/Uri;",
        &[JValue::Object(activity), JValue::Object(&jauthority), JValue::Object(&file)],
    )?
    .l()
}

/// Opens the share sheet with `file`: the user saves it (Archivos, Drive…) or sends it.
pub fn share_file(file: &Path, authority: &str, mime: &str, title: &str) -> Result<(), String> {
    let path = file.to_string_lossy().into_owned();
    with_activity(|env, activity| {
        let uri = content_uri(env, activity, &path, authority)?;
        let action = env.new_string(ACTION_SEND)?;
        let intent = env.new_object("android/content/Intent", "(Ljava/lang/String;)V", &[JValue::Object(&action)])?;
        let mime = env.new_string(mime)?;
        env.call_method(&intent, "setType", "(Ljava/lang/String;)Landroid/content/Intent;", &[JValue::Object(&mime)])?;
        let stream = env.new_string(EXTRA_STREAM)?;
        env.call_method(
            &intent,
            "putExtra",
            "(Ljava/lang/String;Landroid/os/Parcelable;)Landroid/content/Intent;",
            &[JValue::Object(&stream), JValue::Object(&uri)],
        )?;
        let subject = env.new_string(EXTRA_SUBJECT)?;
        let name = env.new_string(file.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default())?;
        env.call_method(
            &intent,
            "putExtra",
            "(Ljava/lang/String;Ljava/lang/String;)Landroid/content/Intent;",
            &[JValue::Object(&subject), JValue::Object(&name)],
        )?;
        // The chooser passes the read permission on through the ClipData.
        let label = env.new_string("")?;
        let clip = env
            .call_static_method(
                "android/content/ClipData",
                "newRawUri",
                "(Ljava/lang/CharSequence;Landroid/net/Uri;)Landroid/content/ClipData;",
                &[JValue::Object(&label), JValue::Object(&uri)],
            )?
            .l()?;
        env.call_method(&intent, "setClipData", "(Landroid/content/ClipData;)V", &[JValue::Object(&clip)])?;
        env.call_method(&intent, "addFlags", "(I)Landroid/content/Intent;", &[JValue::Int(FLAG_GRANT_READ_URI_PERMISSION)])?;
        let title = env.new_string(title)?;
        let chooser = env
            .call_static_method(
                "android/content/Intent",
                "createChooser",
                "(Landroid/content/Intent;Ljava/lang/CharSequence;)Landroid/content/Intent;",
                &[JValue::Object(&intent), JValue::Object(&title)],
            )?
            .l()?;
        env.call_method(
            &chooser,
            "addFlags",
            "(I)Landroid/content/Intent;",
            &[JValue::Int(FLAG_ACTIVITY_NEW_TASK | FLAG_GRANT_READ_URI_PERMISSION)],
        )?;
        env.call_method(activity, "startActivity", "(Landroid/content/Intent;)V", &[JValue::Object(&chooser)])?;
        Ok(())
    })
    .map_err(|e| format!("Cannot open the share sheet: {e}"))
}

/// Starts Android's package installer for `apk` (served through the app's FileProvider).
pub fn launch_apk_installer(apk: &Path, authority: &str) -> Result<(), String> {
    let apk_path = apk.to_string_lossy().into_owned();
    with_activity(|env, activity| {
        let uri = content_uri(env, activity, &apk_path, authority)?;

        let intent = view_intent(env, FLAG_GRANT_READ_URI_PERMISSION)?;
        let mime = env.new_string(APK_MIME)?;
        env.call_method(
            &intent,
            "setDataAndType",
            "(Landroid/net/Uri;Ljava/lang/String;)Landroid/content/Intent;",
            &[JValue::Object(&uri), JValue::Object(&mime)],
        )?;
        env.call_method(activity, "startActivity", "(Landroid/content/Intent;)V", &[JValue::Object(&intent)])?;
        Ok(())
    })
    .map_err(|e| format!("Cannot launch the Android package installer: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn android_bridge_compiles_and_builds_authority() {
        assert_eq!(fileprovider_authority("com.ishiroart.kaniyomi"), "com.ishiroart.kaniyomi.fileprovider");
        // Type-check the JNI entry points on desktop (they are only *called* on Android).
        let _open: fn(&str) -> Result<(), String> = open_url;
        let _install: fn(&Path, &str) -> Result<(), String> = launch_apk_installer;
        let _share: fn(&Path, &str, &str, &str) -> Result<(), String> = share_file;
        assert_eq!(plugin_fileprovider_authority("com.ishiroart.kaniyomi"), "com.ishiroart.kaniyomi.kaniyomi.fileprovider");
    }
}
