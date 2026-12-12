// Pin the public signing certificate from the installed release, never the APK being built.
const pin = process.env.EXPECTED_CERT_SHA256 ?? '';
const actual = process.argv[2];
if (!/^(?:[a-f0-9]{64}|(?:[a-f0-9]{2}:){31}[a-f0-9]{2})$/i.test(pin)) {
  console.error('::error::Set ANDROID_CERT_SHA256 to the complete SHA-256 certificate fingerprint from the original signed v1.0.16 APK.');
  process.exitCode = 1;
} else if (actual !== '--preflight' && (!actual || actual.toLowerCase() !== pin.replaceAll(':', '').toLowerCase())) {
  console.error('::error::Signing certificate does not match the original release. Do not replace the original signing key.');
  process.exitCode = 1;
}
