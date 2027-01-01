#!/bin/zsh
# Builds assets/Vachanam.apk with the Android SDK alone.
set -e
cd ${0:a:h}
SDK=${ANDROID_HOME:-$HOME/Library/Android/sdk}; BT=$SDK/build-tools/36.0.0; JAR=$SDK/platforms/android-36/android.jar
export JAVA_HOME=${JAVA_HOME:-"/Applications/Android Studio.app/Contents/jbr/Contents/Home"}; export PATH="$JAVA_HOME/bin:$PATH"
NAME=$(grep -oE '[0-9]+\.[0-9]+\.[0-9]+' ../src/version.ts); CODE=$(echo $NAME | awk -F. '{print $1*10000+$2*100+$3}')
rm -rf build; mkdir -p build/classes build/gen build/out
(cd .. && bun build src/android/main.ts --target=node --format=esm --external bun:ffi --outfile android/build/out/server.mjs > /dev/null)
python3 -I pack.py build/out; rm build/out/server.mjs
sed "s/__CODE__/$CODE/;s/__NAME__/$NAME/" AndroidManifest.xml > build/AndroidManifest.xml
# TEST=1 makes a copy that can be looked into while it runs. Never publish that one.
OUT=../assets/Vachanam.apk; [ -n "$TEST" ] && { OUT=build/Vachanam-test.apk; sed -i "" 's/android:allowBackup/android:debuggable="true" android:allowBackup/' build/AndroidManifest.xml; }
$BT/aapt2 compile --dir res -o build/res.zip
$BT/aapt2 link -o build/base.apk -I $JAR --manifest build/AndroidManifest.xml --java build/gen build/res.zip
javac -nowarn -Xlint:-options -Xlint:-deprecation --release 11 -cp $JAR -d build/classes build/gen/io/vachanam/tab/R.java src/io/vachanam/tab/*.java 2>&1 | grep -v '^Note' || true
$BT/d8 --release --min-api 26 --lib $JAR --output build $(find build/classes -name '*.class')
cp build/classes.dex build/out/; (cd build/out && zip -q -r -n .zip ../base.apk classes.dex lib assets)
$BT/zipalign -f 4 build/base.apk build/aligned.apk
# The same key every time: Android refuses an update signed by a different one.
KEY=../.apk-key.jks
[ -f $KEY ] || { echo ".apk-key.jks is missing. Copy it from the old computer or the backup. See README.md."; exit 1; }
$BT/apksigner sign --ks $KEY --ks-pass pass:vachanam --out $OUT build/aligned.apk
rm -f $OUT.idsig
$BT/apksigner verify --print-certs $OUT | grep -q 271c6a83817a065ddc802cbd66b56a43bb4af3f241e245e36c705774d790bec0 || { echo ".apk-key.jks is not the one installed copies trust. See README.md."; rm -f $OUT; exit 1; }
ls -la $OUT
