plugins {
  id("com.android.application")
  id("org.jetbrains.kotlin.android")
  id("com.margelo.nitroui")
}

// CI writes the Firebase config for published builds; without it, push stays off.
if (file("google-services.json").exists()) {
  apply(plugin = "com.google.gms.google-services")
}

android {
  namespace = "com.t3tools.nitrotrial"
  compileSdk = 36
  ndkVersion = "29.0.14206865"
  defaultConfig {
    applicationId = "com.t3tools.nitrotrial"
    minSdk = 26
    targetSdk = 36
    versionCode = providers.gradleProperty("nitroVersionCode").orNull?.toInt() ?: 1
    versionName = providers.gradleProperty("nitroVersionName").orNull ?: "1.0"
  }
  sourceSets["main"].jniLibs.srcDir("../../../mobile/modules/t3-terminal/android/src/main/jniLibs")
  signingConfigs {
    getByName("debug") {
      storeFile = file("debug.keystore")
      storePassword = "android"
      keyAlias = "androiddebugkey"
      keyPassword = "android"
    }
    create("release") {
      storeFile = System.getenv("NITRO_ANDROID_KEYSTORE_PATH")?.takeIf { it.isNotBlank() }?.let { file(it) }
      storePassword = System.getenv("NITRO_ANDROID_KEYSTORE_PASSWORD")
      keyAlias = System.getenv("NITRO_ANDROID_KEY_ALIAS")
      keyPassword = System.getenv("NITRO_ANDROID_KEY_PASSWORD")
    }
  }
  buildTypes {
    getByName("debug") {
      signingConfig = signingConfigs.getByName("debug")
    }
    getByName("release") {
      signingConfig = signingConfigs.getByName("release")
    }
  }
}

// Check the selected packaging tasks, including those reached through aggregate builds.
gradle.taskGraph.whenReady {
  if (hasTask(":app:packageRelease") || hasTask(":app:packageReleaseBundle")) {
    val signing = android.signingConfigs.getByName("release")
    val store = signing.storeFile?.canonicalFile
    val debugStore = android.signingConfigs.getByName("debug").storeFile?.canonicalFile
    if (store == null || store == debugStore || store.name.equals("debug.keystore", ignoreCase = true) ||
        !store.isFile || store.length() == 0L || signing.storePassword.isNullOrBlank() ||
        signing.keyAlias.isNullOrBlank() || signing.keyPassword.isNullOrBlank() ||
        signing.keyAlias?.trim().equals("androiddebugkey", ignoreCase = true)) {
      throw GradleException("Nitro Release requires a nonempty release keystore, a non-debug alias and both passwords.")
    }
  }
}

dependencies {
  val runtime = project(":runtime")
  implementation(runtime)
}
