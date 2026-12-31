#!/bin/zsh
# Builds assets/vachanam-tab.apk with the Android SDK alone.
set -e
cd ${0:a:h}
SDK=${ANDROID_HOME:-$HOME/Library/Android/sdk}; BT=$SDK/build-tools/36.0.0; JAR=$SDK/platforms/android-36/android.jar
export JAVA_HOME=${JAVA_HOME:-"/Applications/Android Studio.app/Contents/jbr/Contents/Home"}; export PATH="$JAVA_HOME/bin:$PATH"
rm -rf build; mkdir -p build/classes build/gen
$BT/aapt2 compile --dir res -o build/res.zip
$BT/aapt2 link -o build/base.apk -I $JAR --manifest AndroidManifest.xml --java build/gen build/res.zip
javac -nowarn -Xlint:-options --release 11 -cp $JAR -d build/classes build/gen/io/vachanam/tab/R.java src/io/vachanam/tab/*.java
$BT/d8 --release --min-api 26 --lib $JAR --output build $(find build/classes -name '*.class')
(cd build && zip -q base.apk classes.dex)
$BT/zipalign -f 4 build/base.apk build/aligned.apk
# The same key every time: Android refuses an update signed by a different one.
KEY=../.apk-key.jks
[ -f $KEY ] || (umask 077; keytool -genkeypair -keystore $KEY -storepass vachanam -keypass vachanam -alias tab -keyalg RSA -keysize 2048 -validity 20000 -dname "CN=Vachanam" 2>/dev/null)
$BT/apksigner sign --ks $KEY --ks-pass pass:vachanam --out ../assets/vachanam-tab.apk build/aligned.apk
rm -f ../assets/vachanam-tab.apk.idsig
ls -la ../assets/vachanam-tab.apk
