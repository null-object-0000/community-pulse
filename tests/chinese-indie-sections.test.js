const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseSections } = require('../.agents/skills/community-pulse/scripts/capture_chinese_indie_raw');

const date = '2026-12-27';
const section = (day, name) => `### 2026 年 12 月 ${day} 号添加\r\n#### ${name}\r\n* :x: [${name}](https://example.com/)\r\n`;

test('adjacent batches retain all headings and exact original bytes', () => {
  const body = section(27, 'A') + section(27, 'B') + section(27, 'C');
  const parsed = parseSections(body + section(26, 'D'), date, date);
  assert.equal(parsed.totalDatedSectionCount, 4);
  const day = parsed.byDate.get(date);
  assert.equal(day.sectionMarkdown, body);
  assert.equal(day.itemCount, 3);
  assert.equal(day.authorHeadingCount, 3);
});

test('nonadjacent dates and malformed repeated batches still fail', () => {
  const first = section(27, 'A');
  assert.throws(() => parseSections(first + section(26, 'B') + first, date, date), /duplicate/);
  assert.throws(() => parseSections(first + first.replace(':x:', ':unknown:'), date, date), /unrecognized/);
});

test('VibeFriends fallback is limited to HTTPS product uploads', () => {
  const { hotlinkable } = require('../web/shared');
  const url = 'https://assets.vibefriends.com/v1/uploads/products/abc-123/test.webp';
  assert.equal(hotlinkable(url), url);
  const icon = url.replace('.webp', '.ico');
  assert.equal(hotlinkable(icon), icon);
  assert.equal(hotlinkable(icon.replace('products', 'users')), '');
  for (const other of [url.replace('https:', 'http:'), url.replace('products', 'users'), url + '.html', url.replace('.com/', '.com.invalid/')]) {
    assert.equal(hotlinkable(other), '');
  }
});
