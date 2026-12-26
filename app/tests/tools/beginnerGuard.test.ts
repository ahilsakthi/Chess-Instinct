import { fileURLToPath, pathToFileURL } from 'node:url';

let guard: { analyseSource(path: string, code: string): string[]; analyseText(path: string, code: string): string[] };
beforeAll(async () => { guard = await import(/* @vite-ignore */ pathToFileURL(fileURLToPath(new URL('../../../tools/check_forbidden.mjs', import.meta.url))).href); });

it('allows only the explicit R21 casual action at its four owned integration boundaries', () => {
  for (const path of ['app/src/services/casualPlay.ts', 'app/src/integration/realServices.ts', 'app/src/ui/services.ts', 'app/src/screens/Play/LiveGame.tsx']) {
    expect(guard.analyseSource(path, 'const service = { takeBack() {} }; service.takeBack();')).toEqual([]);
    expect(guard.analyseSource(path, 'service.undo();').join()).toMatch(/takeback/);
  }
  expect(guard.analyseSource('app/src/services/gameService.ts', 'service.takeBack();').join()).toMatch(/takeback/);
});

it('permits the approved narrow Google services without opening arbitrary Google APIs', () => {
  for (const url of ['https://www.googleapis.com/drive/v3/files', 'https://www.googleapis.com/upload/drive/v3/files/id', 'https://www.googleapis.com/oauth2/v3/certs'])
    expect(guard.analyseSource('app/src/services/googleCloud.ts', `const url = '${url}';`)).toEqual([]);
  expect(guard.analyseSource('app/src/services/googleCloud.ts', "const url = 'https://sheets.googleapis.com/v4/spreadsheets/id:batchUpdate';").join()).toMatch(/non-allowlisted/);
  expect(guard.analyseSource('app/src/services/googleCloud.ts', "const url = 'https://www.googleapis.com/gmail/v1/users/me';").join()).toMatch(/non-allowlisted/);
});
