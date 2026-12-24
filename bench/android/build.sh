#!/usr/bin/env bash
# Builds Pantry, MFARM's planted-bug benchmark (ADR-0064 §8), with the Android SDK alone: no Gradle,
# no Kotlin, nothing to download. Runs the same on a laptop and in CI.
#
#   bench/android/build.sh [out-dir]      -> <out-dir>/pantry.apk (default: bench/android/build)
#
# Needs ANDROID_HOME (or ANDROID_SDK_ROOT, or ~/Library/Android/sdk) with build-tools and a platform
# of API 34 or later, and a JDK (11+) on PATH.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
OUT="${1:-$HERE/build}"
SDK="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-$HOME/Library/Android/sdk}}"
VERSION_CODE="${PANTRY_VERSION_CODE:-1}"
VERSION_NAME="${PANTRY_VERSION_NAME:-1.0.0}"

BT="$(ls -d "$SDK"/build-tools/* 2>/dev/null | sort -V | tail -1)"
[ -n "$BT" ] || { echo "no build-tools under $SDK" >&2; exit 1; }
PLATFORM=""
for p in $(ls -d "$SDK"/platforms/android-* 2>/dev/null | sort -V); do
  n="${p##*android-}"; case "$n" in ''|*[!0-9]*) continue;; esac
  [ "$n" -ge 34 ] && PLATFORM="$p"
done
[ -n "$PLATFORM" ] || { echo "no platform of API 34 or later under $SDK/platforms" >&2; exit 1; }
JAR="$PLATFORM/android.jar"
echo "build-tools $(basename "$BT"), platform $(basename "$PLATFORM")"

rm -rf "$OUT/tmp" && mkdir -p "$OUT/tmp/gen" "$OUT/tmp/classes" "$OUT/tmp/dex"
"$BT/aapt2" compile --dir "$HERE/res" -o "$OUT/tmp/res.zip"
"$BT/aapt2" link -I "$JAR" --manifest "$HERE/AndroidManifest.xml" -o "$OUT/tmp/base.apk" \
  --java "$OUT/tmp/gen" "$OUT/tmp/res.zip" \
  --min-sdk-version 29 --target-sdk-version 34 \
  --version-code "$VERSION_CODE" --version-name "$VERSION_NAME" 2> "$OUT/tmp/aapt2.log" || { cat "$OUT/tmp/aapt2.log" >&2; exit 1; }
# Strings left untranslated on purpose (B06) are aapt2's warnings, not errors.
grep -v "has a default value\|has no translation\|^$" "$OUT/tmp/aapt2.log" >&2 || true

javac --release 11 -nowarn -encoding UTF-8 -classpath "$JAR" -d "$OUT/tmp/classes" \
  $(find "$HERE/src" "$OUT/tmp/gen" -name '*.java')
"$BT/d8" --min-api 29 --lib "$JAR" --output "$OUT/tmp/dex" $(find "$OUT/tmp/classes" -name '*.class')

cp "$OUT/tmp/base.apk" "$OUT/tmp/unsigned.apk"
(cd "$OUT/tmp/dex" && zip -q "$OUT/tmp/unsigned.apk" classes.dex)
"$BT/zipalign" -f 4 "$OUT/tmp/unsigned.apk" "$OUT/tmp/aligned.apk"

# A throwaway key: the benchmark is public, and nothing trusts its signature.
KS="$OUT/tmp/bench.keystore"
keytool -genkeypair -keystore "$KS" -storepass benchmark -keypass benchmark -alias bench \
  -keyalg RSA -keysize 2048 -validity 3650 -dname "CN=MFARM benchmark" >/dev/null 2>&1
"$BT/apksigner" sign --ks "$KS" --ks-pass pass:benchmark --key-pass pass:benchmark --out "$OUT/pantry.apk" "$OUT/tmp/aligned.apk"
"$BT/apksigner" verify "$OUT/pantry.apk"
rm -rf "$OUT/tmp"
echo "built $OUT/pantry.apk ($(wc -c < "$OUT/pantry.apk" | tr -d ' ') bytes, versionCode $VERSION_CODE)"
