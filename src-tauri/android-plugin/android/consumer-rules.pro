# Tauri resolves plugin classes and @Command methods reflectively.
-keep class com.ishiroart.kaniyomi.installer.** { *; }

# --- Aniyomi / Mihon extension APKs -------------------------------------------------------------
# They are loaded at runtime and call these classes by name, so R8 sees no use of them. Nothing here
# may be removed, renamed or optimized (e.g. made final): extensions also extend these classes.

# The shim: the API that extensions are compiled against.
-keep class eu.kanade.tachiyomi.** { *; }
-keep class mihon.core.common.extensions.** { *; }
-keep class tachiyomi.core.common.util.lang.** { *; }
-keep class uy.kohesive.injekt.** { *; }

# Libraries that extensions do not bundle because the app provides them.
-keep class androidx.preference.** { public protected *; }
-keep class app.cash.quickjs.** { *; }
-keep class com.squareup.zstd.** { *; }
-keep class fi.iki.elonen.** { public protected *; }
-keep class kotlin.** { public protected *; }
-keep class kotlinx.coroutines.** { public protected *; }
-keep class kotlinx.serialization.** { *; }
-keep class okhttp3.** { public protected *; }
-keep class okio.** { public protected *; }
-keep class org.brotli.dec.** { public protected *; }
-keep class org.jsoup.** { public protected *; }
-keep class rx.** { public protected *; }

# Injekt reads the requested type from the generic superclass of an anonymous class, and
# kotlinx.serialization looks up companions and annotations.
-keepattributes Signature, InnerClasses, EnclosingMethod, *Annotation*
-keep class * extends uy.kohesive.injekt.api.FullTypeReference

# RxJava 1 finds these fields by name with Unsafe.
-keepclassmembers class rx.internal.util.unsafe.*ArrayQueue*Field* {
    long producerIndex;
    long consumerIndex;
}
-keepclassmembers class rx.internal.util.unsafe.BaseLinkedQueueProducerNodeRef {
    rx.internal.util.atomic.LinkedQueueNode producerNode;
}
-keepclassmembers class rx.internal.util.unsafe.BaseLinkedQueueConsumerNodeRef {
    rx.internal.util.atomic.LinkedQueueNode consumerNode;
}

# Compiler markers that do nothing. R8 leaves them in the standalone copies of inline functions, and
# ART rejects the class if one is inside a monitor block without a catch-all.
-assumenosideeffects class kotlin.jvm.internal.InlineMarker {
    public static void finallyStart(int);
    public static void finallyEnd(int);
    public static void mark(int);
    public static void mark(java.lang.String);
}

# Optional or compile-only dependencies of the libraries above.
-dontwarn sun.misc.**
-dontwarn org.jspecify.annotations.**
-dontwarn org.bouncycastle.**
-dontwarn org.conscrypt.**
-dontwarn org.openjsse.**
