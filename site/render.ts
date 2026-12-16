import { escapeHtml, formatCount, formatUtcTimestamp } from "../worker/src/html.ts";
import {
  HOME_LEADERBOARD_LIMIT,
  INDEXABLE_MIN_SNAPSHOTS,
  displayCount,
  formatRate,
  type RankedChannel,
  type SiteData,
  type SiteChannel,
} from "./model.ts";
import { SITE_HEADERS, SITE_STYLESHEET } from "./styles.ts";

/**
 * Static HTML renderers for ChannelScope (Day 5).
 * Every public page is Arabic RTL, self-contained HTML with an external stylesheet.
 * Channel pages below 7 PASS snapshots carry `<meta name="robots" content="noindex, nofollow">`.
 */

export interface SiteRenderOptions {
  baseUrl: string;
  botUrl: string;
}

interface LayoutInput extends SiteRenderOptions {
  title: string;
  description: string;
  canonicalUrl: string | null;
  robots: string;
  updatedAt: string;
  body: string;
}

export function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function channelPath(channel: Pick<SiteChannel, "username">): string {
  return `/c/${channel.username}/`;
}

function channelUrl(baseUrl: string, channel: Pick<SiteChannel, "username">): string {
  return `${baseUrl}/c/${channel.username}/`;
}

function toIsoTimestamp(iso: string, fallback: string): string {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : fallback;
}

function renderLayout(input: LayoutInput): string {
  const canonical = input.canonicalUrl
    ? `\n<link rel="canonical" href="${escapeHtml(input.canonicalUrl)}" />`
    : "";
  const ogUrl = input.canonicalUrl ?? input.baseUrl;
  return `<!doctype html>
<html lang="ar" dir="rtl">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="robots" content="${escapeHtml(input.robots)}" />
<title>${escapeHtml(input.title)}</title>
<meta name="description" content="${escapeHtml(input.description)}" />
<meta property="og:type" content="website" />
<meta property="og:site_name" content="ChannelScope" />
<meta property="og:title" content="${escapeHtml(input.title)}" />
<meta property="og:description" content="${escapeHtml(input.description)}" />
<meta property="og:url" content="${escapeHtml(ogUrl)}" />
<meta name="twitter:card" content="summary" />${canonical}
<link rel="stylesheet" href="/assets/style.css" />
</head>
<body>
<div class="site-shell">
  <header class="site-header">
    <a class="brand" href="/">Channel<span>Scope</span></a>
    <nav class="site-nav" aria-label="التنقل">
      <a href="/">الرئيسية</a>
      <a href="${escapeHtml(input.botUrl)}" rel="noopener">البوت</a>
    </nav>
  </header>
  <main>
${input.body}
  </main>
  <footer class="site-footer">
    <p>ChannelScope — تحليلات قنوات الكريبتو العربية على تيليجرام.</p>
    <p class="muted">البيانات من المعاينات العامة <code>t.me/s</code> وتقديرية وقابلة للتغير. لا نخزن نصوص الرسائل. آخر تحديث للموقع: ${escapeHtml(formatUtcTimestamp(input.updatedAt))}.</p>
    <p class="muted">ChannelScope غير تابع لتيليجرام.</p>
  </footer>
</div>
</body>
</html>`;
}

function subscribersHtml(channel: SiteChannel): string {
  if (channel.subscribers !== null) {
    return channel.subscribersRaw
      ? `${escapeHtml(channel.subscribersRaw)} (${formatCount(channel.subscribers)})`
      : formatCount(channel.subscribers);
  }
  return channel.subscribersRaw ? escapeHtml(channel.subscribersRaw) : "—";
}

function coverageText(channel: SiteChannel): string {
  if (channel.latestSnapshot.postsCount === 0) return "—";
  return formatRate(channel.stats.viewsCoverageRate);
}

function growthClass(rate: number | null): string {
  if (rate === null || rate === 0) return "";
  return rate > 0 ? "pos" : "neg";
}

function renderLeaderboardRows(ranked: RankedChannel[]): string {
  if (ranked.length === 0) {
    return `<tr><td colspan="6" class="empty">لا توجد بيانات كافية لعرض الترتيب بعد. ستظهر القنوات هنا بعد أول عملية جمع ناجحة.</td></tr>`;
  }
  return ranked
    .map((channel) => {
      return `<tr>
          <td class="num rank">${channel.rank}</td>
          <td><a class="channel-link" href="${escapeHtml(channelPath(channel))}"><strong>${escapeHtml(channel.title)}</strong><span dir="ltr">@${escapeHtml(channel.username)}</span></a></td>
          <td dir="ltr" class="num">${escapeHtml(displayCount(channel.subscribers))}</td>
          <td dir="ltr" class="num">${escapeHtml(displayCount(channel.stats.avgViews))}</td>
          <td dir="ltr" class="num">${escapeHtml(formatRate(channel.engagementRate))}</td>
          <td dir="ltr" class="num ${growthClass(channel.growthRate)}">${escapeHtml(formatRate(channel.growthRate, true))}</td>
        </tr>`;
    })
    .join("\n");
}

export function renderHomePage(data: SiteData, options: SiteRenderOptions): string {
  const indexableCount = data.channels.filter((channel) => channel.indexable).length;
  const latestCapturedAt = data.channels.reduce<string | null>((latest, channel) => {
    if (latest === null) return channel.latestSnapshot.capturedAt;
    return Date.parse(channel.latestSnapshot.capturedAt) > Date.parse(latest)
      ? channel.latestSnapshot.capturedAt
      : latest;
  }, null);
  const leaderboard = data.ranked.slice(0, HOME_LEADERBOARD_LIMIT);
  const description =
    "أنشئ Media Kit لقناتك في 30 ثانية عبر بوت ChannelScope، واستعرض ترتيب أفضل قنوات الكريبتو العربية حسب النمو وتفاعل المشاهدات.";

  const body = `    <section class="hero hero-home">
      <div class="hero-copy">
        <span class="eyebrow">اكتشاف تلقائي لقنوات الكريبتو العربية</span>
        <h1>أنشئ Media Kit لقناتك في 30 ثانية</h1>
        <p class="lead">أرسل معرف قناتك العامة إلى بوت ChannelScope واحصل على بطاقة أداء واضحة ورابط Media Kit جاهز للمعلنين — مجانًا وبدون خطوات معقدة.</p>
        <div class="hero-actions">
          <a class="btn btn-gold" href="${escapeHtml(options.botUrl)}" rel="noopener">افتح البوت وابدأ الآن</a>
          <a class="btn btn-ghost" href="#leaderboard">استعرض الترتيب</a>
        </div>
        <p class="hero-note">أرسل <code>@channel</code> فقط. لا نطلب صلاحيات إدارة ولا نحتفظ بمحتوى الرسائل.</p>
      </div>
      <div class="hero-steps" aria-label="خطوات الاستخدام">
        <div class="step"><span class="step-num">1</span><div><strong>أرسل معرف القناة العامة</strong><span>مثل <code>@channel</code> إلى بوت ChannelScope في تيليجرام.</span></div></div>
        <div class="step"><span class="step-num">2</span><div><strong>احصل على بطاقة الأداء</strong><span>المشتركون، متوسط المشاهدات، النشاط وتغطية البيانات.</span></div></div>
        <div class="step"><span class="step-num">3</span><div><strong>شارك رابط Media Kit</strong><span>صفحة عامة جاهزة للمعلنين، مع نسخة Pro بدون علامة مائية.</span></div></div>
      </div>
    </section>

    <section class="summary-strip" aria-label="ملخص البيانات">
      <div class="summary-item"><div class="label">قنوات عامة متتبعة</div><div class="value" dir="ltr">${formatCount(data.channels.length)}</div></div>
      <div class="summary-item"><div class="label">صفحات مؤهلة للفهرسة</div><div class="value" dir="ltr">${formatCount(indexableCount)}</div></div>
      <div class="summary-item"><div class="label">قنوات في الترتيب</div><div class="value" dir="ltr">${formatCount(data.ranked.length)}</div></div>
      <div class="summary-item"><div class="label">آخر بيانات محفوظة</div><div class="value">${escapeHtml(formatUtcTimestamp(latestCapturedAt ?? data.generatedAt))}</div></div>
    </section>

    <section class="section" id="leaderboard">
      <h2>أفضل قنوات الكريبتو العربية</h2>
      <p class="section-sub">ترتيب حسب نمو المشتركين وتفاعل المشاهدات (متوسط المشاهدات ÷ المشتركين) من اللقطات العامة المحفوظة.</p>
      <div class="table-wrap">
        <table>
          <thead>
            <tr><th class="num">#</th><th>القناة</th><th class="num">المشتركون</th><th class="num">متوسط المشاهدات</th><th class="num">التفاعل</th><th class="num">النمو</th></tr>
          </thead>
          <tbody>
${renderLeaderboardRows(leaderboard)}
          </tbody>
        </table>
      </div>
      <p class="note">تظهر هنا أفضل ${HOME_LEADERBOARD_LIMIT} قنوات. تُستبعد القنوات المنسحبة تلقائيًا، ولا تُنشر أرقام غير مكتملة (تظهر «—»).</p>
    </section>

    <section class="cta-card">
      <h2>هل تملك قناة كريبتو عربية؟</h2>
      <p>ابدأ الآن عبر البوت واحصل على صفحة Media Kit لقناتك في أقل من دقيقة. لإزالة العلامة المائية يمكنك تفعيل Pro وربط قناتك بالحساب.</p>
      <div class="hero-actions">
        <a class="btn btn-gold" href="${escapeHtml(options.botUrl)}" rel="noopener">أنشئ Media Kit لقناتك</a>
      </div>
    </section>`;

  return renderLayout({
    title: "ChannelScope — Media Kit لقنوات الكريبتو العربية في 30 ثانية",
    description,
    canonicalUrl: `${options.baseUrl}/`,
    robots: "index, follow",
    updatedAt: data.generatedAt,
    baseUrl: options.baseUrl,
    botUrl: options.botUrl,
    body,
  });
}

function renderPostRows(channel: SiteChannel): string {
  if (channel.posts.length === 0) {
    return `<tr><td colspan="4" class="empty">لا توجد منشورات عامة محفوظة لهذه القناة حتى الآن.</td></tr>`;
  }
  return channel.posts
    .map((post, index) => {
      const date = post.postedAt ? escapeHtml(post.postedAt.slice(0, 10)) : "—";
      const views =
        post.viewsRaw !== null ? escapeHtml(post.viewsRaw) : post.views !== null ? formatCount(post.views) : "—";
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

export function renderChannelPage(channel: SiteChannel, data: SiteData, options: SiteRenderOptions): string {
  const robots = channel.indexable ? "index, follow" : "noindex, nofollow";
  const title = escapeHtml(channel.title);
  const username = escapeHtml(channel.username);
  const postsCount = formatCount(channel.latestSnapshot.postsCount);
  const growth = formatRate(channel.growthRate, true);
  const engagement = formatRate(channel.engagementRate);
  const indexNote = channel.indexable
    ? ""
    : `\n        <p class="index-note">🔒 صفحة قيد التجميع: غير مفهرسة في محركات البحث حتى تبلغ ${INDEXABLE_MIN_SNAPSHOTS} لقطات (الحالية: ${formatCount(channel.snapshotCount)}).</p>`;
  const channelCanonicalUrl = channelUrl(options.baseUrl, channel);
  const channelBotStartUrl = `${options.botUrl}${options.botUrl.includes("?") ? "&" : "?"}start=ch_${encodeURIComponent(channel.username)}`;
  const shareUrl = `https://t.me/share/url?url=${encodeURIComponent(channelCanonicalUrl)}&text=${encodeURIComponent(`Media Kit قناة ${channel.title} على ChannelScope`)}`;
  const description = `Media Kit عام لقناة ${channel.title} (@${channel.username}) على تيليجرام: المشتركون، متوسط المشاهدات، النمو والتفاعل — ChannelScope.`;

  const body = `    <nav class="breadcrumb" aria-label="مسار التنقل">
      <a href="/">الرئيسية</a><span>/</span><span>القنوات</span><span>/</span><span dir="ltr">@${username}</span>
    </nav>

    <section class="hero hero-channel">
      <div>
        <span class="eyebrow">Media Kit عام · ChannelScope</span>
        <h1>${title}</h1>
        <p class="channel-handle">@${username}</p>
        <p class="hero-meta">آخر تحديث للبيانات: ${escapeHtml(formatUtcTimestamp(channel.latestSnapshot.capturedAt))} · المصدر: t.me/s (عام) · اللقطات المحفوظة: ${formatCount(channel.snapshotCount)}</p>${indexNote}
      </div>
      <div class="stats-grid">
        <div class="stat"><div class="label">المشتركون</div><div class="value">${subscribersHtml(channel)}</div></div>
        <div class="stat"><div class="label">متوسط المشاهدات للمنشور</div><div class="value">${escapeHtml(displayCount(channel.stats.avgViews))}</div></div>
        <div class="stat"><div class="label">المنشورات المحللة</div><div class="value">${postsCount}</div></div>
        <div class="stat"><div class="label">تغطية عدّاد المشاهدات</div><div class="value">${escapeHtml(coverageText(channel))}</div></div>
      </div>
    </section>

    <section class="section">
      <h2>مؤشرات النمو والتفاعل</h2>
      <div class="table-wrap">
        <table class="kv-table">
          <tbody>
            <tr><th>نمو المشتركين منذ أول لقطة</th><td dir="ltr" class="${growthClass(channel.growthRate)}">${escapeHtml(growth)}</td></tr>
            <tr><th>معدل التفاعل (متوسط المشاهدات ÷ المشتركين)</th><td dir="ltr">${escapeHtml(engagement)}</td></tr>
            <tr><th>آخر منشور محفوظ</th><td>${escapeHtml(formatUtcTimestamp(channel.stats.latestPostAt))}</td></tr>
            <tr><th>منشورات تحتوي نصًا</th><td>${formatCount(channel.stats.textPosts)} من ${postsCount}</td></tr>
            <tr><th>منشورات تحتوي نصًا عربيًا</th><td>${formatCount(channel.stats.arabicPosts)} من ${postsCount}</td></tr>
            <tr><th>منشورات ذات عدّاد مشاهدات</th><td>${formatCount(channel.latestSnapshot.viewsCovered)} من ${postsCount}</td></tr>
          </tbody>
        </table>
      </div>
    </section>

    <section class="section">
      <h2>أحدث المنشورات العامة (إحصاءات فقط)</h2>
      <div class="table-wrap">
        <table>
          <thead>
            <tr><th class="num">#</th><th>التاريخ (UTC)</th><th class="num">المشاهدات</th><th>النوع</th></tr>
          </thead>
          <tbody>
${renderPostRows(channel)}
          </tbody>
        </table>
      </div>
      <p class="note">لا تُعرض نصوص الرسائل كاملةً؛ هذه الصفحة تعرض إحصاءات وصفية فقط مبنية على المعاينة العامة <code>t.me/s</code>.</p>
    </section>

    <section class="cta-card">
      <h2>هل تملك قناة كريبتو عربية؟</h2>
      <p>أنشئ Media Kit لقناتك في 30 ثانية عبر بوت ChannelScope وشارك رابطًا واحدًا مع المعلنين.</p>
      <div class="hero-actions">
        <a class="btn btn-gold" href="${escapeHtml(options.botUrl)}" rel="noopener">افتح البوت</a>
        <a class="btn btn-ghost" href="${escapeHtml(channelBotStartUrl)}" rel="noopener">هذه قناتك؟ ابدأ بـ Media Kit</a>
        <a class="btn btn-ghost" href="${escapeHtml(shareUrl)}" rel="noopener">شارك الصفحة</a>
        <a class="btn btn-ghost" href="/">تصفح أفضل القنوات</a>
      </div>
      <p class="note">لإزالة العلامة المائية من صفحة Media Kit الخاصة بقناتك عبر اشتراك Pro، استخدم <code>/link @${username}</code> في البوت.</p>
    </section>`;

  return renderLayout({
    title: `${channel.title} — Media Kit وتحليلات القناة | ChannelScope`,
    description,
    canonicalUrl: channelCanonicalUrl,
    robots,
    updatedAt: data.generatedAt,
    baseUrl: options.baseUrl,
    botUrl: options.botUrl,
    body,
  });
}

export function renderNotFoundPage(options: SiteRenderOptions, updatedAt: string): string {
  const body = `    <section class="empty-page">
      <h1>الصفحة غير موجودة</h1>
      <p class="muted">الرابط الذي طلبته غير متاح أو أن القناة غير مدرجة في ChannelScope.</p>
      <div class="hero-actions center-actions">
        <a class="btn btn-gold" href="/">العودة للرئيسية</a>
        <a class="btn btn-ghost" href="${escapeHtml(options.botUrl)}" rel="noopener">فتح البوت</a>
      </div>
    </section>`;
  return renderLayout({
    title: "الصفحة غير موجودة | ChannelScope",
    description: "الصفحة المطلوبة غير موجودة على ChannelScope.",
    canonicalUrl: null,
    robots: "noindex, nofollow",
    updatedAt,
    baseUrl: options.baseUrl,
    botUrl: options.botUrl,
    body,
  });
}

export function renderSitemap(data: SiteData, baseUrl: string): string {
  const entries: Array<{ loc: string; lastmod: string }> = [
    { loc: `${baseUrl}/`, lastmod: toIsoTimestamp(data.generatedAt, data.generatedAt) },
  ];
  for (const channel of data.channels) {
    if (!channel.indexable) continue;
    entries.push({
      loc: channelUrl(baseUrl, channel),
      lastmod: toIsoTimestamp(channel.latestSnapshot.capturedAt, data.generatedAt),
    });
  }
  const urls = entries
    .map(
      (entry) =>
        `  <url>\n    <loc>${escapeXml(entry.loc)}</loc>\n    <lastmod>${escapeXml(entry.lastmod)}</lastmod>\n  </url>`,
    )
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`;
}

export function renderRobots(baseUrl: string): string {
  return `User-agent: *\nAllow: /\n\nSitemap: ${baseUrl}/sitemap.xml\n`;
}

export function generateSiteFiles(data: SiteData, options: SiteRenderOptions): Map<string, string> {
  const files = new Map<string, string>();
  files.set("index.html", renderHomePage(data, options));
  for (const channel of data.channels) {
    files.set(`c/${channel.username}/index.html`, renderChannelPage(channel, data, options));
  }
  files.set("sitemap.xml", renderSitemap(data, options.baseUrl));
  files.set("robots.txt", renderRobots(options.baseUrl));
  files.set("404.html", renderNotFoundPage(options, data.generatedAt));
  files.set("assets/style.css", SITE_STYLESHEET);
  files.set("_headers", SITE_HEADERS);
  return files;
}
