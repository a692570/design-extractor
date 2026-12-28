// Page SVGs must never reach the report as live markup.
//
// Run: node test/html-report.test.mjs

import assert from 'node:assert/strict';
import { generateHtmlReport } from '../lib/generate-html-report.js';

const evil = '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" onload="alert(1)"><script>alert(2)</script></svg>';

const html = generateHtmlReport({
  meta: { hostname: 'example.com', url: 'https://example.com', timestamp: '2026-01-01T00:00:00Z' },
  cssVars: {},
  classified: {},
  fonts: { loaded: [] },
  spacing: {},
  stylesheetData: {},
  assets: { logo: { svgHtml: evil, width: 24, height: 24 }, icons: [{ html: evil }] },
});

assert.ok(!html.includes('<svg'), 'no inline svg markup');
assert.ok(!html.includes('alert(1)"'), 'no live event handler');
assert.ok(!html.includes('<script>alert'), 'no live script');
assert.equal(html.match(/src="data:image\/svg\+xml,/g).length, 2, 'logo and icon are rendered as images');

console.log('all passed');
