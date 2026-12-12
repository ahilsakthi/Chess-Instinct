import { nativeGoogleAuth } from '../../../tools/qa/native-auth';

it('refuses the Android QA account without an explicitly enabled native marker', async () => {
  await expect(nativeGoogleAuth(async () => false)).rejects.toThrow(/opted-in debug APK/);
  await expect(nativeGoogleAuth(async () => { throw new Error('missing native fixture'); })).rejects.toThrow(/opted-in debug APK/);
});

it('supplies only local diagnostic data in the opted-in QA account', async () => {
  const auth = await nativeGoogleAuth(async () => true);
  expect(await auth.restore()).toEqual({ subject: 'chess-boy-android-qa', name: 'QA player' });
  const reply = await auth.request({ method: 'GET', url: 'https://www.googleapis.com/drive/v3/files' });
  expect(reply).toEqual({ status: 503, headers: {}, body: '' });
  await auth.signOut();
  expect(await auth.restore()).toBeNull();
  expect(await auth.signIn()).toEqual({ subject: 'chess-boy-android-qa', name: 'QA player' });
});
