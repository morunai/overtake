import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isLocalUrl } from '../../shared/local-url.ts';

test('local URLs: file: and the forms that wrap a local file are local', () => {
  for (const url of [
    'file:///etc/passwd', 'FILE:///tmp/a.txt', ' \tfile:///tmp/a', 'fi\nle:///tmp/a', 'file://localhost/tmp/a', 'file:',
    'view-source:file:///tmp/a', 'VIEW-SOURCE: view-source:file:///tmp/a', 'filesystem:file:///temporary/a', 'blob:file:///0b1c',
    'externalfile:drivefs-abc/root/a.txt', 'content://media/external/a',
  ]) assert.equal(isLocalUrl(url), true, url);
});

test('local URLs: web pages, about:blank, data: and site file systems are not', () => {
  for (const url of [
    'http://127.0.0.1/file:///tmp', 'https://example.com/?u=file:///tmp', 'about:blank', 'data:text/html,file:', 'view-source:https://example.com/',
    'filesystem:https://example.com/temporary/a', 'blob:https://example.com/0b1c', 'chrome://newtab/', 'javascript:location="file:///tmp"', '',
    undefined, null, 42,
  ]) assert.equal(isLocalUrl(url), false, String(url));
});
