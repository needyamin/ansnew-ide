// cli/BuildAndroid.mt
// Generates a complete Android Studio / Gradle project using WebViewAssetLoader.

import "Fs" as fs;
import "Manifest" as man;
import "Exec" as ex;
import "BuildWeb" as b_web;

public fn build(
    appdir: string,
    outdir: string,
    flat: string,
    client_js: string,
    release: bool = false
) -> int {
    fs.ensure_dir(outdir);
    fs.setup_import_path_for(appdir);
    let name = man.app_name_of(appdir);
    let bundle_id = man.app_bundle_id_of(appdir);
    if not man.is_valid_bundle_id(bundle_id) {
        println("error: invalid bundleID '" + bundle_id + "' in studio.json (must be reverse-DNS)");
        return 1;
    }
    if b_web.verify_flat_bundle(flat, outdir) != 0 {
        return 1;
    }
    let app_ver = man.app_version_of(appdir);
    let ver_code = man.app_version_code_of(appdir);
    let pkg_name = fs.sanitize_android_pkg(bundle_id);
    let pkg_dir = pkg_name.replace(".", "/");

    let mode_lbl = if release {
        "release"
    } else {
        "debug"
    };
    println("building android project (" + mode_lbl + ") -> " + outdir + "/AndroidApp");
    let rt_assets = ex.wasm_runtime_assets(outdir + "/_runtime");
    if rt_assets == "" {
        return 1;
    }

    let proj = outdir + "/AndroidApp";
    let app_dir = proj + "/app";
    let main_dir = app_dir + "/src/main";
    let java_dir = main_dir + "/java/" + pkg_dir;
    let test_java_dir = app_dir + "/src/test/java/" + pkg_dir;
    let assets_dir = main_dir + "/assets";
    fs.ensure_dir(proj);
    fs.ensure_dir(app_dir);
    fs.ensure_dir(app_dir + "/src");
    fs.ensure_dir(app_dir + "/src/test");
    fs.ensure_dir(main_dir);
    fs.ensure_dir(java_dir);
    fs.ensure_dir(test_java_dir);
    fs.ensure_dir(assets_dir);

    if b_web.copy_wasm_assets(rt_assets, assets_dir) != 0 {
        return 1;
    }
    if not fs.copy_app_assets(appdir, assets_dir) {
        return 1;
    }

    if not fs.write_checked(assets_dir + "/app.mt", flat) {
        return 1;
    }
    if b_web.fill_host_page(appdir, assets_dir, client_js, release) != 0 {
        return 1;
    }

    let res_dir = main_dir + "/res";
    let xml_dir = res_dir + "/xml";
    let wrapper_dir = proj + "/gradle/wrapper";
    fs.ensure_dir(res_dir);
    fs.ensure_dir(xml_dir);
    fs.ensure_dir(proj + "/gradle");
    fs.ensure_dir(wrapper_dir);

    let icon_attr = "";
    let icon_src = man.app_icon_of(appdir);
    if icon_src != "" {
        let ext = fs.file_ext(icon_src);
        if ext == "png" or ext == "jpg" or ext == "jpeg" or ext == "webp" {
            let draw_dir = res_dir + "/drawable";
            fs.ensure_dir(draw_dir);
            if copy_file(icon_src, draw_dir + "/ic_launcher." + ext).is_ok() {
                icon_attr = "\n        android:icon=\"@drawable/ic_launcher\"";
            }
        }
    }

    let cleartext_str = if man.android_cleartext_of(appdir) {
        "true"
    } else {
        "false"
    };
    let domains = man.android_cleartext_domains_of(appdir);
    let domains_xml = "";
    if domains.len() > 0 {
        domains_xml = "\n    <domain-config cleartextTrafficPermitted=\"true\">";
        for d in domains {
            domains_xml += "\n        <domain includeSubdomains=\"false\">" + fs.html_escape(string(d)) + "</domain>";
        }
        domains_xml += "\n    </domain-config>";
    }

    let schemes = man.app_url_schemes_of(appdir);
    let deep_link_xml = "";
    if schemes.len() > 0 {
        deep_link_xml = "\n            <intent-filter>\n                <action android:name=\"android.intent.action.VIEW\" />\n                <category android:name=\"android.intent.category.DEFAULT\" />\n                <category android:name=\"android.intent.category.BROWSABLE\" />";
        for sc in schemes {
            deep_link_xml += "\n                <data android:scheme=\"" + fs.html_escape(string(sc)) + "\" />";
        }
        deep_link_xml += "\n            </intent-filter>";
    }

    let vars = {
        "APP_NAME": name,
        "APP_NAME_KOTLIN": fs.kotlin_str_escape(name),
        "APP_NAME_XML": fs.html_escape(name),
        "BUNDLE_ID": bundle_id,
        "BUNDLE_ID_KOTLIN": fs.kotlin_str_escape(bundle_id),
        "BUNDLE_ID_XML": fs.html_escape(bundle_id),
        "PACKAGE_NAME": pkg_name,
        "APP_VERSION": app_ver,
        "APP_VERSION_KOTLIN": fs.kotlin_str_escape(app_ver),
        "VERSION_CODE": ver_code,
        "ANDROID_MIN_SDK": man.android_min_sdk_of(appdir),
        "ANDROID_TARGET_SDK": man.android_target_sdk_of(appdir),
        "ANDROID_COMPILE_SDK": man.android_compile_sdk_of(appdir),
        "ANDROID_CLEARTEXT": cleartext_str,
        "ANDROID_CLEARTEXT_DOMAINS_XML": domains_xml,
        "ANDROID_DEEP_LINK_INTENT_FILTERS": deep_link_xml,
        "APP_ICON_ATTR": icon_attr,
    };

    let t_settings = fs.render_template("targets/android/settings.gradle.kts.tmpl", vars);
    let t_root_gradle = fs.render_template("targets/android/build.gradle.kts.tmpl", vars);
    let t_props = fs.render_template("targets/android/gradle.properties.tmpl", vars);
    let t_app_gradle = fs.render_template("targets/android/app.build.gradle.kts.tmpl", vars);
    let t_proguard = fs.render_template("targets/android/proguard-rules.pro.tmpl", vars);
    let t_manifest = fs.render_template("targets/android/AndroidManifest.xml.tmpl", vars);
    let t_netsec = fs.render_template("targets/android/network_security_config.xml.tmpl", vars);
    let t_file_paths = fs.render_template("targets/android/file_paths.xml.tmpl", vars);
    let t_activity = fs.render_template("targets/android/MainActivity.kt.tmpl", vars);
    let t_activity_test = fs.render_template("targets/android/MainActivityTest.kt.tmpl", vars);
    let t_wrap_props = fs.render_template("targets/android/gradle-wrapper.properties.tmpl", vars);
    let t_gradlew = fs.render_template("targets/android/gradlew.tmpl", vars);
    // cmd.exe refuses to parse a batch file that uses bare LF line endings, so the
    // .bat payload is normalised to CRLF no matter how the template was checked out.
    let t_gradlew_bat = fs.render_template("targets/android/gradlew.bat.tmpl", vars)
    .replace("\r\n", "\n")
    .replace("\n", "\r\n");
    let t_readme = fs.render_template("targets/android/README.md.tmpl", vars);
    if t_settings == "" or t_root_gradle == "" or t_props == "" or t_app_gradle == "" or t_proguard == "" or t_manifest == "" or t_netsec == "" or t_file_paths == "" or t_activity == "" or t_activity_test == "" or t_wrap_props == "" or t_gradlew == "" or t_gradlew_bat == "" or t_readme == "" {
        return 1;
    }

    if not fs.write_checked(proj + "/settings.gradle.kts", t_settings) {
        return 1;
    }
    if not fs.write_checked(proj + "/build.gradle.kts", t_root_gradle) {
        return 1;
    }
    if not fs.write_checked(proj + "/gradle.properties", t_props) {
        return 1;
    }
    if not fs.write_checked(wrapper_dir + "/gradle-wrapper.properties", t_wrap_props) {
        return 1;
    }
    if not fs.write_checked(proj + "/gradlew", t_gradlew) {
        return 1;
    }
    // `./gradlew` must be executable on POSIX; Windows has no execute bit.
    if not fs.is_windows() {
        let _chmod = exec_capture("chmod", ["+x", proj + "/gradlew"], null);
    }
    if not fs.write_checked(proj + "/gradlew.bat", t_gradlew_bat) {
        return 1;
    }
    if not fs.write_checked(proj + "/README.md", t_readme) {
        return 1;
    }
    if not fs.write_checked(app_dir + "/build.gradle.kts", t_app_gradle) {
        return 1;
    }
    if not fs.write_checked(app_dir + "/proguard-rules.pro", t_proguard) {
        return 1;
    }
    if not fs.write_checked(main_dir + "/AndroidManifest.xml", t_manifest) {
        return 1;
    }
    if not fs.write_checked(xml_dir + "/network_security_config.xml", t_netsec) {
        return 1;
    }
    if not fs.write_checked(xml_dir + "/file_paths.xml", t_file_paths) {
        return 1;
    }
    if not fs.write_checked(java_dir + "/MainActivity.kt", t_activity) {
        return 1;
    }
    if not fs.write_checked(test_java_dir + "/MainActivityTest.kt", t_activity_test) {
        return 1;
    }
    if not man.emit_sbom(appdir, proj, "android", release) {
        return 1;
    }

    println("done: android project in " + proj);
    println("  package: " + pkg_name + "   applicationId: " + bundle_id + "   label: " + name);
    if release {
        println(
            "  next (release AAB): set STUDIO_ANDROID_KEYSTORE* env vars, then run: ./gradlew bundleRelease"
        );
    } else {
        println(
            "  next: open in Android Studio, or run: ./gradlew assembleDebug (requires Android SDK)"
        );
    }
    return 0;
}
