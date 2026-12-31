import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

// Static token-pair check only. This does not replace computed-style browser
// contrast measurement, which remains historical (see README claim map).
const css = fs.readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8');
const tokens = Object.fromEntries(
  [...css.matchAll(/--([a-z-]+):\s*(#[0-9a-fA-F]{6})/g)].map(m => [m[1], m[2]]));

function luminance(hex) {
  const channels = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map(v => v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}
function ratio(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

test('static text token pairs meet WCAG AA normal-text contrast', () => {
  const pairs = [
    ['ink', 'canvas'], ['ink', 'surface'], ['ink-secondary', 'surface'],
    ['ink-muted', 'surface'], ['accent', 'surface'], ['success', 'success-soft'],
    ['caution', 'caution-soft'], ['danger', 'danger-soft'], ['info', 'info-soft'],
  ];
  for (const [fg, bg] of pairs) {
    assert.ok(tokens[fg] && tokens[bg], `missing token ${fg}/${bg}`);
    assert.ok(ratio(tokens[fg], tokens[bg]) >= 4.5,
      `${fg} on ${bg} is ${ratio(tokens[fg], tokens[bg]).toFixed(2)}:1`);
  }
});
