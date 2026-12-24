import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isBlankUrl, isExtensionUrl, isLocalUrl, refusedPageUrl } from '../../shared/local-url.ts';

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

test('navigation refuses local files and javascript: URLs, however they are written', () => {
  for (const url of ['javascript:alert(1)', 'JavaScript:void 0', ' \tjavascript:1', 'java\nscript:1', 'view-source:javascript:1']) assert.match(refusedPageUrl(url) ?? '', /browser_evaluate/, url);
  assert.ok(refusedPageUrl('file:///tmp/a'));
  for (const url of ['https://example.com/javascript:1', 'https://example.com/?u=javascript:1', 'about:blank', 'data:text/html,javascript:1', undefined]) assert.equal(refusedPageUrl(url), null, String(url));
});

test('pages of extensions: refused for agents however they are written, and the extension knows its own', () => {
  const id = 'abcdefghijklmnopabcdefghijklmnop';
  for (const url of [`chrome-extension://${id}/overview.html`, ` CHROME-extension:\\\\${id.toUpperCase()}/x`, `chrome-exten\nsion:${id}`, `view-source:chrome-extension://${id}/x`, `blob:chrome-extension://${id}/0b1c`, `filesystem:chrome-extension://${id}/temporary/a`]) {
    assert.match(refusedPageUrl(url) ?? '', /extensions/, url);
    assert.ok(isExtensionUrl(url, id), url);
    assert.ok(!isExtensionUrl(url, 'ponmlkjihgfedcbaponmlkjihgfedcba'), url);
  }
  for (const url of [`https://example.com/chrome-extension://${id}/`, 'chrome://extensions', undefined]) assert.ok(!isExtensionUrl(url) && refusedPageUrl(url) === null, String(url));
});

test('blank pages: about:blank with a query or fragment, no other about: page', () => {
  for (const url of ['about:blank', 'About:blank', ' about:blank', 'about:blank#x', 'about:blank?x']) {
    assert.equal(isBlankUrl(url), true, url);
    assert.equal(refusedPageUrl(url), null, url);
  }
  for (const url of ['ABOUT:BLANK', 'about:BLANK', 'about:blankx', 'about:version', 'about:srcdoc', 'view-source:about:blank']) {
    assert.equal(isBlankUrl(url), false, url);
    assert.match(refusedPageUrl(url)!, /only about:blank/, url);
  }
  for (const url of ['https://example.com/about:blank', '', undefined, 7]) assert.equal(isBlankUrl(url), false, String(url));
});
