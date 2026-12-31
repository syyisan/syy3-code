#!/usr/bin/env bash
# 実機（arm64 の iOS）向けの Release 版が、証明書なしで通るかを見る。署名は後で付ける前提。
set -euo pipefail
root=$PWD app=$1
mkdir -p "$root/out"
cd "upstream/apps/$app"
common=(-configuration Release -destination "generic/platform=iOS" -derivedDataPath "$RUNNER_TEMP/derived")
build() { xcodebuild "$@" "${common[@]}" build > "$root/out/xcodebuild.log" 2>&1 || { grep -n -E 'error:|BUILD FAILED' "$root/out/xcodebuild.log" | head -60; tail -60 "$root/out/xcodebuild.log"; exit 1; }; }
if [ "$app" = mobile ]; then
  # 無料の署名（Personal Team）向けの、機能を減らした形。
  export APP_VARIANT=production EXPO_NO_GIT_STATUS=1 T3CODE_MOBILE_UPDATES_ENABLED=0
  export T3CODE_IOS_PERSONAL_TEAM=1 T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID=com.example.syy3code.mobile
  vp exec expo prebuild --clean --platform ios --no-install
  cd ios && pod install
  build -workspace T3Code.xcworkspace -scheme T3Code CODE_SIGNING_ALLOWED=NO
else
  vp run prepare:native
  build -project ios/ReactNitro.xcodeproj -scheme ReactNitro CODE_SIGN_STYLE=Manual CODE_SIGN_IDENTITY=- \
    PROVISIONING_PROFILE_SPECIFIER= PROVISIONING_PROFILE_REQUIRED=NO AD_HOC_CODE_SIGNING_ALLOWED=YES CODE_SIGNING_REQUIRED=NO
fi
built=$(ls -d "$RUNNER_TEMP"/derived/Build/Products/Release-iphoneos/*.app | head -1)
{ du -sh "$built"; lipo -info "$built/$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$built/Info.plist")"
  /usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$built/Info.plist"; ls "$built/PlugIns" 2>/dev/null || echo "no extensions"; } | tee -a "$GITHUB_STEP_SUMMARY"
gzip -f "$root/out/xcodebuild.log"
