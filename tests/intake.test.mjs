import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DOCS_HTML = path.join(ROOT, 'docs', 'index.html');
const SOURCE_HTML = path.join(ROOT, 'source.html');
const CODE_RE = /^SMT-[0-9A-F]{12}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ].filter(Boolean);
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error('No local Chrome/Edge executable found');
}

class CDPClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', reject, { once: true });
    });
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
    });
  }
  async send(method, params = {}) {
    await this.ready;
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error('Page eval error: ' + JSON.stringify(res.exceptionDetails.exception || res.exceptionDetails));
    }
    return res.result?.value;
  }
  close() {
    try { this.ws.close(); } catch {}
  }
}

async function launchChrome() {
  const exe = findChrome();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'samt-t05-chrome-'));
  const proc = spawn(exe, [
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
    const timer = setTimeout(() => reject(new Error('Chrome DevTools startup timeout')), 15000);
    proc.stderr.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]);
      }
    });
    proc.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited early with code ${code}: ${buf}`));
    });
  });

  const browserPort = new URL(wsUrl).port;
  return { proc, browserPort, userDataDir };
}

async function newPage(browserPort) {
  const r = await fetch(`http://127.0.0.1:${browserPort}/json/new?about:blank`, { method: 'PUT' });
  const target = await r.json();
  const cdp = new CDPClient(target.webSocketDebuggerUrl);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
  });
  return {
    cdp,
    targetId: target.id,
    async dispose() {
      cdp.close();
      await fetch(`http://127.0.0.1:${browserPort}/json/close/${target.id}`).catch(() => {});
    },
  };
}

let server;
let baseUrl;
let chrome;
let intakeHandler;
let chatHandler;
let intakeCalls = [];
let chatCalls = [];

before(async () => {
  server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/en')) {
      let html = fs.readFileSync(DOCS_HTML, 'utf8');
      if (url.pathname === '/en') {
        html = html
          .replace('<html lang="ar" dir="rtl">', '<html lang="en" dir="ltr">')
          .replace(
            "{let s='ar';try{s=localStorage.getItem('simt-lang')||'ar'}catch(e){}if(s==='en')I18N.set('en')}",
            "{let _p=null;try{_p=localStorage.getItem('simt-lang')}catch(e){}I18N.set('en');try{if(_p===null)localStorage.removeItem('simt-lang');else localStorage.setItem('simt-lang',_p)}catch(e){}}",
          );
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/intake') {
      const chunks = [];
      for await (const ch of req) chunks.push(ch);
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = JSON.parse(raw);
      const call = { headers: req.headers, body, raw };
      intakeCalls.push(call);
      if (intakeHandler) {
        await intakeHandler(call, res);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, code: 'SMT-AABBCCDDEEFF' }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/chat') {
      const chunks = [];
      for await (const ch of req) chunks.push(ch);
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = JSON.parse(raw);
      const call = { headers: req.headers, body, raw };
      chatCalls.push(call);
      if (chatHandler) {
        await chatHandler(call, res);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, answer: 'رد تجريبي من الخادم' }));
      return;
    }
    if (req.method === 'GET' && (url.pathname === '/privacy' || url.pathname === '/en/privacy')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<html><body><h1>Privacy</h1></body></html>');
      return;
    }
    res.writeHead(404);
    res.end('Not found');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://localhost:${server.address().port}`;
  chrome = await launchChrome();
});

after(async () => {
  if (chrome?.proc) {
    chrome.proc.kill();
    await new Promise((r) => setTimeout(r, 150));
  }
  if (chrome?.userDataDir) {
    try { fs.rmSync(chrome.userDataDir, { recursive: true, force: true }); } catch {}
  }
  if (server) await new Promise((resolve) => server.close(resolve));
});

async function resetMocks() {
  intakeCalls = [];
  chatCalls = [];
  intakeHandler = null;
  chatHandler = null;
}

async function openSite(lang = 'ar', hash = '#project', { mockTurnstile = false } = {}) {
  const page = await newPage(chrome.browserPort);
  await page.cdp.send('Page.addScriptToEvaluateOnNewDocument', {source: "localStorage.removeItem('simt-lang')"});
  if (mockTurnstile) {
    await page.cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `
        window.__tsCalls = { render: 0, execute: 0, reset: 0, tokens: [] };
        window.turnstile = {
          render(el, opts) {
            window.__tsCalls.render++;
            window.__tsOpts = opts;
            return 'widget-1';
          },
          execute(id) {
            window.__tsCalls.execute++;
            const tok = 'ts-token-' + window.__tsCalls.execute;
            window.__tsCalls.tokens.push(tok);
            setTimeout(() => window.__tsOpts.callback(tok), 10);
          },
          reset(id) {
            window.__tsCalls.reset++;
          },
        };
      `,
    });
  } else {
    // Never send requests to live Cloudflare hosts during tests.
    await page.cdp.send('Network.enable');
    await page.cdp.send('Network.setBlockedURLs', { urls: ['https://challenges.cloudflare.com/*'] });
  }
  const pathUrl = lang === 'en' ? `/en${hash}` : `/${hash}`;
  await page.cdp.send('Page.navigate', { url: baseUrl + pathUrl });
  await page.cdp.eval(`new Promise((resolve) => {
    const start = Date.now();
    const tick = () => {
      if (document.readyState === 'complete' && window.I18N && window.STORE) return resolve(true);
      if (Date.now() - start > 10000) return resolve(false);
      setTimeout(tick, 30);
    };
    tick();
  })`);
  await page.cdp.eval(`new Promise((r) => setTimeout(r, 150))`);
  return page;
}

async function waitForInput(cdp, mode, timeoutMs = 8000) {
  const ok = await cdp.eval(`new Promise((resolve) => {
    const start = Date.now();
    const tick = () => {
      const box = document.getElementById('chat-in');
      if (!box) return resolve(false);
      const found = ${JSON.stringify(mode)} === 'text'
        ? !!box.querySelector('form input')
        : ${JSON.stringify(mode)} === 'chips'
          ? !!box.querySelector('.chips .chip')
          : ${JSON.stringify(mode)} === 'submit'
            ? !!box.querySelector('button[type=button]')
            : false;
      if (found) return resolve(true);
      if (Date.now() - start > ${timeoutMs}) return resolve(false);
      setTimeout(tick, 25);
    };
    tick();
  })`);
  assert.equal(ok, true, `Timed out waiting for chat input mode=${mode}`);
}

async function sendChatText(cdp, value) {
  await waitForInput(cdp, 'text');
  await cdp.eval(`(() => {
    const box = document.getElementById('chat-in');
    const inp = box.querySelector('form input');
    inp.value = ${JSON.stringify(value)};
    box.querySelector('form button').click();
  })()`);
}

async function pickSingleChip(cdp, index = 0) {
  await waitForInput(cdp, 'chips');
  await cdp.eval(`(() => {
    const chips = [...document.querySelectorAll('#chat-in .chips .chip')];
    const target = chips[${index}] || chips[0];
    target.click();
  })()`);
}

async function pickMultiChips(cdp, indices = [0]) {
  await waitForInput(cdp, 'chips');
  await cdp.eval(`(() => {
    const chips = [...document.querySelectorAll('#chat-in .chips .chip')];
    for (const i of ${JSON.stringify(indices)}) {
      if (chips[i]) chips[i].click();
    }
    document.querySelector('#chat-in .btn').click();
  })()`);
}

async function completeBrief(cdp, {
  name = 'سارة أحمد',
  serviceIndices = [1],
  phone = '+962791234567',
  email = 'sara@example.com',
  project = 'قهوة الدار',
  idea = 'متجر إلكتروني لبيع القهوة المختصة في عمّان',
  vision = 'أن نكون العلامة الأولى للقهوة المختصة خلال سنة',
  note = 'أحتاج ملفات قابلة للطباعة',
} = {}) {
  await sendChatText(cdp, name);
  await pickMultiChips(cdp, serviceIndices);
  await sendChatText(cdp, phone);
  await sendChatText(cdp, email);
  await sendChatText(cdp, project);
  await sendChatText(cdp, idea);
  await pickSingleChip(cdp, 0); // audience
  await pickSingleChip(cdp, 0); // goal
  await pickSingleChip(cdp, 0); // field
  await sendChatText(cdp, vision);
  await pickSingleChip(cdp, 0); // style
  await pickSingleChip(cdp, 1); // when
  await sendChatText(cdp, note);
  await waitForInput(cdp, 'submit');
}

async function getSummaryState(cdp) {
  return cdp.eval(`(() => {
    const box = document.getElementById('chat-in');
    const log = document.getElementById('ai-log');
    const chatLog = document.getElementById('chat-log');
    const buttons = [...box.querySelectorAll('button, a')].map((el) => ({
      tag: el.tagName,
      text: el.textContent.trim(),
      href: el.getAttribute('href') || '',
      disabled: !!el.disabled,
    }));
    return {
      text: (chatLog?.textContent || '') + '\\n' + (box?.textContent || ''),
      boxText: box?.textContent || '',
      chatText: chatLog?.textContent || '',
      buttons,
      privacyHref: box?.querySelector('a[href$="/privacy"]')?.getAttribute('href') || '',
      trackHref: (chatLog?.querySelector('a[href*="/track"]') || box?.querySelector('a[href*="/track"]'))?.getAttribute('href') || '',
    };
  })()`);
}

function getSendButtonScript(isEn = false) {
  return `(() => {
    const btns = [...document.querySelectorAll('#chat-in button')];
    return btns.find((b) => ${isEn ? '/Send to the team|أرسل للفريق/' : '/أرسل للفريق/'}.test(b.textContent));
  })()`;
}

async function clickSend(cdp, count = 1, isEn = false) {
  await cdp.eval(`(() => {
    const btn = ${getSendButtonScript(isEn)};
    if (!btn) throw new Error('Submit button not found');
    for (let i = 0; i < ${count}; i++) btn.click();
  })()`);
}

async function waitForNoteOrDone(cdp, predicateExpr, timeoutMs = 6000) {
  const ok = await cdp.eval(`new Promise((resolve) => {
    const start = Date.now();
    const tick = () => {
      if (${predicateExpr}) return resolve(true);
      if (Date.now() - start > ${timeoutMs}) return resolve(false);
      setTimeout(tick, 25);
    };
    tick();
  })`);
  assert.equal(ok, true, `Timed out waiting for: ${predicateExpr}`);
}

test('source.html has no window.__db or window.claude dependencies and no forbidden internal words', () => {
  const src = fs.readFileSync(SOURCE_HTML, 'utf8');
  assert.doesNotMatch(src, /window\.__db\b/, 'window.__db must be removed');
  assert.doesNotMatch(src, /window\.__uid\b/, 'window.__uid must be removed');
  assert.doesNotMatch(src, /window\.claude\b/, 'window.claude must be removed');
  // Strip verified wOF2 base64 URIs inside <style> blocks (matching deploy.py)
  const scanned = src.replace(/(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi, (_m, open, css, close) => {
    const cleanCss = css.replace(/src\s*:\s*url\(\s*["']?data:font\/woff2;base64,([A-Za-z0-9+/=]+)["']?\s*\)/gi, (u, b64) => {
      const buf = Buffer.from(b64, 'base64');
      const ok = buf.length >= 48 && buf.subarray(0, 4).toString('ascii') === 'wOF2' && buf.readUInt32BE(8) === buf.length;
      return ok ? 'src:url(data:font/woff2;base64,<woff2>)' : u;
    });
    return open + cleanCss + close;
  });
  const forbidden = /n8n|nvidia|supabase|onrender\.com|webhook|studio-system|studio_automation|public_intake|kaggle|scripts\/|N8N_|X-STUDIO/i;
  assert.doesNotMatch(scanned, forbidden, 'source.html must not contain forbidden internal words');
});

for (const lang of ['ar', 'en']) {
  test(`[${lang}] completing brief sends one request with mapped fields, privacy link, Turnstile header, and shows verbatim code + track link`, async () => {
    await resetMocks();
    const expectedCode = 'SMT-123456ABCDEF';
    intakeHandler = (_call, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, code: expectedCode }));
    };

    const page = await openSite(lang, '#services', { mockTurnstile: true });
    try {
      // Pick package "التشغيل" (index 3) exclusively to verify no prefix collision with "الاقتصادية"/"تشغيل"
      await page.cdp.eval(`(() => {
        const el = [...document.querySelectorAll('[data-pack]')].find((a) => a.dataset.pack.includes('التشغيل'));
        if (!el) throw new Error('pack link missing');
        el.click();
      })()`);
      await completeBrief(page.cdp, { serviceIndices: [], note: 'ملاحظة مهمة' });

      const before = await getSummaryState(page.cdp);
      assert.equal(before.privacyHref, lang === 'en' ? '/en/privacy' : '/privacy', 'consent line must link to /privacy');
      const consentText = await page.cdp.eval(`document.querySelector('#chat-in .consent')?.textContent.trim() || ''`);
      if (lang === 'en') assert.match(consentText, /By sending, you agree to\s+Privacy Policy\./);
      else assert.match(consentText, /بإرسالك توافق على\s+سياسة الخصوصية\./);
      assert.ok(before.buttons.some((b) => b.href.includes('wa.me/962795195752')), 'WhatsApp button must be present');
      assert.ok(before.buttons.some((b) => /نسخ|Copy/i.test(b.text)), 'Copy button must be present');

      await clickSend(page.cdp, 1, lang === 'en');
      await waitForNoteOrDone(page.cdp, `document.getElementById('chat-log').textContent.includes(${JSON.stringify(expectedCode)})`);

      assert.equal(intakeCalls.length, 1);
      const { headers, body } = intakeCalls[0];
      assert.equal(headers['x-samt-check'], 'ts-token-1');
      assert.equal(body.email, 'sara@example.com');
      assert.equal(body.phone, '+962791234567');
      assert.equal(body.name, 'سارة أحمد');
      assert.equal(body.path, 'packages');
      assert.equal(body.page, '/project');
      assert.ok(body.service.includes('التشغيل'));
      assert.ok(body.service.length <= 120);
      assert.deepEqual(body.order, { kind: 'packages', key: 3 });
      assert.match(body.details.rid, UUID_RE);
      for (const k of ['rid', 'project', 'audience', 'goal', 'field', 'style', 'when', 'kind', 'pack']) {
        assert.ok(k in body.details, `missing details.${k}`);
        assert.ok(String(body.details[k]).length <= 500, `details.${k} exceeds 500 chars`);
      }
      assert.ok(Object.keys(body.details).length <= 12);
      assert.ok(body.message.includes('متجر إلكتروني لبيع القهوة المختصة'));
      assert.ok(body.message.includes('العلامة الأولى للقهوة المختصة'));
      assert.ok(body.message.includes('ملاحظة مهمة'));
      assert.ok(body.message.length <= 4000);

      const afterState = await getSummaryState(page.cdp);
      assert.ok(afterState.chatText.includes(expectedCode), 'code must be shown verbatim');
      assert.equal(afterState.trackHref, `${lang === 'en' ? '/en' : ''}/track?c=${expectedCode}`);
    } finally {
      await page.dispose();
    }
  });

  test(`[${lang}] package + extra service sets path=project and maps order key accurately`, async () => {
    await resetMocks();
    const page = await openSite(lang, '#services');
    try {
      await page.cdp.eval(`(() => {
        const el = [...document.querySelectorAll('[data-pack]')].find((a) => a.dataset.pack.startsWith('المتوسطة'));
        el.click();
      })()`);
      await completeBrief(page.cdp, { serviceIndices: [1, 2] });
      await clickSend(page.cdp, 1, lang === 'en');
      await waitForNoteOrDone(page.cdp, `document.getElementById('chat-log').textContent.includes('SMT-AABBCCDDEEFF')`);
      assert.equal(intakeCalls.length, 1);
      const { body } = intakeCalls[0];
      assert.equal(body.path, 'project');
      assert.deepEqual(body.order, { kind: 'packages', key: 1 });
      assert.ok(body.service.startsWith('المتوسطة'));
      assert.ok(body.service.includes('التصميم'));
      assert.ok(body.service.includes('المونتاج'));
    } finally {
      await page.dispose();
    }
  });

  test(`[${lang}] dropped first attempt then successful retry sends exact same rid and resets Turnstile`, async () => {
    await resetMocks();
    let attempt = 0;
    intakeHandler = (_call, res) => {
      attempt++;
      if (attempt === 1) {
        // Drop mid-body so Chromium rejects fetch() instead of transparently retrying a 0-byte socket close on POST.
        res.socket.write('HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 40\r\n\r\n{"ok":tr');
        res.socket.destroy();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, code: 'SMT-112233445566' }));
    };

    const page = await openSite(lang, '#project', { mockTurnstile: true });
    try {
      await completeBrief(page.cdp);
      await clickSend(page.cdp, 1, lang === 'en');
      await waitForNoteOrDone(page.cdp, `(() => {
        const b = ${getSendButtonScript(lang === 'en')};
        return b && !b.disabled && (document.querySelector('#chat-in .chat-note[role="status"]')?.textContent || '').length > 0;
      })()`);

      const mid = await getSummaryState(page.cdp);
      assert.doesNotMatch(mid.text, /وصل طلبك|reached the Samt team|reached us/i, 'must not claim success on dropped request');

      await clickSend(page.cdp, 1, lang === 'en');
      await waitForNoteOrDone(page.cdp, `document.getElementById('chat-log').textContent.includes('SMT-112233445566')`);

      assert.equal(intakeCalls.length, 2);
      assert.equal(intakeCalls[0].body.details.rid, intakeCalls[1].body.details.rid);
      assert.match(intakeCalls[0].body.details.rid, UUID_RE);
      assert.equal(intakeCalls[0].headers['x-samt-check'], 'ts-token-1');
      assert.equal(intakeCalls[1].headers['x-samt-check'], 'ts-token-2');
      const tsCalls = await page.cdp.eval('window.__tsCalls');
      assert.equal(tsCalls.reset, 1, 'Turnstile widget must reset on retry');
    } finally {
      await page.dispose();
    }
  });

  test(`[${lang}] 503 and 200 without code never show arrived wording and keep WhatsApp + Copy buttons`, async () => {
    for (const scenario of ['503', 'no-code']) {
      await resetMocks();
      intakeHandler = (_call, res) => {
        if (scenario === '503') {
          res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: 'TRY_AGAIN' }));
        } else {
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, code: '' }));
        }
      };

      const page = await openSite(lang, '#project');
      try {
        await completeBrief(page.cdp);
        await clickSend(page.cdp, 1, lang === 'en');
        await waitForNoteOrDone(page.cdp, `(() => {
          const b = ${getSendButtonScript(lang === 'en')};
          return b && !b.disabled && (document.querySelector('#chat-in .chat-note[role="status"]')?.textContent || '').length > 0;
        })()`);
        const st = await getSummaryState(page.cdp);
        assert.doesNotMatch(st.text, /وصل طلبك|reached the Samt team|reached us/i, `scenario=${scenario} must not show arrived`);
        assert.match(st.boxText, lang === 'en' ? /Could not send right now/i : /تعذّر الإرسال الآن/);
        assert.ok(st.buttons.some((b) => b.href.includes('wa.me/962795195752')), `scenario=${scenario} keeps WhatsApp`);
        assert.ok(st.buttons.some((b) => /نسخ|Copy/i.test(b.text)), `scenario=${scenario} keeps Copy`);
      } finally {
        await page.dispose();
      }
    }
  });

  test(`[${lang}] 429 shows ten-minute retry or WhatsApp message without arrived wording`, async () => {
    await resetMocks();
    intakeHandler = (_call, res) => {
      res.writeHead(429, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'SLOW_DOWN' }));
    };

    const page = await openSite(lang, '#project');
    try {
      await completeBrief(page.cdp);
      await clickSend(page.cdp, 1, lang === 'en');
      await waitForNoteOrDone(page.cdp, `(() => {
        const b = ${getSendButtonScript(lang === 'en')};
        return b && !b.disabled && (document.querySelector('#chat-in .chat-note[role="status"]')?.textContent || '').length > 0;
      })()`);
      const st = await getSummaryState(page.cdp);
      if (lang === 'ar') {
        assert.match(st.boxText, /حاول بعد عشر دقائق أو استخدم واتساب/);
      } else {
        assert.match(st.boxText, /Try again in ten minutes or use WhatsApp/i);
      }
      assert.doesNotMatch(st.text, /وصل طلبك|reached the Samt team|reached us/i);
      assert.ok(st.buttons.some((b) => b.href.includes('wa.me/962795195752')));
      assert.ok(st.buttons.some((b) => /نسخ|Copy/i.test(b.text)));
    } finally {
      await page.dispose();
    }
  });

  test(`[${lang}] two rapid clicks send exactly one request`, async () => {
    await resetMocks();
    intakeHandler = async (_call, res) => {
      await new Promise((r) => setTimeout(r, 200));
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, code: 'SMT-DEADBEEF0123' }));
    };

    const page = await openSite(lang, '#project');
    try {
      await completeBrief(page.cdp);
      await clickSend(page.cdp, 2, lang === 'en');
      await waitForNoteOrDone(page.cdp, `document.getElementById('chat-log').textContent.includes('SMT-DEADBEEF0123')`);
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(intakeCalls.length, 1);
    } finally {
      await page.dispose();
    }
  });

  test(`[${lang}] Samt AI calls /api/chat (success + failure WhatsApp fallback)`, async () => {
    await resetMocks();
    chatHandler = (_call, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, answer: 'الهوية البصرية تبدأ من $400 حسب الميزانية.' }));
    };

    const pageOk = await openSite(lang, '#ai', { mockTurnstile: true });
    try {
      await pageOk.cdp.eval(`new Promise((r) => setTimeout(r, 700))`);
      await pageOk.cdp.eval(`(() => { const skip = document.querySelector('.ai-skip'); if (skip) skip.click(); })()`);
      await pageOk.cdp.eval(`new Promise((r) => setTimeout(r, 150))`);
      await pageOk.cdp.eval(`(() => {
        const inp = document.getElementById('ai-in');
        inp.value = 'كم سعر الهوية البصرية؟';
        document.getElementById('ai-form').requestSubmit();
      })()`);
      await waitForNoteOrDone(pageOk.cdp, `document.getElementById('ai-log').textContent.includes('الهوية البصرية تبدأ من $400')`);
      assert.equal(chatCalls.length, 1);
      assert.equal(chatCalls[0].headers['x-samt-check'], 'ts-token-1');
    } finally {
      await pageOk.dispose();
    }

    await resetMocks();
    chatHandler = (_call, res) => {
      res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false }));
    };

    const page = await openSite(lang, '#ai', { mockTurnstile: true });
    try {
      await page.cdp.eval(`new Promise((r) => setTimeout(r, 700))`);
      await page.cdp.eval(`(() => {
        const skip = document.querySelector('.ai-skip');
        if (skip) skip.click();
      })()`);
      await page.cdp.eval(`new Promise((r) => setTimeout(r, 150))`);
      await page.cdp.eval(`(() => {
        const inp = document.getElementById('ai-in');
        inp.value = 'كم سعر الهوية البصرية؟';
        document.getElementById('ai-form').requestSubmit();
      })()`);
      await waitForNoteOrDone(page.cdp, `!!document.querySelector('#ai-log a[href*="wa.me/962795195752"]')`);
      assert.equal(chatCalls.length, 1);
      assert.equal(chatCalls[0].headers['x-samt-check'], 'ts-token-1');
      assert.equal(chatCalls[0].body.messages.at(-1).content, 'كم سعر الهوية البصرية؟');
    } finally {
      await page.dispose();
    }
  });

  test(`[${lang}] store cart sends path=piece with product names and shows no buy/pay words while payUrl is empty`, async () => {
    await resetMocks();
    intakeHandler = (_call, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, code: 'SMT-CAFEBABE1234' }));
    };

    const page = await openSite(lang, '#store');
    try {
      const noBuyPay = /شراء|اشتر[يِ]|ادفع|تدفع|دفعة|الدفع|دفع|\bbuy\b|\bpay\b|purchase|checkout/i;
      const listText = await page.cdp.eval(`document.getElementById('v-store').innerText + ' ' + (document.getElementById('shop-f').getAttribute('aria-label') || '')`);
      assert.doesNotMatch(listText, noBuyPay, 'store list must not mention buy/pay when payUrl is empty');

      // Open product detail and check wording, then add to cart
      await page.cdp.eval(`document.querySelector('[data-open="p0"]').click()`);
      await waitForNoteOrDone(page.cdp, `!document.getElementById('shop-detail').hidden`);
      const detailText = await page.cdp.eval(`document.getElementById('shop-detail').innerText`);
      assert.doesNotMatch(detailText, noBuyPay, 'product detail must not mention buy/pay when payUrl is empty');

      await page.cdp.eval(`document.querySelector('[data-buy]').click()`);
      await waitForNoteOrDone(page.cdp, `!document.getElementById('drawer').classList.contains('off')`);
      const drawerText = await page.cdp.eval(`document.getElementById('drawer').innerText`);
      assert.doesNotMatch(drawerText, noBuyPay, 'cart drawer must not mention buy/pay when payUrl is empty');

      const consentHref = await page.cdp.eval(`document.querySelector('#drawer a[href$="/privacy"]')?.getAttribute('href') || ''`);
      assert.equal(consentHref, lang === 'en' ? '/en/privacy' : '/privacy');

      await page.cdp.eval(`(() => {
        document.getElementById('c-name').value = 'أحمد';
        document.getElementById('c-email').value = 'ahmad@example.com';
        document.getElementById('c-phone').value = '+962791234567';
        document.getElementById('c-note').value = 'ملاحظة متجر';
        const btn = document.getElementById('c-send');
        btn.click();
        btn.click();
      })()`);
      await waitForNoteOrDone(page.cdp, `document.getElementById('c-msg').textContent.includes('SMT-CAFEBABE1234')`);

      assert.equal(intakeCalls.length, 1);
      assert.equal(intakeCalls[0].body.path, 'piece');
      assert.equal(intakeCalls[0].body.page, '/store');
      assert.ok(intakeCalls[0].body.service.includes('المونتاج الخارق'));
      assert.match(intakeCalls[0].body.details.rid, UUID_RE);
      const cTrack = await page.cdp.eval(`document.querySelector('#c-msg a[href*="/track"]')?.getAttribute('href') || ''`);
      assert.equal(cTrack, `${lang === 'en' ? '/en' : ''}/track?c=SMT-CAFEBABE1234`);
    } finally {
      await page.dispose();
    }
  });

  test(`[${lang}] store cart retries dropped reply with same rid and handles 429 and 503 cleanly`, async () => {
    await resetMocks();
    let step = 0;
    intakeHandler = (_call, res) => {
      step++;
      if (step === 1) {
        res.socket.write('HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 40\r\n\r\n{"ok":tr');
        res.socket.destroy();
        return;
      }
      if (step === 2) {
        res.writeHead(429, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'SLOW_DOWN' }));
        return;
      }
      if (step === 3) {
        res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'TRY_AGAIN' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, code: 'SMT-778899AABBCC' }));
    };

    const page = await openSite(lang, '#store');
    try {
      await page.cdp.eval(`document.querySelector('[data-open="p0"]').click()`);
      await waitForNoteOrDone(page.cdp, `!document.getElementById('shop-detail').hidden`);
      await page.cdp.eval(`document.querySelector('[data-buy]').click()`);
      await waitForNoteOrDone(page.cdp, `!document.getElementById('drawer').classList.contains('off')`);
      await page.cdp.eval(`(() => {
        document.getElementById('c-name').value = 'أحمد';
        document.getElementById('c-email').value = 'ahmad2@example.com';
        document.getElementById('c-send').click();
      })()`);
      await waitForNoteOrDone(page.cdp, `!document.getElementById('c-send').disabled && document.getElementById('c-msg').textContent.length > 0`);
      assert.doesNotMatch(await page.cdp.eval(`document.getElementById('c-msg').textContent`), /وصل طلبك|reached the Samt team|reached us/i);

      await page.cdp.eval(`document.getElementById('c-send').click()`);
      await waitForNoteOrDone(page.cdp, `!document.getElementById('c-send').disabled && /عشر دقائق|ten minutes/i.test(document.getElementById('c-msg').textContent)`);
      assert.doesNotMatch(await page.cdp.eval(`document.getElementById('c-msg').textContent`), /وصل طلبك|reached the Samt team|reached us/i);

      await page.cdp.eval(`document.getElementById('c-send').click()`);
      await waitForNoteOrDone(page.cdp, `!document.getElementById('c-send').disabled && /تعذّر|Could not send/i.test(document.getElementById('c-msg').textContent)`);
      assert.doesNotMatch(await page.cdp.eval(`document.getElementById('c-msg').textContent`), /وصل طلبك|reached the Samt team|reached us/i);

      await page.cdp.eval(`document.getElementById('c-send').click()`);
      await waitForNoteOrDone(page.cdp, `document.getElementById('c-msg').textContent.includes('SMT-778899AABBCC')`);

      assert.equal(intakeCalls.length, 4);
      const rids = intakeCalls.map((c) => c.body.details.rid);
      assert.ok(rids.every((r) => r === rids[0]), 'all cart retries must reuse exact same rid');
    } finally {
      await page.dispose();
    }
  });
}

test('edge cases: Arabic-Indic phone digits accepted, long inputs capped to server limits, and 60s timeout configured', async () => {
  await resetMocks();
  const src = fs.readFileSync(SOURCE_HTML, 'utf8');
  assert.match(src, /60000|60_000/, 'intake request must configure 60-second timeout');

  const page = await openSite('ar', '#project');
  try {
    await completeBrief(page.cdp, {
      phone: '+٩٦٢ ٧٩ ١٢٣ ٤٥٦٧',
      project: 'م'.repeat(600),
      idea: 'ف'.repeat(2500),
      vision: 'ر'.repeat(2000),
      note: 'ن'.repeat(2000),
    });
    await clickSend(page.cdp, 1, false);
    await waitForNoteOrDone(page.cdp, `document.getElementById('chat-log').textContent.includes('SMT-AABBCCDDEEFF')`);
    assert.equal(intakeCalls.length, 1);
    const { body } = intakeCalls[0];
    assert.equal(body.phone, '+٩٦٢ ٧٩ ١٢٣ ٤٥٦٧');
    assert.ok(body.details.project.length <= 500, 'details.project capped at 500');
    assert.ok(body.service.length <= 120, 'service capped at 120');
    assert.ok(body.message.length <= 4000, 'message capped at 4000');
  } finally {
    await page.dispose();
  }
});

test('all 4 package names map to exact keys 0..3 without prefix collisions', async () => {
  const cases = [
    ['الاقتصادية (', 0],
    ['المتوسطة (', 1],
    ['المتقدمة (', 2],
    ['التشغيل (', 3],
  ];
  for (const [prefix, key] of cases) {
    await resetMocks();
    const page = await openSite('ar', '#services');
    try {
      await page.cdp.eval(`(() => {
        const el = [...document.querySelectorAll('[data-pack]')].find((a) => a.dataset.pack.startsWith(${JSON.stringify(prefix)}));
        if (!el) throw new Error('pack missing: ' + ${JSON.stringify(prefix)});
        el.click();
      })()`);
      await completeBrief(page.cdp, { serviceIndices: [] });
      await clickSend(page.cdp, 1, false);
      await waitForNoteOrDone(page.cdp, `document.getElementById('chat-log').textContent.includes('SMT-AABBCCDDEEFF')`);
      assert.equal(intakeCalls.length, 1);
      assert.equal(intakeCalls[0].body.path, 'packages', prefix);
      assert.deepEqual(intakeCalls[0].body.order, { kind: 'packages', key }, prefix);
    } finally {
      await page.dispose();
    }
  }
});

test('AR <-> EN toggle cleanly retranslates consent, buttons, 429/409/400 errors, key:value summary, and split success code', async () => {
  await resetMocks();
  let step = 0;
  intakeHandler = (_call, res) => {
    step++;
    if (step === 1) {
      res.writeHead(409, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'KEY_CONFLICT' }));
      return;
    }
    if (step === 2) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'INVALID_EMAIL' }));
      return;
    }
    if (step === 3) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'INVALID_PHONE' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true, code: 'SMT-ABCDEF012345' }));
  };

  const page = await openSite('en', '#project');
  try {
    await completeBrief(page.cdp);
    await clickSend(page.cdp, 1, true);
    await waitForNoteOrDone(page.cdp, `/Request reference conflict/i.test(document.querySelector('#chat-in .chat-note[role="status"]')?.textContent || '')`);
    // Toggle EN -> AR: button, consent, error, and /privacy href must all revert to Arabic cleanly
    await page.cdp.eval(`document.getElementById('lang').click()`);
    await waitForNoteOrDone(page.cdp, `document.querySelector('#chat-in .consent a')?.getAttribute('href') === '/privacy'`);
    const arState = await getSummaryState(page.cdp);
    assert.match(arState.boxText, /أرسل للفريق/);
    assert.match(arState.boxText, /تعارض في مرجع الطلب\. يمكنك استخدام واتساب أو النسخ\./);
    assert.match(arState.boxText, /بإرسالك توافق على\s+سياسة الخصوصية\./);

    // Toggle back to EN: summary key:value labels (Idea/Vision/Notes) must translate without trailing colons in E
    await page.cdp.eval(`document.getElementById('lang').click()`);
    await waitForNoteOrDone(page.cdp, `document.querySelector('#chat-in .consent a')?.getAttribute('href') === '/en/privacy'`);
    const enSum = await page.cdp.eval(`document.querySelector('#chat-log .bot.sum')?.textContent || ''`);
    assert.match(enSum, /Idea:/);
    assert.match(enSum, /Vision:/);
    assert.match(enSum, /Notes:/);

    await clickSend(page.cdp, 1, true);
    await waitForNoteOrDone(page.cdp, `/Please check your email address/i.test(document.querySelector('#chat-in .chat-note[role="status"]')?.textContent || '')`);
    await clickSend(page.cdp, 1, true);
    await waitForNoteOrDone(page.cdp, `/Please check your WhatsApp number/i.test(document.querySelector('#chat-in .chat-note[role="status"]')?.textContent || '')`);
    await clickSend(page.cdp, 1, true);
    await waitForNoteOrDone(page.cdp, `document.getElementById('chat-log').textContent.includes('SMT-ABCDEF012345')`);

    const enDone = await page.cdp.eval(`document.querySelector('#chat-log .msg.bot:last-child')?.textContent || ''`);
    assert.match(enDone, /Your order reached the Samt team with tracking code:\s*SMT-ABCDEF012345\.\s*Our team will review it/);
    // Toggle EN -> AR after success: split nodes and track link must revert cleanly to Arabic
    await page.cdp.eval(`document.getElementById('lang').click()`);
    await waitForNoteOrDone(page.cdp, `document.querySelector('#chat-log a[href*="/track?c="]')?.getAttribute('href') === '/track?c=SMT-ABCDEF012345'`);
    const arDone = await page.cdp.eval(`document.querySelector('#chat-log .msg.bot:last-child')?.textContent || ''`);
    assert.match(arDone, /وصل طلبك إلى فريق سمت برقم متابعة:\s*SMT-ABCDEF012345\.\s*سيراجعه الفريق/);
    assert.match(arDone, /تابع طلبك/);
  } finally {
    await page.dispose();
  }
});

test('store cart: in-flight addition is preserved, Turnstile resets, stale code clears on new cart, and email is dir=ltr', async () => {
  await resetMocks();
  let releaseFirst;
  const firstGate = new Promise((r) => { releaseFirst = r; });
  let step = 0;
  intakeHandler = async (_call, res) => {
    step++;
    if (step === 1) {
      await firstGate;
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, code: 'SMT-AAAA00001111' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true, code: 'SMT-BBBB00002222' }));
  };

  const page = await openSite('ar', '#store', { mockTurnstile: true });
  try {
    assert.equal(await page.cdp.eval(`document.getElementById('c-email').getAttribute('dir')`), 'ltr');
    const tsBoxRight = await page.cdp.eval(`(() => { const el = document.createElement('div'); el.className = 'ts-box'; document.body.append(el); const r = getComputedStyle(el).right; el.remove(); return r; })()`);
    assert.equal(tsBoxRight, '12px', '.ts-box must anchor right:12px away from .drawer (left:0)');

    await page.cdp.eval(`(() => {
      window.STORE.add('p0');
      window.STORE.open();
      document.getElementById('c-name').value = 'أحمد';
      document.getElementById('c-email').value = 'ahmad@example.com';
      document.getElementById('c-note').value = 'ملاحظة أولى';
      document.getElementById('c-send').click();
    })()`);
    await waitForNoteOrDone(page.cdp, `document.getElementById('c-send').disabled`);
    // Add p1 while p0 submit is still in flight
    await page.cdp.eval(`window.STORE.add('p1')`);
    releaseFirst();
    await waitForNoteOrDone(page.cdp, `document.getElementById('c-msg').textContent.includes('SMT-AAAA00001111')`);

    assert.equal(await page.cdp.eval(`window.STORE.has('p0')`), false, 'submitted p0 removed');
    assert.equal(await page.cdp.eval(`window.STORE.has('p1')`), true, 'in-flight p1 must be preserved');
    assert.equal(intakeCalls[0].headers['x-samt-check'], 'ts-token-1');

    // Submit p1 and confirm Turnstile executed again with reset + second token
    await page.cdp.eval(`document.getElementById('c-send').click()`);
    await waitForNoteOrDone(page.cdp, `document.getElementById('c-msg').textContent.includes('SMT-BBBB00002222')`);
    assert.equal(intakeCalls[1].headers['x-samt-check'], 'ts-token-2');
    assert.equal((await page.cdp.eval('window.__tsCalls')).reset, 1);
    assert.equal(await page.cdp.eval(`document.getElementById('c-note').value`), '', 'note clears when cart empties');

    // Adding a new product to empty cart clears stale tracking code
    await page.cdp.eval(`window.STORE.add('p2')`);
    assert.equal(await page.cdp.eval(`document.getElementById('c-msg').textContent`), '');
  } finally {
    await page.dispose();
  }
});

test('Samt AI: forwards package order context, handles 429, keeps failed turn out of hist, and stops talking on reset', async () => {
  await resetMocks();
  chatHandler = (_call, res) => {
    if (chatCalls.length === 1) {
      res.writeHead(429, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'SLOW_DOWN' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true, answer: 'رد ناجح بعد المحاولة الأولى' }));
  };

  const page = await openSite('ar', '#services');
  try {
    await page.cdp.eval(`(() => {
      window.__brief.pack = 'المتقدمة ($300)';
      location.hash = '#ai';
    })()`);
    await page.cdp.eval(`new Promise((r) => setTimeout(r, 700))`);
    await page.cdp.eval(`(() => { const skip = document.querySelector('.ai-skip'); if (skip) skip.click(); })()`);
    await page.cdp.eval(`new Promise((r) => setTimeout(r, 150))`);

    await page.cdp.eval(`(() => { document.getElementById('ai-in').value = 'سؤال أول'; document.getElementById('ai-form').requestSubmit(); })()`);
    await waitForNoteOrDone(page.cdp, `/حاول بعد عشر دقائق أو استخدم واتساب/.test(document.getElementById('ai-log').textContent)`);
    assert.deepEqual(chatCalls[0].body.order, { kind: 'packages', key: 2 });
    const waHref = await page.cdp.eval(`document.querySelector('#ai-log a[href*="wa.me/962795195752"]')?.getAttribute('href') || ''`);
    assert.ok(waHref.includes(encodeURIComponent('سؤال أول')), 'WhatsApp fallback must encode visitor question');

    // Second question should NOT contain the unanswered failed turn
    await page.cdp.eval(`(() => { document.getElementById('ai-in').value = 'سؤال ثاني'; document.getElementById('ai-form').requestSubmit(); })()`);
    await waitForNoteOrDone(page.cdp, `document.getElementById('ai-log').textContent.includes('رد ناجح بعد المحاولة الأولى')`);
    assert.deepEqual(chatCalls[1].body.messages, [{ role: 'user', content: 'سؤال ثاني' }]);

    // Reset while slow request is in flight stops talking state
    chatHandler = () => { /* hang intentionally */ };
    await page.cdp.eval(`(() => { document.getElementById('ai-in').value = 'سؤال بطيء'; document.getElementById('ai-form').requestSubmit(); })()`);
    await waitForNoteOrDone(page.cdp, `document.getElementById('ai-octo').classList.contains('talk')`);
    await page.cdp.eval(`document.getElementById('ai-reset').click()`);
    assert.equal(await page.cdp.eval(`document.getElementById('ai-octo').classList.contains('talk')`), false);
  } finally {
    await page.dispose();
  }
});

test('samtPostJson aborts slow upstream on timeout and surfaces timeout error without arrived wording', async () => {
  await resetMocks();
  const page = await openSite('ar', '#project');
  try {
    const out = await page.cdp.eval(`(async () => {
      const orig = window.fetch;
      window.fetch = (_u, opts) => new Promise((_res, rej) => {
        opts.signal.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' })));
      });
      try {
        await samtPostJson('/api/intake', { x: 1 }, 40);
        return { ok: true };
      } catch (e) {
        return { ok: false, msg: samtIntakeError(null, e) };
      } finally {
        window.fetch = orig;
      }
    })()`);
    assert.equal(out.ok, false);
    assert.match(out.msg, /استغرق الخادم وقتاً طويلاً/);
    assert.doesNotMatch(out.msg, /وصل/);
  } finally {
    await page.dispose();
  }
});
