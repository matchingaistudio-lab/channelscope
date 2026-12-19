/** Shared static-site stylesheet and Cloudflare Pages headers (inlined into site/dist/assets). */

export const SITE_STYLESHEET = `:root {
  --navy: #0b1220;
  --navy-2: #131e33;
  --gold: #d8a326;
  --gold-soft: #fff4d6;
  --ink: #162033;
  --muted: #5b6780;
  --line: #e3e8f2;
  --bg: #f5f7fb;
  --green: #0d7a45;
  --red: #b42318;
}
* { box-sizing: border-box; }
html { scroll-behavior: smooth; }
body {
  margin: 0;
  font-family: "Segoe UI", Tahoma, Arial, sans-serif;
  background: var(--bg);
  color: var(--ink);
  line-height: 1.7;
}
a { color: #1b4b9b; text-decoration: none; }
a:hover { text-decoration: underline; }
code {
  direction: ltr;
  display: inline-block;
  unicode-bidi: embed;
  background: #eef2f9;
  border: 1px solid var(--line);
  border-radius: 6px;
  padding: 0 6px;
  font-size: 0.92em;
}
.site-shell { min-height: 100vh; display: flex; flex-direction: column; }
.site-header {
  max-width: 1080px;
  width: 100%;
  margin: 0 auto;
  padding: 20px 18px 8px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}
.brand { font-size: 21px; font-weight: 900; color: var(--navy); letter-spacing: 0.2px; }
.brand span { color: var(--gold); }
.brand:hover { text-decoration: none; }
.site-nav { display: flex; gap: 16px; font-weight: 700; font-size: 14px; }
.site-nav a { color: var(--navy); }
main { flex: 1; width: 100%; max-width: 1080px; margin: 0 auto; padding: 12px 18px 36px; }
.hero {
  background: linear-gradient(135deg, var(--navy), var(--navy-2));
  color: #fff;
  border-radius: 22px;
  padding: 30px 28px;
  box-shadow: 0 18px 44px rgba(11, 18, 32, 0.18);
}
.hero h1 { margin: 8px 0 10px; font-size: clamp(26px, 4vw, 38px); line-height: 1.3; }
.eyebrow {
  display: inline-block;
  background: rgba(216, 163, 38, 0.18);
  border: 1px solid rgba(216, 163, 38, 0.45);
  color: #ffd97a;
  border-radius: 999px;
  padding: 4px 12px;
  font-size: 12.5px;
  font-weight: 700;
}
.lead { color: #d4deef; font-size: 16.5px; max-width: 660px; margin: 0 0 18px; }
.hero-note { color: #aebbd3; font-size: 13px; margin: 14px 0 0; }
.hero-actions { display: flex; flex-wrap: wrap; gap: 10px; }
.center-actions { justify-content: center; }
.hero-home { display: grid; grid-template-columns: 1.35fr 0.9fr; gap: 26px; align-items: center; }
.hero-steps { display: grid; gap: 10px; }
.step {
  background: rgba(255, 255, 255, 0.07);
  border: 1px solid rgba(255, 255, 255, 0.14);
  border-radius: 14px;
  padding: 12px 14px;
  display: flex;
  gap: 12px;
  align-items: flex-start;
}
.step-num {
  flex: 0 0 auto;
  width: 28px;
  height: 28px;
  border-radius: 999px;
  background: var(--gold);
  color: #231800;
  font-weight: 900;
  display: grid;
  place-items: center;
  font-size: 14px;
}
.step strong { display: block; font-size: 14px; }
.step span { color: #b9c6dd; font-size: 12.5px; line-height: 1.55; display: block; }
.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  border-radius: 12px;
  padding: 11px 18px;
  font-weight: 800;
  font-size: 14.5px;
  transition: transform 0.15s ease, opacity 0.15s ease;
}
.btn:hover { text-decoration: none; transform: translateY(-1px); opacity: 0.95; }
.btn-gold { background: var(--gold); color: #1f1600; }
.btn-ghost { background: rgba(255, 255, 255, 0.1); color: #fff; border: 1px solid rgba(255, 255, 255, 0.25); }
.section .btn-ghost, .cta-card .btn-ghost { color: var(--navy); border-color: var(--line); background: #fff; }
.summary-strip {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
  gap: 12px;
  margin-top: 16px;
}
.summary-item {
  background: #fff;
  border: 1px solid var(--line);
  border-radius: 14px;
  padding: 13px 15px;
  box-shadow: 0 6px 18px rgba(16, 30, 54, 0.04);
}
.summary-item .label { color: var(--muted); font-size: 12px; }
.summary-item .value { font-size: 20px; font-weight: 800; color: var(--navy); }
.section {
  background: #fff;
  border: 1px solid var(--line);
  border-radius: 18px;
  padding: 20px;
  margin-top: 16px;
  box-shadow: 0 6px 18px rgba(16, 30, 54, 0.04);
}
.section h2 { margin: 0 0 6px; font-size: 19px; color: var(--navy); }
.section-sub, .note { color: var(--muted); font-size: 12.8px; margin: 0 0 12px; }
.table-wrap { overflow-x: auto; }
table { width: 100%; border-collapse: collapse; font-size: 14px; }
th, td { padding: 10px 8px; border-bottom: 1px solid var(--line); text-align: right; vertical-align: middle; }
th { color: var(--muted); font-weight: 700; font-size: 12px; background: #f9fbff; white-space: nowrap; }
td.num, th.num { font-variant-numeric: tabular-nums; white-space: nowrap; }
tr:last-child td { border-bottom: none; }
td.empty { text-align: center; color: var(--muted); padding: 24px 8px; }
.channel-link { display: inline-flex; flex-direction: column; color: var(--navy); }
.channel-link:hover { text-decoration: none; }
.channel-link:hover strong { color: #1b4b9b; }
.channel-link strong { font-size: 14.5px; }
.channel-link span { color: var(--muted); font-size: 12px; }
.rank { font-weight: 900; color: var(--gold); font-size: 16px; }
.pos { color: var(--green); font-weight: 700; }
.neg { color: var(--red); font-weight: 700; }
.hero-channel { display: grid; gap: 18px; }
.channel-handle { color: #c9d4e8; direction: ltr; display: inline-block; unicode-bidi: embed; margin: 0; }
.hero-meta { color: #aebbd3; font-size: 13px; margin: 8px 0 0; }
.verified-badge {
  display: inline-block;
  margin: 8px 0 0;
  background: #e7f7ee;
  color: #0d5c35;
  border: 1px solid #a7dfbe;
  border-radius: 999px;
  padding: 4px 12px;
  font-size: 12.5px;
  font-weight: 800;
}
.verified-mark { color: #16935a; margin-inline-start: 4px; font-size: 12px; }
.index-note {
  display: inline-block;
  margin: 10px 0 0;
  background: rgba(255, 255, 255, 0.1);
  border: 1px solid rgba(255, 255, 255, 0.2);
  border-radius: 10px;
  padding: 6px 11px;
  font-size: 12.5px;
  color: #e7edf8;
}
.stats-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(155px, 1fr));
  gap: 12px;
}
.stat {
  background: rgba(255, 255, 255, 0.08);
  border: 1px solid rgba(255, 255, 255, 0.14);
  border-radius: 14px;
  padding: 13px 14px;
}
.stat .label { color: #b9c6dd; font-size: 12px; }
.stat .value { font-size: 20px; font-weight: 800; margin-top: 2px; }
.breadcrumb { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; color: var(--muted); font-size: 13px; margin: 4px 2px 12px; }
.breadcrumb a { color: var(--navy); font-weight: 700; }
.kv-table th { width: 42%; background: #fff; color: var(--muted); font-size: 13px; }
.cta-card {
  background: linear-gradient(135deg, #fff8e8, #fff);
  border: 1px solid #f0dca8;
  border-radius: 18px;
  padding: 22px;
  margin-top: 16px;
}
.cta-card h2 { margin: 0 0 6px; color: var(--navy); font-size: 19px; }
.cta-card p { margin: 0 0 14px; color: #4a566d; }
.cta-card .hero-actions { margin-bottom: 10px; }
.site-footer {
  max-width: 1080px;
  width: 100%;
  margin: 0 auto;
  padding: 14px 18px 30px;
  text-align: center;
  color: var(--muted);
  font-size: 12px;
}
.site-footer p { margin: 4px 0; }
.muted { color: var(--muted); }
.empty-page { max-width: 620px; margin: 48px auto; text-align: center; background: #fff; border: 1px solid var(--line); border-radius: 18px; padding: 30px; }
.empty-page h1 { margin: 0 0 8px; color: var(--navy); }
.site-nav { flex-wrap: wrap; row-gap: 6px; }
.hero-page { display: grid; grid-template-columns: 1.35fr 0.75fr; gap: 26px; align-items: center; }
.hero-proof { display: grid; gap: 10px; }
.proof-item {
  background: rgba(255, 255, 255, 0.08);
  border: 1px solid rgba(255, 255, 255, 0.14);
  border-radius: 14px;
  padding: 12px 15px;
}
.proof-item strong { display: block; font-size: 23px; font-weight: 900; color: #ffd97a; }
.proof-item span { color: #c5d0e3; font-size: 12.5px; }
.doors { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; margin-top: 18px; }
.door-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  background: #fff;
  border: 1px solid var(--line);
  border-top: 4px solid var(--gold);
  border-radius: 18px;
  padding: 20px;
  color: var(--ink);
  box-shadow: 0 6px 18px rgba(16, 30, 54, 0.04);
  transition: transform 0.15s ease, box-shadow 0.15s ease;
}
.door-card:hover { text-decoration: none; transform: translateY(-2px); box-shadow: 0 12px 28px rgba(16, 30, 54, 0.1); }
.door-card h2 { margin: 0; font-size: 19px; color: var(--navy); }
.door-card p { margin: 0; color: var(--muted); font-size: 14px; }
.door-tag {
  align-self: flex-start;
  background: var(--gold-soft);
  color: #6a4a00;
  border: 1px solid #f0dca8;
  border-radius: 999px;
  padding: 3px 11px;
  font-size: 12px;
  font-weight: 800;
}
.door-stats { color: var(--navy); font-weight: 800; font-size: 13px; }
.door-link { color: #1b4b9b; font-weight: 800; font-size: 14px; margin-top: auto; }
.door-monetize { border-top-color: #2f7d59; }
.door-monetize .door-tag { background: #e8f6ee; color: #0d5c35; border-color: #b9e2cb; }
.validation-banner {
  margin-top: 16px;
  background: #fff8e8;
  border: 1px solid #f0dca8;
  border-radius: 14px;
  padding: 12px 16px;
  color: #5f4700;
  font-size: 13px;
  line-height: 1.7;
}
.validation-banner strong { color: #3f2f00; }
.channel-cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 14px; }
.channel-card {
  border: 1px solid var(--line);
  border-radius: 16px;
  padding: 16px;
  background: linear-gradient(180deg, #fff, #fbfcff);
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.channel-card-head { display: flex; flex-direction: column; gap: 2px; }
.channel-card-head h3 { margin: 0; font-size: 16px; color: var(--navy); }
.channel-card-head .handle { color: var(--muted); font-size: 12px; direction: ltr; align-self: flex-start; }
.channel-metrics { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
.channel-metrics div { background: #f6f8fc; border: 1px solid var(--line); border-radius: 10px; padding: 8px 10px; }
.channel-metrics span { display: block; color: var(--muted); font-size: 11.5px; }
.channel-metrics strong { font-size: 15px; color: var(--navy); }
.channel-card-actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: auto; }
.btn-sm { padding: 8px 12px; font-size: 13px; border-radius: 10px; }
.btn-outline { background: #fff; color: var(--navy); border: 1px solid var(--line); }
.feature-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 12px; }
.feature { background: #f9fbff; border: 1px solid var(--line); border-radius: 14px; padding: 15px; }
.feature h3 { margin: 0 0 4px; font-size: 15px; color: var(--navy); }
.feature p { margin: 0; color: var(--muted); font-size: 13px; }
.steps-list { margin: 0; padding: 0; list-style: none; display: grid; gap: 10px; }
.steps-list li {
  display: flex;
  gap: 12px;
  align-items: flex-start;
  background: #f9fbff;
  border: 1px solid var(--line);
  border-radius: 12px;
  padding: 12px 14px;
}
.steps-list strong { display: block; color: var(--navy); font-size: 14px; }
.steps-list span { color: var(--muted); font-size: 13px; }
.price-grid { display: grid; grid-template-columns: 1fr 1.2fr; gap: 14px; align-items: stretch; }
.price-card {
  background: linear-gradient(135deg, var(--navy), var(--navy-2));
  color: #fff;
  border-radius: 18px;
  padding: 22px;
  display: grid;
  gap: 10px;
  align-content: start;
}
.price-card h3 { margin: 0; font-size: 18px; color: #ffd97a; }
.price-card .price { font-size: 34px; font-weight: 900; line-height: 1.2; }
.price-card .price small { font-size: 14px; font-weight: 600; color: #c5d0e3; }
.price-card ul { margin: 0; padding-inline-start: 18px; color: #d4deef; font-size: 13.5px; line-height: 1.9; }
.muted-card { background: #f9fbff; border: 1px solid var(--line); border-radius: 18px; padding: 20px; }
.muted-card h3 { margin: 0 0 6px; color: var(--navy); font-size: 17px; }
.muted-card p { margin: 0 0 10px; color: var(--muted); font-size: 13.5px; }
.hero-actions.channel-hero-actions { margin-top: 14px; }
@media (max-width: 820px) {
  .hero-home, .hero-page, .doors, .price-grid { grid-template-columns: 1fr; }
  .hero { padding: 24px 20px; }
}
@media (prefers-reduced-motion: reduce) {
  html { scroll-behavior: auto; }
  .btn { transition: none; }
}
`;

export const SITE_HEADERS = `/*
  X-Content-Type-Options: nosniff
  Referrer-Policy: strict-origin-when-cross-origin
  X-Frame-Options: DENY
  Permissions-Policy: camera=(), microphone=(), geolocation=()
  Content-Security-Policy: default-src 'self'; style-src 'self'; img-src 'self' data:; base-uri 'self'; form-action 'none'; frame-ancestors 'none'
`;
