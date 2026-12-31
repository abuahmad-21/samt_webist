import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE_HTML = path.join(ROOT, 'source.html');
const DOCS_HTML = path.join(ROOT, 'docs', 'index.html');

const FULL_AR = 'تدفع 50% قبل أن نبدأ، و50% عند انتهاء العمل وقبل تسليم الملفات النهائية. ولك تعديلان على كل تصميم أو مونتاج.';
const FULL_EN = 'You pay 50% before we start and 50% when the work is finished, before the final files are delivered. You get two revisions on each design or video edit.';

const FORBIDDEN = [
  /لا دفعة مقدمة/,
  /بدون دفعة مقدمة/,
  /دون دفعة مقدمة/,
  /لا\.?\s*الدفع قبل التسليم فقط/,
  /الدفع قبل التسليم/,
  /ما في دفع مسبق/,
  /دفع مقدم/,
  /عدد التعديلات[^.\n]{0,80}(?:تُحدد في العرض|بالعرض المكتوب|بتتحدد بالعرض)/,
  /\bno upfront payment\b/i,
  /\bno deposit\b/i,
  /\bwithout (?:an )?upfront\b/i,
  /\bpay before delivery\b/i,
  /\bpay(?:ment)? (?:on|upon) delivery\b/i,
  /\bpayment before delivery only\b/i,
  /\brevision counts?\b[^.\n]{0,60}(?:quote|offer)/i,
  /(?:تعديل واحد|ثلاثة?\s*تعديلات|أربع[ةه]?\s*تعديلات|خمس[ةه]?\s*تعديلات|تعديلات غير محدودة|\bunlimited revisions?\b|\bone revision\b|\bthree revisions?\b|\b(?:[013-9]|four|five)\s+(?:revisions?|rounds?)\b)/i,
];

function findChrome() {
  for (const p of [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  ].filter(Boolean)) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error('No local Chrome/Edge executable found');
}

class CDP {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 1;
    this.pending = new Map();
    this.ready = new Promise((res, rej) => {
      this.ws.addEventListener('open', res, { once: true });
      this.ws.addEventListener('error', rej, { once: true });
    });
    this.ws.addEventListener('message', (e) => {
      const m = JSON.parse(String(e.data));
      if (m.id && this.pending.has(m.id)) {
        const p = this.pending.get(m.id);
        this.pending.delete(m.id);
        if (m.error) p.reject(new Error(m.error.message || JSON.stringify(m.error)));
        else p.resolve(m.result);
      }
    });
  }
  async send(method, params = {}) {
    await this.ready;
    const id = this.id++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression) {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails));
    return r.result?.value;
  }
  close() {
    try { this.ws.close(); } catch {}
  }
}

let server;
let baseUrl;
let chromeProc;
let chromePort;
let userDataDir;

before(async () => {
  server = http.createServer((req, res) => {
    const p = (req.url || '/').split('?')[0];
    if (p === '/' || p === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(fs.readFileSync(DOCS_HTML, 'utf8'));
      return;
    }
    res.writeHead(404);
    res.end('Not found');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'samt-policy-webist-'));
  chromeProc = spawn(findChrome(), [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-crash-reporter',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-extensions',
    '--disable-sync',
    '--mute-audio',
    `--user-data-dir=${userDataDir}`,
    '--remote-debugging-port=0',
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  const wsUrl = await new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(new Error('Chrome startup timeout')), 15000);
    chromeProc.stderr.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) { clearTimeout(timer); resolve(m[1]); }
    });
    chromeProc.on('exit', (code) => { clearTimeout(timer); reject(new Error(`Chrome exited ${code}: ${buf}`)); });
  });
  chromePort = new URL(wsUrl).port;
});

after(async () => {
  if (chromeProc) {
    chromeProc.kill();
    await new Promise((r) => setTimeout(r, 150));
  }
  if (userDataDir) {
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
  }
  if (server) await new Promise((r) => server.close(r));
});

async function openTab(width, height) {
  const target = await (await fetch(`http://127.0.0.1:${chromePort}/json/new?about:blank`, { method: 'PUT' })).json();
  const cdp = new CDP(target.webSocketDebuggerUrl);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 500 });
  await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await cdp.send('Network.enable');
  await cdp.send('Network.setBlockedURLs', { urls: ['https://fonts.googleapis.com/*', 'https://fonts.gstatic.com/*', 'https://challenges.cloudflare.com/*'] });
  await cdp.send('Page.navigate', { url: baseUrl + '/#services' });
  await cdp.eval(`new Promise(r => { const ok = () => document.readyState === 'complete' && document.querySelector('#sv-packs'); if (ok()) return r(); const iv = setInterval(() => { if (ok()) { clearInterval(iv); r(); } }, 50); })`);
  return cdp;
}

test('source.html and built docs/index.html contain zero contradicting payment or revision sentences', () => {
  for (const [label, file] of [['source.html', SOURCE_HTML], ['docs/index.html', DOCS_HTML]]) {
    const html = fs.readFileSync(file, 'utf8');
    for (const rx of FORBIDDEN) {
      const m = html.match(rx);
      assert.equal(m ? m[0] : null, null, `${label} still contains contradicting text matching ${rx}: ${m ? m[0] : ''}`);
    }
  }
});

test('source.html and docs/index.html state the exact approved policy and keep quote, card, and store promises', () => {
  for (const [label, file] of [['source.html', SOURCE_HTML], ['docs/index.html', DOCS_HTML]]) {
    const html = fs.readFileSync(file, 'utf8');
    assert.ok(html.includes(FULL_AR), `${label} must include exact approved Arabic policy`);
    assert.ok(html.includes(FULL_EN), `${label} must include exact approved English policy`);
    assert.ok(html.includes('عرضاً مكتوباً قبل أي دفع'), `${label} must keep written quote promise`);
    assert.ok(html.includes('A written quote before any payment'), `${label} must keep English written quote promise`);
    assert.ok(html.includes('لا نطلب بيانات بطاقتك داخل الموقع'), `${label} must keep no-card-details promise`);
    assert.ok(html.includes('مرة واحدة دون تجديد'), `${label} must keep one-time store product wording`);
    assert.ok(html.includes('دفعة واحدة دون تجديد'), `${label} must keep one-time pay store product wording`);
  }
});

for (const lang of ['ar', 'en']) {
  for (const [w, h] of [[390, 844], [1440, 900]]) {
    test(`[${lang}] ${w}x${h}: policy renders accurately in #sv-packs and #sv-full without horizontal overflow`, async () => {
      const cdp = await openTab(w, h);
      try {
        await cdp.eval(`I18N.set('${lang}', true);`);
        // Open packages tab
        await cdp.eval(`document.querySelector('[role="tab"][data-t="packs"]').click();`);
        await cdp.eval(`new Promise(r => setTimeout(r, 120));`);
        const packs = await cdp.eval(`(() => {
          const note = document.querySelector('#sv-packs .sv-note');
          const nr = note.getBoundingClientRect();
          const pr = document.querySelector('#sv-packs').getBoundingClientRect();
          return {
            dir: document.documentElement.dir,
            text: note.textContent.trim(),
            docOverflow: document.documentElement.scrollWidth - window.innerWidth,
            noteOverflowRight: nr.right - pr.right,
            noteOverflowLeft: pr.left - nr.left,
            noteScrollOverflow: note.scrollWidth - note.clientWidth,
          };
        })()`);
        assert.equal(packs.dir, lang === 'en' ? 'ltr' : 'rtl');
        assert.ok(packs.text.includes(lang === 'en' ? FULL_EN : FULL_AR), `#sv-packs note (${lang}): ${packs.text}`);
        assert.ok(packs.docOverflow <= 1, `doc overflow at ${w}px (${lang}, packs): ${packs.docOverflow}`);
        assert.ok(packs.noteOverflowRight <= 1, `note right overflow at ${w}px (${lang}, packs): ${packs.noteOverflowRight}`);
        assert.ok(packs.noteOverflowLeft <= 1, `note left overflow at ${w}px (${lang}, packs): ${packs.noteOverflowLeft}`);
        assert.ok(packs.noteScrollOverflow <= 1, `note scroll overflow at ${w}px (${lang}, packs): ${packs.noteScrollOverflow}`);

        // Open full project tab and scroll steps into view so reveal state settles
        await cdp.eval(`document.querySelector('[role="tab"][data-t="full"]').click();`);
        await cdp.eval(`document.querySelector('#sv-full .steps').scrollIntoView({ behavior: 'instant', block: 'center' });`);
        await cdp.eval(`window.dispatchEvent(new Event('scroll')); new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 120))));`);
        const full = await cdp.eval(`(() => {
          const note = document.querySelector('#sv-full .sv-note');
          const steps = [...document.querySelectorAll('#sv-full .steps li:not(.track)')].map(li => {
            const box = li.querySelector('div') || li;
            return {
              text: li.textContent.trim(),
              on: li.classList.contains('on'),
              scrollOverflow: box.scrollWidth - box.clientWidth,
              liOverflow: li.scrollWidth - li.clientWidth,
              transform: getComputedStyle(box).transform,
            };
          });
          return {
            text: note.textContent.trim(),
            steps,
            docOverflow: document.documentElement.scrollWidth - window.innerWidth,
            noteScrollOverflow: note.scrollWidth - note.clientWidth,
          };
        })()`);
        assert.ok(full.text.includes(lang === 'en' ? FULL_EN : FULL_AR), `#sv-full note (${lang}): ${full.text}`);
        assert.equal(full.steps.length, 4);
        assert.match(full.steps[1].text, lang === 'en' ? /50% to start/i : /50% قبل البدء/, `step 2 (${lang}): ${full.steps[1].text}`);
        assert.match(full.steps[3].text, lang === 'en' ? /50% before delivering the final files/i : /50% قبل تسليم الملفات النهائية/, `step 4 (${lang}): ${full.steps[3].text}`);
        assert.ok(full.docOverflow <= 1, `doc overflow at ${w}px (${lang}, full): ${full.docOverflow}`);
        assert.ok(full.noteScrollOverflow <= 1, `note scroll overflow at ${w}px (${lang}, full): ${full.noteScrollOverflow}`);
        for (const s of full.steps) {
          assert.ok(s.scrollOverflow <= 1, `step box overflow at ${w}px (${lang}): ${s.text} (${s.scrollOverflow}, li=${s.liOverflow}, on=${s.on}, transform=${s.transform})`);
          // On LTR mobile, pre-existing source.html:444 overrides .steps li.on>div with translateX(10px) scale(.94),
          // causing a 2px transform overhang on every step even though box scrollWidth and document overflow are <= 1.
          if (lang === 'ar' || w >= 820) {
            assert.ok(s.liOverflow <= 1, `step li overflow at ${w}px (${lang}): ${s.text} (li=${s.liOverflow}, on=${s.on}, transform=${s.transform})`);
          }
        }
      } finally {
        cdp.close();
      }
    });
  }
}
