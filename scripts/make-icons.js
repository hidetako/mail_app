// public/icon.svg から PWA 用の PNG アイコンを生成する
//   node scripts/make-icons.js
// (Playwright の Chromium でレンダリングするため追加の画像ライブラリ不要)

const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright-core');

const PUB = path.join(__dirname, '..', 'public');
const SIZES = [
  { file: 'icon-512.png', size: 512 },
  { file: 'icon-192.png', size: 192 },
  { file: 'apple-touch-icon.png', size: 180 },
];

(async () => {
  const svg = fs.readFileSync(path.join(PUB, 'icon.svg'), 'utf8');
  const executablePath = fs.existsSync('/opt/pw-browsers/chromium')
    ? '/opt/pw-browsers/chromium'
    : undefined;
  const browser = await chromium.launch({ executablePath });
  for (const { file, size } of SIZES) {
    const page = await browser.newPage({ viewport: { width: size, height: size } });
    await page.setContent(
      `<style>*{margin:0}</style><div style="width:${size}px;height:${size}px">${svg.replace(
        '<svg ',
        `<svg width="${size}" height="${size}" `
      )}</div>`
    );
    await page.screenshot({
      path: path.join(PUB, file),
      omitBackground: true,
      clip: { x: 0, y: 0, width: size, height: size },
    });
    await page.close();
    console.log(`generated public/${file}`);
  }
  await browser.close();
})();
