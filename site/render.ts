import { escapeHtml, formatCount, formatUtcTimestamp } from "../worker/src/html.ts";
import { INDEXNOW_KEY, INDEXNOW_KEY_FILE } from "../shared/indexnow.ts";
import {
  HOME_LEADERBOARD_LIMIT,
  INDEXABLE_MIN_SNAPSHOTS,
  displayCount,
  formatRate,
  type RankedChannel,
  type SiteChannel,
  type SiteData,
} from "./model.ts";
import { SITE_HEADERS, SITE_STYLESHEET } from "./styles.ts";

/**
 * Static HTML renderers for ChannelScope (Day 5-6).
 * Every public page is Arabic RTL, self-contained HTML with an external stylesheet.
 * Channel pages below 7 PASS snapshots carry `<meta name="robots" content="noindex, nofollow">`.
 * The `/ads/` and `/monetize/` pages support the 10-day dual validation.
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
  trackEvent?: string | null;
  /** Optional schema.org structured data (JSON-LD) embedded in the page head. */
  jsonLd?: Record<string, unknown> | null;
}

export function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** Serializes JSON-LD safely for embedding inside an HTML <script> element. */
export function escapeJsonLd(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

export function botDeepLink(botUrl: string, payload: string): string {
  const separator = botUrl.includes("?") ? "&" : "?";
  return `${botUrl}${separator}start=${encodeURIComponent(payload)}`;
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

function topChannelsBySubscribers(data: SiteData, limit: number): SiteChannel[] {
  return data.channels
    .filter((channel) => channel.subscribers !== null)
    .slice()
    .sort((left, right) => {
      const subsDelta = (right.subscribers ?? 0) - (left.subscribers ?? 0);
      if (subsDelta !== 0) return subsDelta;
      const engagementDelta = (right.engagementRate ?? -1) - (left.engagementRate ?? -1);
      if (engagementDelta !== 0) return engagementDelta;
      return left.username.localeCompare(right.username);
    })
    .slice(0, limit);
}

function totalSubscribers(channels: SiteChannel[]): number {
  return channels.reduce((sum, channel) => sum + (channel.subscribers ?? 0), 0);
}

function renderLayout(input: LayoutInput): string {
  const canonical = input.canonicalUrl
    ? `\n<link rel="canonical" href="${escapeHtml(input.canonicalUrl)}" />`
    : "";
  const ogUrl = input.canonicalUrl ?? input.baseUrl;
  const jsonLdTag = input.jsonLd
    ? `\n<script type="application/ld+json">${escapeJsonLd(input.jsonLd)}</script>`
    : "";
  const scriptTag = `<script src="/assets/track.js" defer${
    input.trackEvent ? ` data-event="${escapeHtml(input.trackEvent)}"` : ""
  }></script>`;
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
<link rel="stylesheet" href="/assets/style.css" />${jsonLdTag}
</head>
<body>
<div class="site-shell">
  <header class="site-header">
    <a class="brand" href="/">Channel<span>Scope</span></a>
    <nav class="site-nav" aria-label="التنقل">
      <a href="/">الرئيسية</a>
      <a href="/ads/">للمعلنين</a>
      <a href="/monetize/">لأصحاب القنوات</a>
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
${scriptTag}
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
          <td><a class="channel-link" href="${escapeHtml(channelPath(channel))}"><strong>${escapeHtml(channel.title)}${
            channel.verified ? ` <span class="verified-mark" title="ملكية موثّقة">✅</span>` : ""
          }</strong><span dir="ltr">@${escapeHtml(channel.username)}</span></a></td>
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
  const topChannels = topChannelsBySubscribers(data, 6);
  const topSubs = totalSubscribers(topChannels);
  const allSubs = totalSubscribers(data.channels);
  const description =
    "أنشئ Media Kit لقناتك في 30 ثانية عبر بوت ChannelScope، استعرض ترتيب أفضل قنوات الكريبتو العربية، أو أعلن في القنوات الموثّقة أو حوّل قناتك إلى اشتراك شهري بالـUSDT.";

  const body = `    <section class="hero hero-home">
      <div class="hero-copy">
        <span class="eyebrow">اكتشاف تلقائي لقنوات الكريبتو العربية</span>
        <h1>أنشئ Media Kit لقناتك في 30 ثانية</h1>
        <p class="lead">أرسل معرف قناتك العامة إلى بوت ChannelScope واحصل على بطاقة أداء واضحة ورابط Media Kit جاهز للمعلنين — مجانًا وبدون خطوات معقدة.</p>
        <div class="hero-actions">
          <a class="btn btn-gold" href="${escapeHtml(options.botUrl)}" rel="noopener" data-cta="home_bot">افتح البوت وابدأ الآن</a>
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

    <section class="doors" aria-label="مسارا ChannelScope">
      <a class="door-card door-ads" href="/ads/" data-cta="home_ads">
        <span class="door-tag">للمعلنين</span>
        <h2>أعلن في أفضل قنوات الكريبتو العربية</h2>
        <p>بيانات يومية حقيقية، تحقق آلي من النشر والمشاهدات، ودفع USDT مباشر لصاحب القناة — بدون احتجاز.</p>
        <span class="door-stats">${topSubs > 0 ? `${formatCount(topSubs)}+ مشترك في أفضل ${topChannels.length} قنوات` : "جمهور كريبتو عربي حقيقي"}</span>
        <span class="door-link">اطلب عرضًا إعلانيًا ←</span>
      </a>
      <a class="door-card door-monetize" href="/monetize/" data-cta="home_monetize">
        <span class="door-tag">لأصحاب القنوات</span>
        <h2>حوّل قناتك إلى اشتراك شهري بالـUSDT</h2>
        <p>صفحة اشتراك عربية + إدارة وصول آلية عبر البوت + دفع USDT BEP20 مباشر إلى محفظتك — بدون Stripe أو PayPal.</p>
        <span class="door-stats">${allSubs > 0 ? `${formatCount(allSubs)}+ مشترك في ${formatCount(data.channels.length)} قناة مرصودة` : "أداة اشتراكات عربية أولًا"}</span>
        <span class="door-link">سجّل قناتك في تجربة الـ10 أيام ←</span>
      </a>
    </section>

    <section class="validation-banner" aria-label="تنبيه التجربة">
      🧪 <span><strong>تجربة 10 أيام جارية:</strong> نجمع طلبات المعلنين واهتمام أصحاب القنوات فقط — لا يوجد دفع الآن.</span>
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
        <a class="btn btn-gold" href="${escapeHtml(options.botUrl)}" rel="noopener" data-cta="home_bot_footer">أنشئ Media Kit لقناتك</a>
        <a class="btn btn-ghost" href="/monetize/" data-cta="home_monetize_footer">جرّب مسار الاشتراكات المدفوعة</a>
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
    jsonLd: {
      "@context": "https://schema.org",
      "@type": "WebSite",
      name: "ChannelScope",
      alternateName: "ChannelScope — Media Kit لقنوات الكريبتو العربية",
      url: `${options.baseUrl}/`,
      inLanguage: "ar",
      description,
    },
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
  const verifiedBadge = channel.verified
    ? `\n        <p class="verified-badge">✅ ملكية القناة موثّقة عبر ChannelScope</p>`
    : "";
  const channelCanonicalUrl = channelUrl(options.baseUrl, channel);
  const channelBotStartUrl = botDeepLink(options.botUrl, `ch_${channel.username}`);
  const adsBotStartUrl = botDeepLink(options.botUrl, `ads_${channel.username}`);
  const monetizeBotStartUrl = botDeepLink(options.botUrl, `monetize_${channel.username}`);
  const claimBotStartUrl = botDeepLink(options.botUrl, `claim_${channel.username}`);
  const shareUrl = `https://t.me/share/url?url=${encodeURIComponent(channelCanonicalUrl)}&text=${encodeURIComponent(`Media Kit قناة ${channel.title} على ChannelScope`)}`;
  const description = `Media Kit عام لقناة ${channel.title} (@${channel.username}) على تيليجرام: المشتركون، متوسط المشاهدات، النمو والتفاعل — ChannelScope.`;

  const body = `    <nav class="breadcrumb" aria-label="مسار التنقل">
      <a href="/">الرئيسية</a><span>/</span><span>القنوات</span><span>/</span><span dir="ltr">@${username}</span>
    </nav>

    <section class="hero hero-channel">
      <div>
        <span class="eyebrow">Media Kit عام · ChannelScope</span>
        <h1>${title}</h1>
        <p class="channel-handle">@${username}</p>${verifiedBadge}
        <p class="hero-meta">آخر تحديث للبيانات: ${escapeHtml(formatUtcTimestamp(channel.latestSnapshot.capturedAt))} · المصدر: t.me/s (عام) · اللقطات المحفوظة: ${formatCount(channel.snapshotCount)}</p>${indexNote}
        <div class="hero-actions channel-hero-actions">
          <a class="btn btn-gold" href="${escapeHtml(adsBotStartUrl)}" rel="noopener" data-cta="channel_ads_${username}">📣 أعلن في هذه القناة</a>
          <a class="btn btn-ghost" href="${escapeHtml(monetizeBotStartUrl)}" rel="noopener" data-cta="channel_monetize_${username}">💰 استلم قناتك وابدأ الاشتراكات</a>
        </div>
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
      <p>أنشئ Media Kit لقناتك في 30 ثانية عبر بوت ChannelScope وشارك رابطًا واحدًا مع المعلنين، أو سجّل قناتك لتجربة الاشتراكات المدفوعة بالـUSDT.</p>
      <div class="hero-actions">
        <a class="btn btn-gold" href="${escapeHtml(options.botUrl)}" rel="noopener" data-cta="channel_bot_${username}">افتح البوت</a>
        <a class="btn btn-ghost" href="${escapeHtml(channelBotStartUrl)}" rel="noopener" data-cta="channel_kit_${username}">هذه قناتك؟ ابدأ بـ Media Kit</a>
        <a class="btn btn-ghost" href="${escapeHtml(claimBotStartUrl)}" rel="noopener" data-cta="channel_claim_${username}">🔐 وثّق ملكية القناة</a>
        <a class="btn btn-ghost" href="${escapeHtml(shareUrl)}" rel="noopener" data-cta="channel_share_${username}">شارك الصفحة</a>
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
    jsonLd: {
      "@context": "https://schema.org",
      "@type": "ProfilePage",
      url: channelCanonicalUrl,
      inLanguage: "ar",
      dateModified: toIsoTimestamp(channel.latestSnapshot.capturedAt, data.generatedAt),
      mainEntity: {
        "@type": "Organization",
        name: channel.title,
        alternateName: `@${channel.username}`,
        url: `https://t.me/${channel.username}`,
      },
      isPartOf: {
        "@type": "WebSite",
        name: "ChannelScope",
        url: `${options.baseUrl}/`,
      },
    },
    body,
  });
}

function renderAdsChannelCard(channel: SiteChannel, options: SiteRenderOptions): string {
  const username = escapeHtml(channel.username);
  const adsLink = botDeepLink(options.botUrl, `ads_${channel.username}`);
  const growth = formatRate(channel.growthRate, true);
  return `<article class="channel-card">
        <div class="channel-card-head">
          <h3>${escapeHtml(channel.title)}</h3>
          <span class="handle" dir="ltr">@${username}${channel.verified ? " ✅" : ""}</span>
        </div>
        <div class="channel-metrics">
          <div><span>المشتركون</span><strong dir="ltr">${escapeHtml(displayCount(channel.subscribers))}</strong></div>
          <div><span>متوسط المشاهدات</span><strong dir="ltr">${escapeHtml(displayCount(channel.stats.avgViews))}</strong></div>
          <div><span>التفاعل</span><strong dir="ltr">${escapeHtml(formatRate(channel.engagementRate))}</strong></div>
          <div><span>النمو</span><strong dir="ltr" class="${growthClass(channel.growthRate)}">${escapeHtml(growth)}</strong></div>
        </div>
        <div class="channel-card-actions">
          <a class="btn btn-gold btn-sm" href="${escapeHtml(adsLink)}" rel="noopener" data-cta="ads_channel_${username}">📣 احجز إعلانًا</a>
          <a class="btn btn-outline btn-sm" href="${escapeHtml(channelPath(channel))}">صفحة القناة</a>
        </div>
      </article>`;
}

export function renderAdsPage(data: SiteData, options: SiteRenderOptions): string {
  const topChannels = topChannelsBySubscribers(data, 6);
  const topSubs = totalSubscribers(topChannels);
  const allSubs = totalSubscribers(data.channels);
  const adsLink = botDeepLink(options.botUrl, "ads");
  const description =
    "أعلن في أفضل قنوات الكريبتو العربية على تيليجرام: بيانات يومية موثّقة، تحقق آلي من النشر والمشاهدات، ودفع USDT BEP20 مباشر لصاحب القناة. اطلب عرضك الآن — تجربة 10 أيام بدون دفع.";

  const channelCards =
    topChannels.length > 0
      ? topChannels.map((channel) => renderAdsChannelCard(channel, options)).join("\n      ")
      : `<p class="note">لا توجد بيانات قنوات كافية بعد؛ يمكنك طلب عرض إعلاني وسنراجع الخيارات المتاحة.</p>`;

  const body = `    <nav class="breadcrumb" aria-label="مسار التنقل">
      <a href="/">الرئيسية</a><span>/</span><span>للمعلنين</span>
    </nav>

    <section class="hero hero-page">
      <div class="hero-copy">
        <span class="eyebrow">برنامج الوصول المبكر · تجربة 10 أيام</span>
        <h1>أعلن في أفضل قنوات الكريبتو العربية — أمام ${topSubs > 0 ? `${formatCount(topSubs)}+ مشترك موثّق` : "جمهور حقيقي"}</h1>
        <p class="lead">نعرض لك مؤشرات ${formatCount(data.channels.length)} قناة كريبتو عربية مرصودة يوميًا (المشتركون، متوسط المشاهدات، التفاعل، النمو)، ونوثّق نشر منشورك وبقاءه ومشاهداته آليًا. تدفع USDT BEP20 مباشرةً لصاحب القناة — بدون احتجاز.</p>
        <div class="hero-actions">
          <a class="btn btn-gold" href="${escapeHtml(adsLink)}" rel="noopener" data-cta="ads_hero">📣 اطلب عرضًا إعلانيًا</a>
          <a class="btn btn-ghost" href="#channels">تصفّح أفضل القنوات</a>
        </div>
        <p class="hero-note">🧪 تجربة 10 أيام: نسجّل طلبات الحجز فقط — لا يوجد دفع الآن.</p>
      </div>
      <div class="hero-proof" aria-label="أرقام القنوات">
        <div class="proof-item"><strong dir="ltr">${formatCount(topSubs)}+</strong><span>مشترك في أفضل ${formatCount(topChannels.length)} قنوات</span></div>
        <div class="proof-item"><strong dir="ltr">${formatCount(allSubs)}+</strong><span>إجمالي مشتركي القنوات المرصودة</span></div>
        <div class="proof-item"><strong dir="ltr">${formatCount(data.channels.length)}</strong><span>قناة كريبتو عربية مرصودة</span></div>
      </div>
    </section>

    <section class="validation-banner" aria-label="تنبيه التجربة">
      🧪 <span><strong>مصلحة المعلن أولًا:</strong> التحقق يشمل وجود المنشور وبقاءه 24 و72 ساعة وتسجيل المشاهدات، والدفع يذهب مباشرةً لصاحب القناة. لا نضمن مبيعات أو تحويلات — نضمن الشفافية والبيانات.</span>
    </section>

    <section class="section" id="channels">
      <h2>أفضل ${formatCount(topChannels.length > 0 ? topChannels.length : 6)} قنوات للإعلان</h2>
      <p class="section-sub">بيانات آخر لقطة عامة PASS (محدّثة يوميًا). اختر قناة وابدأ طلب الحجز في البوت — يمكنك أيضًا طلب باقة تضم عدة قنوات.</p>
      <div class="channel-cards">
      ${channelCards}
      </div>
      <p class="note">الأرقام تقديرية من المعاينة العامة <code>t.me/s</code> وقد لا تشمل جميع المنشورات. القنوات المنسحبة تُستبعد تلقائيًا.</p>
    </section>

    <section class="section">
      <h2>لماذا ChannelScope؟</h2>
      <div class="feature-grid">
        <div class="feature">
          <h3>📊 بيانات يومية حقيقية</h3>
          <p>نرصد المشتركين ومتوسط المشاهدات ومعدل التفاعل والنمو لكل قناة — قرارك مبني على أرقام لا على وعود.</p>
        </div>
        <div class="feature">
          <h3>✅ تحقق آلي من النشر</h3>
          <p>نفحص المنشور من <code>t.me/s</code> خلال الحملة ونعيد الفحص بعد 24 و72 ساعة لرصد الحذف أو التعديل.</p>
        </div>
        <div class="feature">
          <h3>💵 USDT مباشر بدون احتجاز</h3>
          <p>تدفع على شبكة BNB Smart Chain (BEP20) مباشرةً إلى صاحب القناة؛ نحن نتحقق وننسّق فقط.</p>
        </div>
        <div class="feature">
          <h3>🇸🇦 عربي أولًا وMENA</h3>
          <p>واجهة وبوت بالعربية لفهم جمهور الكريبتو العربي، مع تغطية للقنوات النشطة في المنطقة.</p>
        </div>
      </div>
    </section>

    <section class="section">
      <h2>كيف تحجز إعلانك؟</h2>
      <ol class="steps-list">
        <li><span class="step-num">1</span><div><strong>اطلب عرضًا عبر البوت</strong><span>أخبرنا بمشروعك والقناة أو الباقة والميزانية التقريبية.</span></div></li>
        <li><span class="step-num">2</span><div><strong>نراجع الطلب ونؤكد التوفر</strong><span>نتأكد من موعد النشر والسعر مع صاحب القناة، ثم تصلك التفاصيل.</span></div></li>
        <li><span class="step-num">3</span><div><strong>تدفع USDT BEP20 لصاحب القناة</strong><span>بدون احتجاز لدى ChannelScope؛ تُرسل رسوم الحجز منفصلة بعد الاتفاق.</span></div></li>
        <li><span class="step-num">4</span><div><strong>نشر موثّق + تقرير مشاهدات</strong><span>نتحقق من المنشور وبقاءه 24/72 ساعة ونعرض لك النتيجة.</span></div></li>
      </ol>
    </section>

    <section class="section">
      <h2>باقات مرنة حسب هدفك</h2>
      <div class="feature-grid">
        <div class="feature">
          <h3>منشور واحد</h3>
          <p>اختر قناة مناسبة لميزانيتك وابدأ حملة تجريبية. الميزانية المقترحة من <strong>$100</strong>.</p>
        </div>
        <div class="feature">
          <h3>باقة 3 قنوات</h3>
          <p>وصول أوسع لجمهور الكريبتو العربي مع تكرار الرسالة عبر ثلاث قنوات موثّقة.</p>
        </div>
        <div class="feature">
          <h3>باقة أفضل 6 قنوات</h3>
          <p>أكبر تغطية: القنوات الست الأكبر التي نرصدها${topSubs > 0 ? ` (${formatCount(topSubs)}+ مشترك)` : ""} — مناسبة لإطلاق منتج أو حملة وعي.</p>
        </div>
      </div>
      <p class="note">الأسعار النهائية تحددها القناة والموعد وحجم الحملة. طلبك عبر البوت يساعدنا نرجع لك بعرض واضح خلال مراجعة الطلبات.</p>
    </section>

    <section class="cta-card">
      <h2>جاهز لإعلانك الأول في قنوات الكريبتو العربية؟</h2>
      <p>ابدأ طلب الحجز في البوت — بضعة أسئلة سريعة ونجهّز طلبك. هذه تجربة 10 أيام لجمع الطلبات الحقيقية، ولا يوجد دفع الآن.</p>
      <div class="hero-actions">
        <a class="btn btn-gold" href="${escapeHtml(adsLink)}" rel="noopener" data-cta="ads_footer">📣 ابدأ طلب الحجز</a>
        <a class="btn btn-ghost" href="${escapeHtml(options.botUrl)}" rel="noopener" data-cta="ads_bot">افتح البوت</a>
      </div>
      <p class="note">لا نستقبل إعلانات الإشارات المدفوعة أو الوعود بالربح أو المقامرة. جميع الطلبات تخضع لمراجعة المحتوى.</p>
    </section>`;

  return renderLayout({
    title: "أعلن في أفضل قنوات الكريبتو العربية — ChannelScope",
    description,
    canonicalUrl: `${options.baseUrl}/ads/`,
    robots: "index, follow",
    updatedAt: data.generatedAt,
    baseUrl: options.baseUrl,
    botUrl: options.botUrl,
    trackEvent: "ads_view",
    jsonLd: {
      "@context": "https://schema.org",
      "@type": "Service",
      name: "حجز إعلان موثّق في قنوات الكريبتو العربية",
      description,
      url: `${options.baseUrl}/ads/`,
      areaServed: "MENA",
      inLanguage: "ar",
      provider: { "@type": "Organization", name: "ChannelScope", url: `${options.baseUrl}/` },
    },
    body,
  });
}

export function renderMonetizePage(data: SiteData, options: SiteRenderOptions): string {
  const allSubs = totalSubscribers(data.channels);
  const monetizeLink = botDeepLink(options.botUrl, "monetize");
  const description =
    "حوّل قناتك على تيليجرام إلى اشتراك شهري مدفوع بالـUSDT على BNB Smart Chain: صفحة اشتراك عربية، إدارة وصول آلية عبر البوت، ودفع مباشر إلى محفظتك بدون Stripe أو PayPal. سجّل قناتك في تجربة 10 أيام.";

  const body = `    <nav class="breadcrumb" aria-label="مسار التنقل">
      <a href="/">الرئيسية</a><span>/</span><span>لأصحاب القنوات</span>
    </nav>

    <section class="hero hero-page">
      <div class="hero-copy">
        <span class="eyebrow">برنامج الوصول المبكر · تجربة 10 أيام</span>
        <h1>حوّل قناتك إلى دخل شهري بالـUSDT — بدون Stripe ولا PayPal</h1>
        <p class="lead">أنشئ اشتراكًا مدفوعًا لقناتك: صفحة اشتراك عربية، تفعيل آلي بعد تأكيد الدفع على البلوكشين، والدفع يصل بالـUSDT (BEP20) مباشرةً إلى محفظتك — 0% عمولة على اشتراكاتك.</p>
        <div class="hero-actions">
          <a class="btn btn-gold" href="${escapeHtml(monetizeLink)}" rel="noopener" data-cta="monetize_hero">💰 سجّل قناتك الآن</a>
          <a class="btn btn-ghost" href="#how">كيف تعمل؟</a>
        </div>
        <p class="hero-note">🧪 تجربة 10 أيام: نسجّل اهتمام أصحاب القنوات فقط — لا يوجد دفع الآن.</p>
      </div>
      <div class="hero-proof" aria-label="أرقام ChannelScope">
        <div class="proof-item"><strong dir="ltr">${formatCount(allSubs)}+</strong><span>مشترك في القنوات التي نرصدها</span></div>
        <div class="proof-item"><strong dir="ltr">${formatCount(data.channels.length)}</strong><span>قناة كريبتو عربية مرصودة يوميًا</span></div>
        <div class="proof-item"><strong dir="ltr">USDT</strong><span>على شبكة BNB Smart Chain (BEP20)</span></div>
      </div>
    </section>

    <section class="validation-banner" aria-label="تنبيه التجربة">
      🧪 <span><strong>تجربة 10 أيام:</strong> هذه صفحة تسجيل اهتمام مبكر. لا نستلم أي دفعات الآن، ورأيك في السعر والخصائص يحدد شكل المنتج النهائي.</span>
    </section>

    <section class="section">
      <h2>المشكلة التي نحلّها</h2>
      <div class="feature-grid">
        <div class="feature">
          <h3>💳 الدفع معقّد في MENA</h3>
          <p>كثير من صنّاع المحتوى العرب لا يستطيعون استخدام Stripe أو PayPal بسهولة، والرسوم والقيود تخنق الاشتراكات الصغيرة.</p>
        </div>
        <div class="feature">
          <h3>⏳ إدارة المشتركين يدويًا</h3>
          <p>إضافة الأعضاء، تذكيرهم بالتجديد، وطرد المنتهية اشتراكاتهم يستهلك وقتك ويضيّع عليك إيرادًا متكررًا.</p>
        </div>
        <div class="feature">
          <h3>🌍 أدوات أجنبية</h3>
          <p>معظم منصات الاشتراكات إنجليزية وتوجهاتها للبطاقات الغربية، ولا تناسب جمهورك العربي ولا طرق دفعه.</p>
        </div>
      </div>
    </section>

    <section class="section" id="how">
      <h2>كيف تعمل؟</h2>
      <ol class="steps-list">
        <li><span class="step-num">1</span><div><strong>حدّد سعر اشتراكك الشهري</strong><span>أنت تختار السعر والمحتوى الذي يصل للمشتركين.</span></div></li>
        <li><span class="step-num">2</span><div><strong>شارك رابط صفحة الاشتراك</strong><span>صفحة عربية RTL جاهزة تشرح العرض وتطلب الدفع بالـUSDT.</span></div></li>
        <li><span class="step-num">3</span><div><strong>المشترك يدفع USDT BEP20</strong><span>الدفعة تذهب مباشرةً إلى محفظتك على شبكة BNB Smart Chain — بدون احتجاز.</span></div></li>
        <li><span class="step-num">4</span><div><strong>البوت يفتح الوصول آليًا</strong><span>بعد تأكيدات الشبكة يفعّل البوت العضوية، ويذكّر بالتجديد، ويطرد المنتهي تلقائيًا.</span></div></li>
      </ol>
    </section>

    <section class="section">
      <h2>ماذا تحصل عليه؟</h2>
      <div class="feature-grid">
        <div class="feature">
          <h3>💵 دفع مباشر بدون احتجاز</h3>
          <p>أموالك تصل إلى محفظتك أنت؛ ChannelScope لا يحتجز أموال المشتركين ولا يبيعك وعودًا.</p>
        </div>
        <div class="feature">
          <h3>🔗 تكامل مع قناتك الحالية</h3>
          <p>نستفيد من بيانات قناتك العامة على <code>t.me/s</code> لعرض بطاقة ثقة للمشتركين، ويمكنك ربط قناتك بالبوت.</p>
        </div>
        <div class="feature">
          <h3>🤖 أتمتة بالكامل</h3>
          <p>تفعيل، تذكير قبل الانتهاء، وطرد تلقائي — بدون شغل يدوي يومي.</p>
        </div>
        <div class="feature">
          <h3>🇸🇦 عربي RTL</h3>
          <p>تجربة مناسبة لجمهورك العربي، مع دعم USDT BEP20 المناسب لسوريا واليمن ومناطق MENA.</p>
        </div>
      </div>
    </section>

    <section class="section">
      <h2>التسعير المقترح</h2>
      <div class="price-grid">
        <div class="price-card">
          <h3>خطة الانطلاق</h3>
          <div class="price" dir="ltr">$19 <small>/ شهر</small></div>
          <ul>
            <li>0% عمولة على اشتراكاتك</li>
            <li>صفحة اشتراك عربية + بوت إدارة وصول</li>
            <li>دفع USDT BEP20 مباشر إلى محفظتك</li>
            <li>تجربة 14 يومًا للمشتركين</li>
          </ul>
        </div>
        <div class="muted-card">
          <h3>سعر قيد الاختبار</h3>
          <p>نختبر هذا العرض خلال 10 أيام مع أصحاب القنوات. سجّل قناتك وأخبرنا بالسعر الذي يراه مناسبًا في نموذج البوت — النتيجة تحدد التسعير النهائي.</p>
          <p><strong>${allSubs > 0 ? `${formatCount(allSubs)}+ مشترك` : "جمهور عربي"}</strong> في ${formatCount(data.channels.length)} قناة كريبتو نرصدها يوميًا هي سوقك المحتمل.</p>
          <div class="hero-actions">
            <a class="btn btn-gold" href="${escapeHtml(monetizeLink)}" rel="noopener" data-cta="monetize_price">💰 سجّل اهتمامك الآن</a>
          </div>
        </div>
      </div>
    </section>

    <section class="cta-card">
      <h2>جاهز تحوّل جمهورك إلى دخل شهري متكرر؟</h2>
      <p>أرسل لنا معرف قناتك وأجب عن أسئلة سريعة في البوت. هذه تجربة 10 أيام لجمع الاهتمام الحقيقي، ولا يوجد أي دفع الآن.</p>
      <div class="hero-actions">
        <a class="btn btn-gold" href="${escapeHtml(monetizeLink)}" rel="noopener" data-cta="monetize_footer">💰 ابدأ تسجيل قناتك</a>
        <a class="btn btn-ghost" href="${escapeHtml(options.botUrl)}" rel="noopener" data-cta="monetize_bot">افتح البوت</a>
      </div>
      <p class="note">لأصحاب القنوات العامة على تيليجرام. يمكنك توثيق ملكية القناة بنشر كود قصير مؤقتًا بعد تسجيل الاهتمام.</p>
    </section>`;

  return renderLayout({
    title: "حوّل قناتك على تيليجرام إلى اشتراك شهري بالـUSDT — ChannelScope",
    description,
    canonicalUrl: `${options.baseUrl}/monetize/`,
    robots: "index, follow",
    updatedAt: data.generatedAt,
    baseUrl: options.baseUrl,
    botUrl: options.botUrl,
    trackEvent: "monetize_view",
    jsonLd: {
      "@context": "https://schema.org",
      "@type": "Service",
      name: "اشتراك شهري مدفوع بالـUSDT لقنوات تيليجرام العربية",
      description,
      url: `${options.baseUrl}/monetize/`,
      areaServed: "MENA",
      inLanguage: "ar",
      provider: { "@type": "Organization", name: "ChannelScope", url: `${options.baseUrl}/` },
    },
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
    { loc: `${baseUrl}/ads/`, lastmod: toIsoTimestamp(data.generatedAt, data.generatedAt) },
    { loc: `${baseUrl}/monetize/`, lastmod: toIsoTimestamp(data.generatedAt, data.generatedAt) },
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

export const SITE_TRACK_SCRIPT = `(function () {
  var script = document.currentScript;
  function send(event, source) {
    try {
      var payload = JSON.stringify({
        event: event,
        page: window.location.pathname,
        source: String(source || "").slice(0, 60)
      });
      if (navigator.sendBeacon) {
        navigator.sendBeacon("/api/event", new Blob([payload], { type: "text/plain;charset=UTF-8" }));
      } else if (window.fetch) {
        window.fetch("/api/event", { method: "POST", body: payload, keepalive: true }).catch(function () {});
      }
    } catch (e) {}
  }
  if (script) {
    var viewEvent = script.getAttribute("data-event");
    if (viewEvent) {
      var params = new URLSearchParams(window.location.search);
      var refHost = "";
      try { refHost = document.referrer ? new URL(document.referrer).hostname : ""; } catch (e) {}
      send(viewEvent, params.get("utm_source") || params.get("src") || refHost || "direct");
    }
  }
  document.addEventListener("click", function (ev) {
    var target = ev.target && ev.target.closest ? ev.target.closest("a[data-cta]") : null;
    if (!target) return;
    send("cta_click", target.getAttribute("data-cta") || "cta");
  });
})();
`;

export function generateSiteFiles(data: SiteData, options: SiteRenderOptions): Map<string, string> {
  const files = new Map<string, string>();
  files.set("index.html", renderHomePage(data, options));
  files.set("ads/index.html", renderAdsPage(data, options));
  files.set("monetize/index.html", renderMonetizePage(data, options));
  for (const channel of data.channels) {
    files.set(`c/${channel.username}/index.html`, renderChannelPage(channel, data, options));
  }
  files.set("sitemap.xml", renderSitemap(data, options.baseUrl));
  files.set("robots.txt", renderRobots(options.baseUrl));
  files.set(INDEXNOW_KEY_FILE, INDEXNOW_KEY);
  files.set("404.html", renderNotFoundPage(options, data.generatedAt));
  files.set("assets/style.css", SITE_STYLESHEET);
  files.set("assets/track.js", SITE_TRACK_SCRIPT);
  files.set("_headers", SITE_HEADERS);
  return files;
}
