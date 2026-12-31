#!/usr/bin/env bash
# シミュレーター向けの Release 版（JS を中に入れた版）を、署名の証明書なしでビルドする。
set -euo pipefail
root=$PWD
app=$1
mkdir -p "$root/out"
derived=$RUNNER_TEMP/derived
cd "upstream/apps/$app"
step() { local s=$SECONDS; echo "::group::$1"; shift; "$@"; echo "::endgroup::"; echo "- $1: $((SECONDS - s)) s" | tee -a "$GITHUB_STEP_SUMMARY"; }
common=(-configuration Release -destination "generic/platform=iOS Simulator" -derivedDataPath "$derived" ARCHS=arm64 ONLY_ACTIVE_ARCH=NO)
build() { xcodebuild "$@" "${common[@]}" build > "$root/out/xcodebuild.log" 2>&1 || { grep -n -E 'error:|BUILD FAILED|failed' "$root/out/xcodebuild.log" | head -60; tail -60 "$root/out/xcodebuild.log"; exit 1; }; }
if [ "$app" = mobile ]; then
  export APP_VARIANT=production EXPO_NO_GIT_STATUS=1 T3CODE_MOBILE_UPDATES_ENABLED=0
  step prebuild vp exec expo prebuild --clean --platform ios --no-install
  cd ios
  step pods pod install
  step xcodebuild build -workspace T3Code.xcworkspace -scheme T3Code
else
  step prepare vp run prepare:native
  # ad-hoc の署名を残す。外すと、Keychain を読めなくなる。
  step xcodebuild build -project ios/ReactNitro.xcodeproj -scheme ReactNitro CODE_SIGN_IDENTITY=- CODE_SIGNING_REQUIRED=NO
fi
products=$derived/Build/Products/Release-iphonesimulator
ls "$products" | head -20
built=$(ls -d "$products"/*.app | head -1)
du -sh "$built"
codesign -dv "$built" 2>&1 | tail -8 || true
ditto -c -k --keepParent "$built" "$root/out/app.zip"
gzip -f "$root/out/xcodebuild.log"
