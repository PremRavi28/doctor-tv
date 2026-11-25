// /test — opened on a real TV to see whether its browser can run the display.
// Plain DOM, no React, so it still reports even if the main page cannot start.
// JS checks run after the legacy polyfills load, i.e. they answer "will our app work here".

const OLDEST_SUPPORTED_CHROME = 53;

interface Check { name: string; ok: boolean; detail?: string; required: boolean }

function chromeVersion(): number {
  const match = /Chrome\/(\d+)/.exec(navigator.userAgent);
  return match ? parseInt(match[1], 10) : 0;
}

function cssSupports(property: string, value: string): boolean {
  const css = (window as Window & { CSS?: { supports?: (p: string, v: string) => boolean } }).CSS;
  if (css && css.supports) return css.supports(property, value);
  const probe = document.createElement('div').style as CSSStyleDeclaration & Record<string, string>;
  probe.cssText = property + ':' + value;
  return probe.length > 0;
}

function browserChecks(): Check[] {
  const version = chromeVersion();
  return [
    { name: 'Chrome version', ok: version >= OLDEST_SUPPORTED_CHROME, detail: version ? String(version) : 'not Chrome-based', required: false },
    { name: 'Flexbox layout', ok: cssSupports('display', 'flex') && cssSupports('flex-wrap', 'wrap'), required: true },
    { name: 'CSS variables', ok: cssSupports('--probe', '1'), required: true },
    { name: 'Scaling (transform)', ok: cssSupports('transform', 'scale(0.5)'), required: true },
    { name: 'calc()', ok: cssSupports('width', 'calc(10px + 1%)'), required: true },
    { name: 'Photo cropping (object-fit)', ok: cssSupports('object-fit', 'cover'), required: false },
    { name: 'Gradients', ok: cssSupports('background', 'radial-gradient(circle, #fff, #000)'), required: false },
    { name: 'Animations', ok: cssSupports('animation', 'x 1s infinite'), required: false },
    { name: 'fetch', ok: typeof window.fetch === 'function', required: true },
    { name: 'Promise', ok: typeof Promise === 'function', required: true },
    { name: 'URLSearchParams', ok: typeof URLSearchParams === 'function', required: true },
  ];
}

function timedFetch(url: string): Promise<{ ok: boolean; ms: number; date: string }> {
  const started = Date.now();
  return fetch(url, { cache: 'no-store' })
    .then((res) => ({ ok: res.ok, ms: Date.now() - started, date: res.headers.get('Date') || '' }))
    .catch(() => ({ ok: false, ms: Date.now() - started, date: '' }));
}

function row(table: HTMLTableElement, check: Check): void {
  const tr = table.insertRow();
  const mark = tr.insertCell();
  mark.textContent = check.ok ? '✔' : check.required ? '✘' : '!';
  mark.style.color = check.ok ? '#14663a' : check.required ? '#b42318' : '#9a6700';
  mark.style.fontWeight = '800';
  mark.style.paddingRight = '16px';
  tr.insertCell().textContent = check.name;
  const detail = tr.insertCell();
  detail.textContent = check.detail || '';
  detail.style.color = '#5b6675';
  detail.style.paddingLeft = '16px';
}

function render(checks: Check[]): void {
  const report = document.getElementById('report');
  if (!report) return;
  report.textContent = '';
  document.body.style.cssText = 'margin:0;padding:32px;background:#f4f6f9;color:#101820;font:24px/1.5 Arial,sans-serif';

  const failed = checks.filter((c) => c.required && !c.ok);
  const verdict = document.createElement('h1');
  verdict.textContent = failed.length === 0 ? 'This TV can run the doctor display' : 'This TV cannot run the doctor display';
  verdict.style.color = failed.length === 0 ? '#14663a' : '#b42318';
  report.appendChild(verdict);

  const table = document.createElement('table');
  checks.forEach((c) => row(table, c));
  report.appendChild(table);

  const ua = document.createElement('p');
  ua.textContent = navigator.userAgent;
  ua.style.cssText = 'margin-top:24px;font-size:16px;color:#5b6675;word-wrap:break-word';
  report.appendChild(ua);
}

function screenInfo(): Check {
  const w = window.innerWidth;
  const h = window.innerHeight;
  return {
    name: 'Screen',
    ok: true,
    detail: w + ' × ' + h + ' at ' + (window.devicePixelRatio || 1) + 'x, ' + (w >= h ? 'sideways' : 'upright'),
    required: false,
  };
}

const checks = browserChecks();
checks.push(screenInfo());
render(checks);

timedFetch('/health').then((health) => {
  checks.push({ name: 'Reaches the display server', ok: health.ok, detail: health.ok ? health.ms + ' ms' : 'no answer', required: true });
  if (health.date) {
    const skewSeconds = Math.round((Date.now() - new Date(health.date).getTime()) / 1000);
    // Informational only: the display uses the server's clock, not the TV's.
    checks.push({ name: 'TV clock vs server', ok: Math.abs(skewSeconds) < 120, detail: (skewSeconds >= 0 ? '+' : '') + skewSeconds + ' s', required: false });
  }
  render(checks);
});
