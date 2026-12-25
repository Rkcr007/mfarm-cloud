/**
 * ADR-0080: the parsers that turn a native runner's output into tests, and the argv that starts it.
 * The fixtures are the shapes AndroidJUnitRunner and Maestro actually print.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { instrumentArgs, parseInstrumentation, parseJUnitXml, parseNativeTestRequest } from '@mfarm/protocol';
import { runnerFrom } from '../src/native-runner.ts';

const block = (cls: string, name: string, code: number, extra = '') =>
  `INSTRUMENTATION_STATUS: class=${cls}\nINSTRUMENTATION_STATUS: current=1\nINSTRUMENTATION_STATUS: id=AndroidJUnitRunner\n`
  + `INSTRUMENTATION_STATUS: numtests=3\n${extra}INSTRUMENTATION_STATUS: stream=\nINSTRUMENTATION_STATUS: test=${name}\n`
  + `INSTRUMENTATION_STATUS_CODE: ${code}\n`;

const RUN = [
  block('com.acme.LoginTest', 'signsIn', 1), block('com.acme.LoginTest', 'signsIn', 0),
  block('com.acme.LoginTest', 'rejectsBadPin', 1),
  block('com.acme.LoginTest', 'rejectsBadPin', -2,
    'INSTRUMENTATION_STATUS: stack=java.lang.AssertionError: expected:<Wrong PIN> but was:<Welcome>\n\tat org.junit.Assert.fail(Assert.java:89)\n\tat com.acme.LoginTest.rejectsBadPin(LoginTest.java:42)\n'),
  block('com.acme.CartTest', 'emptiesCart', 1), block('com.acme.CartTest', 'emptiesCart', -3),
  'INSTRUMENTATION_RESULT: stream=\nTime: 3.21\n\nFAILURES!!!\nTests run: 2,  Failures: 1\n\nINSTRUMENTATION_CODE: -1\n',
].join('');

test('am instrument -r output becomes one result per test, with the stack on a failure', () => {
  const r = parseInstrumentation(RUN);
  assert.equal(r.runError, undefined);
  assert.deepEqual(r.tests.map((t) => [t.name, t.status]), [
    ['com.acme.LoginTest#signsIn', 'passed'],
    ['com.acme.LoginTest#rejectsBadPin', 'failed'],
    ['com.acme.CartTest#emptiesCart', 'skipped'],
  ]);
  assert.match(r.tests[1]!.failure!, /expected:<Wrong PIN> but was:<Welcome>\n\tat org\.junit\.Assert\.fail/);
});

test('a process crash fails the test it was in, and the run says why', () => {
  const crashed = `${block('com.acme.LoginTest', 'signsIn', 1)}INSTRUMENTATION_RESULT: shortMsg=Process crashed.\nINSTRUMENTATION_CODE: 0\n`;
  const r = parseInstrumentation(crashed);
  assert.deepEqual(r.tests.map((t) => [t.name, t.status]), [['com.acme.LoginTest#signsIn', 'failed']]);
  assert.match(r.tests[0]!.failure!, /the test process died: Process crashed\./);
  assert.match(r.runError!, /crashed: Process crashed\./);
});

test('no runner, no tests: the run itself failed, in the words am instrument used', () => {
  const r = parseInstrumentation('INSTRUMENTATION_FAILED: com.acme.test/androidx.test.runner.AndroidJUnitRunner\n');
  assert.deepEqual(r.tests, []);
  assert.match(r.runError!, /com\.acme\.test\/androidx\.test\.runner\.AndroidJUnitRunner/);
  // What Android 17 printed on the lab for a runner that is not installed: a status with no test in
  // it, then the exception. It is the run's error, never a test called "?#?".
  const lab = 'INSTRUMENTATION_STATUS: Error=Unable to find instrumentation info for: ComponentInfo{dev.mfarm.nosuch.test/androidx.test.runner.AndroidJUnitRunner}\n'
    + 'INSTRUMENTATION_STATUS: id=ActivityManagerService\nINSTRUMENTATION_STATUS_CODE: -1\n'
    + 'onError: commandError=true message=INSTRUMENTATION_FAILED: dev.mfarm.nosuch.test/androidx.test.runner.AndroidJUnitRunner\n'
    + 'android.util.AndroidException: INSTRUMENTATION_FAILED: dev.mfarm.nosuch.test/androidx.test.runner.AndroidJUnitRunner\n\tat com.android.commands.am.Instrument.run(Instrument.java:549)\n';
  const fromLab = parseInstrumentation(lab);
  assert.deepEqual(fromLab.tests, []);
  assert.match(fromLab.runError!, /Unable to find instrumentation info/);
  assert.match(parseInstrumentation('').runError!, /without a result/);
});

test('the argv shards with the runner\'s own arguments and filters by class', () => {
  assert.deepEqual(
    instrumentArgs({ framework: 'espresso', timeoutSeconds: 60, numShards: 3, shardIndex: 1, classes: ['com.acme.LoginTest', 'com.acme.CartTest#emptiesCart'] },
      'com.acme.test', 'androidx.test.runner.AndroidJUnitRunner'),
    ['-w', '-r', '-e', 'numShards', '3', '-e', 'shardIndex', '1', '-e', 'class', 'com.acme.LoginTest,com.acme.CartTest#emptiesCart',
      'com.acme.test/androidx.test.runner.AndroidJUnitRunner']);
});

test('the runner a test APK declares is read from pm list instrumentation', () => {
  const listing = 'instrumentation:com.other.test/androidx.test.runner.AndroidJUnitRunner (target=com.other)\n'
    + 'instrumentation:com.acme.test/androidx.test.runner.AndroidJUnitRunner (target=com.acme)\n';
  assert.equal(runnerFrom(listing, 'com.acme.test'), 'androidx.test.runner.AndroidJUnitRunner');
  assert.equal(runnerFrom('instrumentation:com.acme.test/.Runner (target=com.acme)', 'com.acme.test'), 'com.acme.test.Runner');
  assert.equal(runnerFrom(listing, 'com.missing.test'), undefined);
});

test('a Maestro JUnit report: a passing flow, a failing one with its message, times in ms', () => {
  const xml = `<?xml version='1.0' encoding='UTF-8'?>
<testsuites><testsuite name="Test Suite" device="emulator-5554" tests="2" failures="1" time="21">
  <testcase id="login" name="login" classname="login" time="12.5" status="SUCCESS"/>
  <testcase id="checkout" name="checkout" classname="checkout" time="8.25" status="ERROR">
    <failure>Element not found: Text matching regex: Pay &amp; finish</failure>
  </testcase>
</testsuite></testsuites>`;
  assert.deepEqual(parseJUnitXml(xml), [
    { name: 'login', status: 'passed', durationMs: 12500 },
    { name: 'checkout', status: 'failed', failure: 'Element not found: Text matching regex: Pay & finish', durationMs: 8250 },
  ]);
});

test('a request is validated before anything reaches a device: names, shards, sizes', () => {
  const id = '11111111-2222-3333-4444-555555555555';
  assert.deepEqual(parseNativeTestRequest({ framework: 'espresso', testAppId: id, numShards: 2, shardIndex: 1 }),
    { framework: 'espresso', testAppId: id, timeoutSeconds: 1800, numShards: 2, shardIndex: 1 });
  const bad = (b: unknown) => assert.throws(() => parseNativeTestRequest(b));
  bad({ framework: 'espresso' });
  bad({ framework: 'espresso', testAppId: id, numShards: 2 });
  bad({ framework: 'espresso', testAppId: id, numShards: 2, shardIndex: 2 });
  bad({ framework: 'espresso', testAppId: id, classes: ['com.acme.X; rm -rf /'] });
  bad({ framework: 'espresso', testAppId: id, runner: 'a b' });
  bad({ framework: 'maestro', flow: '' });
  bad({ framework: 'maestro', flow: 'x'.repeat(256 * 1024 + 1) });
  bad({ framework: 'maestro', flow: 'appId: x', testAppId: id });
  bad({ framework: 'xctest' });
  bad({ framework: 'maestro', flow: 'appId: x', extra: 1 });
  assert.equal(parseNativeTestRequest({ framework: 'maestro', flow: 'appId: com.acme\n---\n- launchApp\n', timeoutSeconds: 60 }).framework, 'maestro');
});
