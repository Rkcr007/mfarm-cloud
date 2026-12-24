/**
 * E4.5: an exploration's setup, as sent and as kept (`ai/setup.ts`). Pure: the runner applies it.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SETUP_MAX_FILE_BYTES, setupJson, setupOf, setupWords } from '../src/ai/setup.ts';

const b64 = (s: string) => Buffer.from(s).toString('base64');

test('a setup is checked as sent: Android permission names, a URL with a scheme, plain file names', () => {
  const s = setupOf({ permissions: ['android.permission.CAMERA', 'android.permission.CAMERA'], deepLink: 'pantry://item/4',
    files: [{ name: 'list.csv', data: b64('milk,eggs') }] });
  assert.deepEqual(s.permissions, ['android.permission.CAMERA'], 'once each');
  assert.equal(s.files[0]!.sizeBytes, 9);
  for (const [body, words] of [
    [{ permissions: ['CAMERA'] }, /not an Android permission/],
    [{ permissions: ['android.permission.camera; rm -rf'] }, /not an Android permission/],
    [{ deepLink: 'javascript://x' }, /not a URL/],
    [{ deepLink: 'file:///sdcard/x' }, /not a URL/],
    [{ deepLink: 'https://a b' }, /not a URL/],
    [{ files: [{ name: '../x', data: 'YQ==' }] }, /plain file name/],
    [{ files: [{ name: 'a/b', data: 'YQ==' }] }, /plain file name/],
    [{ files: [{ name: 'a', data: 'not base64!' }] }, /not base64/],
    [{ files: [{ name: 'a', data: 'YQ==' }, { name: 'a', data: 'YQ==' }] }, /same name/],
    [{ files: [{ name: 'big', data: Buffer.alloc(SETUP_MAX_FILE_BYTES + 1).toString('base64') }] }, /at most/],
    [{}, /empty/],
  ] as const) {
    assert.throws(() => setupOf(body as never), (e: Error) => words.test(e.message), JSON.stringify(body).slice(0, 80));
  }
});

test('what anyone reading the run sees: never a file\'s bytes', () => {
  const s = setupOf({ test: '00000000-0000-4000-8000-000000000001', files: [{ name: 'a.txt', data: b64('secret-ish') }] });
  const shown = setupJson(s)!;
  assert.deepEqual(shown.files, [{ name: 'a.txt', sizeBytes: 10 }]);
  assert.equal(JSON.stringify(shown).includes(b64('secret-ish')), false);
  assert.equal(setupJson(null), null);
  assert.equal(setupWords.permissions(['android.permission.CAMERA', 'android.permission.POST_NOTIFICATIONS']), 'Granted CAMERA, POST_NOTIFICATIONS');
});
