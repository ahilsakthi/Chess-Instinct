// Run against the merged APK. Android dependencies can contribute permissions absent from our manifest.
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';

const [aapt, apk, tag] = process.argv.slice(2);
assert(aapt && apk && tag, 'Expected aapt2, arm64 APK path and release tag');
const match = /^v(\d+)\.(\d{1,3})\.(\d{1,3})$/.exec(tag);
assert(match, 'Expected vMAJOR.MINOR.PATCH');
const code = Number(match[1]) * 1_000_000 + Number(match[2]) * 1000 + Number(match[3]);
const dump = (kind, ...extra) => execFileSync(aapt, ['dump', kind, apk, ...extra], { encoding: 'utf8' });
const badges = dump('badging').replace(/^minSdkVersion:/m, 'sdkVersion:');
const xml = dump('xmltree', '--file', 'AndroidManifest.xml');
assert(badges.includes("package: name='org.grandmasterforge.app' versionCode='" + code + "' versionName='" + tag + "'"));
for (const line of ["sdkVersion:'34'", "targetSdkVersion:'36'", "application-label:'Chess Boy'", "native-code: 'arm64-v8a'"]) {
  assert(badges.split(/\r?\n/).includes(line), 'Wrong APK metadata: ' + line);
}
assert(!badges.includes('application-debuggable'), 'Debug APK');
for (const key of ['allowBackup', 'usesCleartextTraffic']) {
  assert(new RegExp('android:' + key + '[(][^)]+[)]=(false|0x0+)(?:\\s|$)').test(xml), key + ' must be explicitly false');
}
assert(xml.includes('android:networkSecurityConfig'), 'Missing network security config');
const redirect = xml.split(/E: data\b/).slice(1).map(block => block.split(/\n\s*E:/)[0]);
assert(redirect.some(block => ['"org.grandmasterforge.app"', '"oauth"', '"/callback"'].every(value => block.includes(value))), 'Lichess redirect changed');
const permissions = [...dump('permissions').matchAll(/^uses-permission[^:]*: name='([^']+)'/gm)].map(m => m[1]);
const expected = ['INTERNET', 'ACCESS_NETWORK_STATE', 'FOREGROUND_SERVICE', 'FOREGROUND_SERVICE_DATA_SYNC',
  'POST_NOTIFICATIONS', 'WAKE_LOCK', 'REQUEST_INSTALL_PACKAGES', 'RECEIVE_BOOT_COMPLETED'];
assert.deepEqual(permissions.sort(), expected.map(p => 'android.permission.' + p).sort());
console.log('PASS', tag, code, 'arm64, identity, SDK, release mode, redirect, network, backups and eight permissions');
