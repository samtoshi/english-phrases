import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const ROOT = new URL('..', import.meta.url).pathname;
const rd = (f) => readFileSync(ROOT + f, 'utf8');

test('下の操作ドック：練習と速聴・ディクテーションで使い、ほかの画面では外す', () => {
  const app = rd('js/app.js');
  assert.match(app, /import \{ setDock, clearDock \} from '\.\/dock\.js'/);
  assert.match(app, /setDock\(bottomHtml\(c\), \{ tab: false \}\)/);
  assert.match(app, /name !== 'study' && name !== 'dictation'\) clearDock\(\)/);
  assert.match(app, /document\.querySelectorAll\('\.grade'\)/); // 採点ボタンはドックの中にあるので document から探す
  assert.doesNotMatch(app, /<div id="bottom">\$\{bottomHtml\(c\)\}<\/div>/);
  const d = rd('js/dictation.js');
  assert.match(d, /setDock\('<button class="btn primary big block" id="dtStart"/);
  assert.match(d, /setDock\('<div class="chips dt-speed" id="dtSpeed">'/);
  const sw = rd('sw.js');
  assert.match(sw, /'js\/dock\.js'/);
});

test('下の操作ドック：タブバーの上・safe-area・本文の下の余白', () => {
  const css = rd('css/style.css');
  assert.match(css, /\.thumb-dock\.with-tab \{ bottom: calc\(var\(--tab-h, 58px\) \+ var\(--safe-b\)\)/);
  assert.match(css, /body\.has-dock #app \{ padding-bottom: calc\(var\(--dock-h/);
  const js = rd('js/dock.js');
  assert.match(js, /visualViewport/);
  assert.match(js, /--dock-h/);
});
