import { escapeHtml, formatCount, formatUtcTimestamp } from "./html.ts";
import type { ChannelSnapshotData } from "./repository.ts";

export const WATERMARK_TEXT = "ChannelScope • نسخة مجانية";

function formatSubscribers(data: ChannelSnapshotData): string {
  const { subscribers, subscribersRaw } = data.snapshot;
  if (subscribers !== null) {
    return subscribersRaw ? `${escapeHtml(subscribersRaw)} (${formatCount(subscribers)})` : formatCount(subscribers);
  }
  return subscribersRaw ? escapeHtml(subscribersRaw) : "—";
}

function renderPostRows(data: ChannelSnapshotData): string {
  if (data.posts.length === 0) {
    return `<tr><td colspan="4" class="empty">لا توجد منشورات عامة محفوظة لهذه القناة حتى الآن.</td></tr>`;
  }

  return data.posts
    .slice(0, 10)
    .map((post, index) => {
      const date = post.postedAt ? escapeHtml(post.postedAt.slice(0, 10)) : "—";
      const views =
        post.viewsRaw !== null
          ? escapeHtml(post.viewsRaw)
          : post.views !== null
            ? formatCount(post.views)
            : "—";
      const contentType = post.hasText ? "نص" : "وسائط";
      const language = post.hasArabic ? "عربي" : "غير عربي";
      return `<tr>
        <td class="num">${index + 1}</td>
        <td dir="ltr">${date}</td>
        <td dir="ltr" class="num">${views}</td>
        <td>${contentType} · ${language}</td>
      </tr>`;
    })
    .join("\n");
}

export interface MediaKitRenderOptions {
  /** Default true: free public page with a prominent watermark. False for active Pro-linked channels. */
  watermark?: boolean;
  /** Public bot URL used in the free-page growth CTA (defaults to the production bot). */
  botUrl?: string;
  /** Public URL of this Media Kit page, used for the one-click Telegram share link. */
  pageUrl?: string;
  /** True when the channel has a verified ownership claim (shows the verified badge). */
  verified?: boolean;
}

/**
 * Public Media Kit page. Free channels always carry an unmistakable watermark;
 * channels linked to an active Pro subscriber are rendered clean (no watermark markup at all).
 * Returns HTML only when the channel has not opted out (caller must check optedOutAt).
 */
export function renderMediaKitPage(data: ChannelSnapshotData, options: MediaKitRenderOptions = {}): string {
  const watermark = options.watermark !== false;
  const botBase = (options.botUrl?.trim() || "https://t.me/ChannelScopeeBot").replace(/\/+$/, "");
  const botUrl = escapeHtml(botBase);
  const botStartUrl = (payload: string): string =>
    `${botBase}${botBase.includes("?") ? "&" : "?"}start=${encodeURIComponent(payload)}`;
  const pageUrlRaw = options.pageUrl?.trim() ?? "";
  const shareUrl = pageUrlRaw
    ? `https://t.me/share/url?url=${encodeURIComponent(pageUrlRaw)}&text=${encodeURIComponent(`Media Kit قناة ${data.snapshot.title} على ChannelScope`)}`
    : "";
  const { channel, snapshot, stats } = data;
  const title = escapeHtml(snapshot.title);
  const username = escapeHtml(channel.username);
  const subscribersText = formatSubscribers(data);
  const avgViewsText = stats.avgViews === null ? "—" : formatCount(stats.avgViews);
  const postsCountText = formatCount(snapshot.postsCount);
  const coverageText =
    snapshot.postsCount === 0 ? "—" : `${(stats.viewsCoverageRate * 100).toFixed(1)}%`;
  const updatedText = formatUtcTimestamp(snapshot.capturedAt);
  const watermarkSpans = watermark
    ? Array.from({ length: 24 }, () => `<span>${WATERMARK_TEXT}</span>`).join("")
    : "";
  const postRows = renderPostRows(data);

  const pageTitle = watermark
    ? `${title} — Media Kit (نسخة مجانية) | ChannelScope`
    : `${title} — Media Kit (Pro) | ChannelScope`;
  const watermarkCss = watermark
    ? `  .watermark-layer {
    position: fixed;
    inset: -15%;
    z-index: 50;
    display: flex;
    flex-wrap: wrap;
    gap: 56px 18px;
    align-content: center;
    justify-content: center;
    transform: rotate(-24deg);
    opacity: 0.085;
    pointer-events: none;
    user-select: none;
    overflow: hidden;
  }
  .watermark-layer span {
    font-size: 30px;
    font-weight: 900;
    white-space: nowrap;
    color: #0b1220;
  }
  .watermark-badge {
    background: #fff4d6;
    color: #6a4a00;
    border: 1px solid #edcf86;
    border-radius: 999px;
    padding: 6px 14px;
    font-size: 13px;
    font-weight: 700;
  }
  .watermark-line {
    text-align: center;
    color: #8a6a16;
    font-weight: 700;
    font-size: 12.5px;
    margin-top: 6px;
  }
`
    : "";
  const watermarkPrintCss = watermark ? "    .watermark-layer { opacity: 0.12; }\n" : "";
  const watermarkLayerHtml = watermark
    ? `\n  <div class="watermark-layer" aria-hidden="true">${watermarkSpans}</div>`
    : "";
  const freeBadge = watermark
    ? `<div class="watermark-badge">💧 نسخة مجانية بعلامة مائية</div>`
    : `<div class="pro-badge">✨ Pro</div>`;
  const verifiedBadge = options.verified
    ? `<div class="pro-badge verified-badge">✅ ملكية موثّقة</div>`
    : "";
  const badgeHtml = `<div class="badges">${freeBadge}${verifiedBadge}</div>`;
  const footerText = watermark
    ? "تم إنشاء هذه الصفحة تلقائيًا بواسطة ChannelScope — Media Kit مجاني."
    : "تم إنشاء هذه الصفحة تلقائيًا بواسطة ChannelScope — Media Kit Pro.";
  const shareButton = shareUrl
    ? `<a class="growth-share" href="${escapeHtml(shareUrl)}" rel="noopener">📤 شارك الصفحة</a>`
    : "";
  const footerGrowth = watermark
    ? `\n      <div class="watermark-line">💧 ${WATERMARK_TEXT} — البيانات تقديرية وقابلة للتغير وقد لا تشمل جميع المنشورات.</div>
      <div class="growth-actions">
        <a class="growth-cta" href="${escapeHtml(botStartUrl(`ads_${channel.username}`))}" rel="noopener">📣 أعلن في هذه القناة</a>
        <a class="growth-share" href="${escapeHtml(botStartUrl(`monetize_${channel.username}`))}" rel="noopener">💰 هذه قناتك؟ سجّلها</a>
        <a class="growth-share" href="${escapeHtml(botStartUrl(`claim_${channel.username}`))}" rel="noopener">🔐 وثّق الملكية</a>
      </div>
      <div class="growth-actions">
        <a class="growth-cta" href="${botUrl}" rel="noopener">🚀 هل لديك قناة كريبتو؟ أنشئ Media Kit لقناتك في 30 ثانية</a>
        ${shareButton}
      </div>
      <span class="growth-note">إزالة العلامة المائية متاحة عبر اشتراك Pro في البوت.</span>`
    : `\n      <div class="growth-actions">
        <a class="growth-share" href="${escapeHtml(botStartUrl(`ads_${channel.username}`))}" rel="noopener">📣 أعلن في هذه القناة</a>
        ${shareButton}
      </div>`;

  return `<!doctype html>
<html lang="ar" dir="rtl">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="robots" content="noindex, nofollow" />
<title>${pageTitle}</title>
<style>
  :root {
    --navy: #0b1220;
    --navy-2: #131e33;
    --gold: #d8a326;
    --ink: #162033;
    --muted: #5b6780;
    --line: #e3e8f2;
    --bg: #f5f7fb;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    font-family: "Segoe UI", Tahoma, Arial, sans-serif;
    background: var(--bg);
    color: var(--ink);
    line-height: 1.65;
  }
${watermarkCss}  .pro-badge {
    background: #e7f7ee;
    color: #0d5c35;
    border: 1px solid #a7dfbe;
    border-radius: 999px;
    padding: 6px 14px;
    font-size: 13px;
    font-weight: 700;
  }
  .badges { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
  .verified-badge { background: #dff3ff; color: #0b4f7a; border-color: #9fd3f2; }
  .growth-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    justify-content: center;
    align-items: center;
    margin-top: 10px;
  }
  .growth-cta {
    display: inline-block;
    background: #0b1220;
    color: #fff !important;
    text-decoration: none;
    border-radius: 12px;
    padding: 11px 18px;
    font-weight: 800;
    font-size: 13.5px;
  }
  .growth-share {
    display: inline-block;
    background: #fff;
    color: #0b1220 !important;
    text-decoration: none;
    border: 1px solid #d9c68b;
    border-radius: 12px;
    padding: 11px 18px;
    font-weight: 800;
    font-size: 13.5px;
  }
  .growth-note {
    display: block;
    color: #6a4a00;
    font-weight: 600;
    font-size: 12px;
    margin-top: 6px;
  }
  .page {
    position: relative;
    z-index: 1;
    max-width: 980px;
    margin: 0 auto;
    padding: 26px 18px 44px;
  }
  .topbar {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 12px;
    flex-wrap: wrap;
    margin-bottom: 18px;
  }
  .brand { font-weight: 800; color: var(--navy); letter-spacing: 0.2px; }
  .brand small { color: var(--muted); font-weight: 600; }
  .hero {
    background: linear-gradient(135deg, var(--navy), var(--navy-2));
    color: #fff;
    border-radius: 20px;
    padding: 28px 26px;
    box-shadow: 0 16px 40px rgba(11, 18, 32, 0.18);
  }
  .hero h1 { margin: 0 0 6px; font-size: 28px; line-height: 1.3; }
  .hero .handle { color: #c9d4e8; direction: ltr; display: inline-block; unicode-bidi: embed; }
  .hero .meta { color: #aebbd3; font-size: 13px; margin-top: 10px; }
  .stats {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
    gap: 12px;
    margin-top: 18px;
  }
  .stat {
    background: rgba(255, 255, 255, 0.08);
    border: 1px solid rgba(255, 255, 255, 0.14);
    border-radius: 14px;
    padding: 14px;
  }
  .stat .label { color: #b9c6dd; font-size: 12px; }
  .stat .value { font-size: 22px; font-weight: 800; margin-top: 2px; }
  .section {
    background: #fff;
    border: 1px solid var(--line);
    border-radius: 18px;
    padding: 20px;
    margin-top: 16px;
    box-shadow: 0 6px 18px rgba(16, 30, 54, 0.04);
  }
  .section h2 { margin: 0 0 12px; font-size: 18px; color: var(--navy); }
  table { width: 100%; border-collapse: collapse; font-size: 14px; }
  th, td { padding: 10px 8px; border-bottom: 1px solid var(--line); text-align: right; }
  th { color: var(--muted); font-weight: 700; font-size: 12px; background: #f9fbff; }
  td.num, th.num { font-variant-numeric: tabular-nums; }
  tr:last-child td { border-bottom: none; }
  td.empty { text-align: center; color: var(--muted); padding: 22px 8px; }
  .note { color: var(--muted); font-size: 12.5px; margin-top: 10px; }
  .footer {
    text-align: center;
    color: var(--muted);
    font-size: 12px;
    margin-top: 22px;
  }
  @media print {
    body { background: #fff; }
${watermarkPrintCss}    .hero { box-shadow: none; }
  }
</style>
</head>
<body>${watermarkLayerHtml}
  <div class="page">
    <div class="topbar">
      <div class="brand">ChannelScope <small>· Media Kit</small></div>
      ${badgeHtml}
    </div>

    <header class="hero">
      <h1>${title}</h1>
      <div class="handle">@${username}</div>
      <div class="meta">آخر تحديث للبيانات: ${escapeHtml(updatedText)} · المصدر: t.me/s (عام)</div>
      <div class="stats">
        <div class="stat"><div class="label">المشتركون</div><div class="value">${subscribersText}</div></div>
        <div class="stat"><div class="label">متوسط المشاهدات للمنشور</div><div class="value">${avgViewsText}</div></div>
        <div class="stat"><div class="label">المنشورات المحللة</div><div class="value">${postsCountText}</div></div>
        <div class="stat"><div class="label">تغطية عدّاد المشاهدات</div><div class="value">${coverageText}</div></div>
      </div>
    </header>

    <section class="section">
      <h2>لمحة سريعة عن النشاط</h2>
      <table>
        <tbody>
          <tr><th>آخر منشور محفوظ</th><td>${escapeHtml(formatUtcTimestamp(stats.latestPostAt))}</td></tr>
          <tr><th>منشورات تحتوي نصًا</th><td>${formatCount(stats.textPosts)} من ${postsCountText}</td></tr>
          <tr><th>منشورات تحتوي نصًا عربيًا</th><td>${formatCount(stats.arabicPosts)} من ${postsCountText}</td></tr>
          <tr><th>عدد المنشورات ذات عدّاد مشاهدات</th><td>${formatCount(snapshot.viewsCovered)} من ${postsCountText}</td></tr>
        </tbody>
      </table>
    </section>

    <section class="section">
      <h2>أحدث المنشورات العامة (إحصاءات فقط)</h2>
      <table>
        <thead>
          <tr><th>#</th><th>التاريخ (UTC)</th><th>المشاهدات</th><th>النوع</th></tr>
        </thead>
        <tbody>
          ${postRows}
        </tbody>
      </table>
      <p class="note">لا تُعرض نصوص الرسائل كاملةً؛ هذه الصفحة تعرض إحصاءات ومقتطفات وصفية فقط من المعاينة العامة <code>t.me/s</code>.</p>
    </section>

    <footer class="footer">
      <div>${footerText}</div>${footerGrowth}
    </footer>
  </div>
</body>
</html>`;
}
