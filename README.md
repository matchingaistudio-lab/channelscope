# ChannelScope — اليوم 1 حتى اليوم 7

- **اليوم 1 (مكتمل):** بوابة البيانات Fail-Closed + بوابة الدفع watch-only.
- **اليوم 2–3 (مكتمل):** قاعدة بيانات D1 (`schema.sql`) + حفظ نتائج scraper محليًا عبر Wrangler + بوت تيليجرام (Worker) + Media Kit مجاني بعلامة مائية.
- **اليوم 4 (مكتمل، مُختبر محليًا):** مراقب إيداعات USDT BEP20 عبر Worker Cron + دفتر أرصدة `BigInt` + تفعيل/تجديد Pro تلقائيًا + تذكير قبل يومين من الانتهاء + إزالة العلامة المائية من `/kit` للقنوات المرتبطة بـ Pro نشط.
- **اليوم 5 (مُطلق فعليًا):** مولّد موقع ثابت عربي RTL في `site/` (رئيسية + صفحات قنوات بقاعدة `noindex` حتى 7 لقطات + `sitemap.xml`/`robots.txt`) + ناشر منشور الترتيب لأفضل 5 قنوات مع `--dry-run` + Workflow أتمتة GitHub Actions (سحب ← D1 ← توليد ← Cloudflare Pages ← منشور الترتيب). الموقع منشور على Cloudflare Pages مع **مرآة مجانية على Worker** (`https://channelscope.matchingai-studio.workers.dev/`) لأن `pages.dev` محجوب على بعض الشبكات المحلية.
- **اليوم 6 (تجربة 10 أيام — جمع اهتمام فقط، بدون دفع):** صفحتا هبوط `/ads/` (سوق الإعلانات الموثّق للمعلنين) و`/monetize/` (اشتراكات USDT لأصحاب القنوات) + تتبّع أحداث مجهول بدون PII عبر `POST /api/event` + مسارات بوت لجمع الطلبات وتوثيق ملكية القناة بكود منشور عبر `t.me/s` + تقرير قرار آلي `scripts/validation-report.ts`.
- **اليوم 7 (حلقات النمو — كود فقط وبدون تواصل يدوي):** وضع Inline في البوت (`@ChannelScopeeBot <اسم القناة>` داخل المجموعات) + وسم «ملكية موثّقة» تلقائيًا بعد توثيق الملكية + CTAs للمشاركة في صفحات Media Kit + SEO لكل قناة (عناوين/أوصاف/JSON-LD) + ملف مفتاح IndexNow وإرسال تلقائي لـ sitemap + منشور تعريف مثبّت اختياري لقناة الترتيب + مزامنة ملف البوت عبر Bot API.

القواعد الصارمة في [`AGENTS.md`](./AGENTS.md). المتطلبات: **Node.js >= 24** و npm. (Node 24 يشغّل TypeScript مباشرةً بدون build step.)

## 1) التثبيت

```powershell
npm install
```

## 2) بوابة البيانات (اليوم 1)

تجلب `t.me/s/<channel>` لـ 12 قناة عربية عامة، وتحلل الصفحة، وتطبع نسبة النجاح وتغطية الحقول مع Fail-Closed.

```powershell
npm run gate:data
```

- النجاح المتوقع: `12/12` قناة صالحة، `0` structure mismatches، تغطية الحقول المطلوبة ≥ 95%، ثم `VERDICT: PASS` وكود خروج `0`.
- إثبات Fail-Closed: `npm run gate:data -- --min-coverage 0.999` → `VERDICT: FAIL` وكود خروج `1`.

## 3) قاعدة البيانات D1 + حفظ نتائج scraper

`schema.sql` ينشئ الجداول: `channels`, `snapshots`, `posts`, `users`, `deposit_addresses`, `deposits`, `subscriptions`, `payment_exceptions` (اليوم 2–3) بالإضافة إلى جداول اليوم 4: `account_balances`, `ledger_entries`, `subscription_reminders`, `channel_links`, `monitor_state`، وجداول اليوم 6: `validation_sessions`, `validation_leads`, `validation_events`.

- `deposits` فيه `UNIQUE (chain_id, tx_hash, log_index)`، والتحقق من عقد USDT الرسمي، والمبالغ `amount_raw` نص uint256 (TEXT) وليست أرقامًا عشرية.
- `deposit_addresses` فيه عنوان دائم واحد لكل مستخدم (`user_id` فريد) وفهرس اشتقاق فريد (`derivation_index` فريد) وقيد `chain_id = 56`.
- `account_balances` رصيد uint256 نصي يُحدَّث فقط بحسابات `BigInt`؛ و`ledger_entries` سجل إضافي فقط (append-only) بمفتاح `idempotency_key` فريد يمنع تكرار القيد أو الخصم.
- `subscriptions` عليه فهرس فريد يسمح باشتراك Pro نشط واحد فقط لكل مستخدم؛ و`subscription_reminders` يمنع تكرار تذكير اليوم 28 لنفس فترة الانتهاء.
- `channel_links` يربط قناة عامة بمستخدم؛ صفحة `/kit` تفحص الاشتراك الفعلي عند كل طلب.
- لا يُخزَّن نص رسائل القنوات؛ فقط الإحصاءات والأعلام (نص/عربي).

تطبيق المخطط محليًا (يُنشئ قاعدة D1 محلية داخل `worker/.wrangler/`):

```powershell
npm run db:migrate:local
```

جلب القنوات وحفظ النتائج في D1 المحلية عبر Wrangler (يشغّل نفس بوابة البيانات؛ **لا يكتب شيئًا عند الفشل**):

```powershell
npm run data:collect
```

- النجاح المتوقع: `Gate PASSED` ثم `Persisted successfully to local D1` (أو `remote D1` مع `--remote`).
- إثبات Fail-Closed: `node scraper/persist.ts --min-coverage 1.0 BBCArabic --delay-ms 0` → `VERDICT: FAIL` وكود خروج `1` دون أي كتابة.
- خيارات إضافية: `--limit 3`، `--sql-out scraper/reports/persist.sql`، `--db channelscope-db`، `--remote` (يحتاج `CLOUDFLARE_API_TOKEN` و`CLOUDFLARE_ACCOUNT_ID`، ويستخدمه الـ Workflow)، أو أسماء قنوات بعد الأمر.

## 4) تشغيل البوت + Media Kit + مراقب الإيداعات محليًا (بدون نشر)

### أ) الإعداد

```powershell
Copy-Item worker\.dev.vars.example worker\.dev.vars
```

`worker/.dev.vars` مستبعد من Git ويحتوي **xpub تجريبيًا فقط** (بذرته مُحيت؛ لا ترسل أموالًا لعناوينه) وبيانات محلية.

لاختبار محلي كامل **بدون بوت تيليجرام حقيقي وبدون أموال حقيقية**، تأكد أن `worker/.dev.vars` يحتوي (أزل `#` من الأمثلة في `.dev.vars.example`):

```text
TELEGRAM_API_BASE=http://127.0.0.1:8788
BSC_RPC_URLS=http://127.0.0.1:8789
DEPOSIT_LOOKBACK_BLOCKS=100
```

- `dev:telegram-mock` يحاكي Telegram Bot API ويطبع الرسائل الصادرة.
- `dev:bsc-mock` يحاكي RPC لشبكة BSC (`chainId 56` + عقد USDT الرسمي + أحداث `Transfer` نهائية بتأكيدات 10) ويوفر `POST /__mock/transfer` لإضافة دفعة تجريبية.
- لاستخدام RPC العام الحقيقي بدل المحاكي لاحقًا: احذف/علّق `BSC_RPC_URLS` و`DEPOSIT_LOOKBACK_BLOCKS` (الافتراضي يستخدم قائمة RPC عامة مجانية وفحص آخر 5000 بلوك). لا تستخدم مع `TELEGRAM_API_BASE` مع Telegram الحقيقي.

### ب) التشغيل في ثلاث نوافذ

النافذة 1 — Mock Telegram API:

```powershell
npm run dev:telegram-mock
```

النافذة 2 — Mock BSC RPC (لاختبار المراقب محليًا):

```powershell
npm run dev:bsc-mock
```

النافذة 3 — Worker محليًا على `http://127.0.0.1:8787` (مع `--test-scheduled` لتفعيل مسار Cron المحلي):

```powershell
npm run worker:dev
```

### ج) اختبار البوت + Media Kit المجاني + عنوان Pro

النافذة 4 — PowerShell:

```powershell
# فحص الصحة
Invoke-RestMethod http://127.0.0.1:8787/health

# صفحة Media Kit المجانية (بعلامة مائية) لقناة محفوظة بعد data:collect
$kit = Invoke-WebRequest http://127.0.0.1:8787/kit/cointelegraph_arabic -UseBasicParsing
$kit.StatusCode
$kit.Headers["X-ChannelScope-Watermark"]   # free

# Webhook بدون السر → 401
try {
  Invoke-RestMethod -Method Post -Uri http://127.0.0.1:8787/telegram/webhook -ContentType "application/json" -Body '{"update_id":1}'
} catch { $_.Exception.Response.StatusCode.value__ }

# إعداد ترويسة السر
$headers = @{
  "Content-Type" = "application/json"
  "X-Telegram-Bot-Api-Secret-Token" = "local-dev-secret-change-me"
}
$uid = 900001

# 1) إرسال قناة عامة (بعد /start أو مباشرة) → بطاقة أداء + رابط Media Kit + زر ترقية Pro
$channel = @{
  update_id = 2
  message = @{
    message_id = 2
    from = @{ id = $uid; is_bot = $false; first_name = "Tester"; username = "tester" }
    chat = @{ id = $uid; type = "private" }
    text = "@cointelegraph_arabic"
  }
} | ConvertTo-Json -Depth 6
Invoke-RestMethod -Method Post -Uri http://127.0.0.1:8787/telegram/webhook -Headers $headers -Body $channel

# 2) الضغط على زر "ترقية إلى Pro (10 USDT)" (callback) → عنوان BEP20 دائم + تحذير BEP20 فقط
$upgrade = @{
  update_id = 3
  callback_query = @{
    id = "cb-local-1"
    from = @{ id = $uid; is_bot = $false; first_name = "Tester"; username = "tester" }
    message = @{ message_id = 2; chat = @{ id = $uid; type = "private" } }
    data = "pro:upgrade"
  }
} | ConvertTo-Json -Depth 6
Invoke-RestMethod -Method Post -Uri http://127.0.0.1:8787/telegram/webhook -Headers $headers -Body $upgrade

# 3) قراءة عنوان الإيداع الدائم للمستخدم من D1 المحلية
$rows = node scripts/wrangler.ts d1 execute channelscope-db --local --command="SELECT da.address FROM deposit_addresses da JOIN users u ON u.id = da.user_id WHERE u.telegram_user_id = $uid;" -c worker/wrangler.toml --json | ConvertFrom-Json
$depositAddress = $rows[0].results[0].address
$depositAddress
```

- راقب نافذة `dev:telegram-mock`: ستظهر رسالة بطاقة القناة مع رابط `http://127.0.0.1:8787/kit/<channel>`، ثم رسالة عنوان الإيداع الدائم مع التحذير:
  `BEP20 فقط — أرسل 11 USDT لتغطية رسوم السحب`.
- القناة الموجودة في D1 تُقرأ من D1 خلال 24 ساعة؛ أي معرف قناة عامة آخر يُجلب من `t.me/s` ويُحفظ في D1 ثم تظهر له صفحة `/kit/<channel>`.
- Header صفحة `/kit` يبقى `free` ما دام لا يوجد اشتراك Pro نشط مرتبط بالقناة.

### د) اختبار يوم 4 محليًا نهاية لطرف (إيداع 11 USDT → Pro → إزالة العلامة المائية)

بعد الحصول على `$depositAddress` أعلاه (من نفس نافذة PowerShell):

```powershell
# 1) إضافة دفعة نهائية 11 USDT إلى عنوان الإيداع في Mock BSC (block بتأكيدات 10)
$transfer = @{ to = $depositAddress; amount = "11" } | ConvertTo-Json
Invoke-RestMethod -Method Post -Uri http://127.0.0.1:8789/__mock/transfer -ContentType "application/json" -Body $transfer

# 2) تشغيل مراقب الإيداعات (Cron handler) يدويًا
Invoke-WebRequest -Uri "http://127.0.0.1:8787/__scheduled" -UseBasicParsing

# 3) ربط القناة بحساب Pro النشط
$link = @{
  update_id = 4
  message = @{
    message_id = 4
    from = @{ id = $uid; is_bot = $false; first_name = "Tester"; username = "tester" }
    chat = @{ id = $uid; type = "private" }
    text = "/link @cointelegraph_arabic"
  }
} | ConvertTo-Json -Depth 6
Invoke-RestMethod -Method Post -Uri http://127.0.0.1:8787/telegram/webhook -Headers $headers -Body $link

# 4) التحقق من Media Kit بدون علامة مائية
$proKit = Invoke-WebRequest http://127.0.0.1:8787/kit/cointelegraph_arabic -UseBasicParsing
$proKit.StatusCode
$proKit.Headers["X-ChannelScope-Watermark"]   # pro
$proKit.Content -match "علامة مائية"          # False
```

- في نافذة `dev:telegram-mock` تظهر رسالة التفعيل:
  `🎉 تم تفعيل اشتراك Pro!` مع `📅 تاريخ الانتهاء` بعد 30 يومًا و`💼 رصيدك المتبقي: 1 USDT`.
- في نافذة `worker:dev` يظهر سطر `Deposit monitor summary: {...}` يحتوي `newDeposits: 1`, `creditsApplied: 1`, `proActivated: 1` و`rpcHost: "127.0.0.1:8789"`.
- **الدفع الجزئي:** كرر الخطوات بمستخدم جديد مثل `$uid = 900002`، ثم أضف دفعة `amount = "5"` وشغّل `/__scheduled`: تظهر رسالة `وصل 5 USDT؛ رصيدك الحالي 5، أضف 5 للتفعيل`. أضف دفعة `amount = "6"` وشغّل `/__scheduled` مرة أخرى: يُفعّل Pro ويبقى `1 USDT`.
- **منع التكرار:** بعد إعادة تعيين المؤشر (`DELETE FROM monitor_state;`) وإعادة تشغيل `/__scheduled` على نفس الدفعة تظهر `duplicateDeposits: 1` و`creditsApplied: 0` ويبقى الرصيد كما هو.
- **التذكير والتجديد:** التذكير قبل يومين (اليوم 28) والتجديد التلقائي عند الانتهاء (أو انتهاء الاشتراك عند نقص الرصيد) مُغطّاة بمحاكاة زمنية في `tests/monitor.test.ts`.

### هـ) التحقق من جداول اليوم 4 في D1 المحلية

```powershell
# الدفعات النهائية المقيدة
node scripts/wrangler.ts d1 execute channelscope-db --local --command="SELECT tx_hash, log_index, amount_raw, confirmations, finalized, credited_at FROM deposits ORDER BY id;" -c worker/wrangler.toml --json

# الأرصدة (uint256 نصي: 1 USDT = 1000000000000000000)
node scripts/wrangler.ts d1 execute channelscope-db --local --command="SELECT u.telegram_user_id, ab.balance_raw FROM account_balances ab JOIN users u ON u.id = ab.user_id;" -c worker/wrangler.toml --json

# الاشتراكات
node scripts/wrangler.ts d1 execute channelscope-db --local --command="SELECT user_id, plan, status, started_at, expires_at FROM subscriptions;" -c worker/wrangler.toml --json

# دفتر القيود (إيداع + خصم الاشتراك)
node scripts/wrangler.ts d1 execute channelscope-db --local --command="SELECT user_id, entry_type, direction, amount_raw, balance_after_raw, idempotency_key FROM ledger_entries ORDER BY id;" -c worker/wrangler.toml --json
```

### و) أوامر مساعدة

```powershell
npm test                # 71 اختبارًا: البوابتان، schema.sql، البوت، Media Kit، المراقب/Pro، الموقع/الترتيب، تقرير التحقق، وحلقات النمو
npm run typecheck       # TypeScript صارم لكل الملفات
npm run worker:dry-run  # بناء Worker والتحقق من الحجم والـ bindings وcron بدون نشر
npm run gate:data       # بوابة البيانات (Day 1)
npm run gate:payments   # بوابة الدفع watch-only (Day 1)
npm run xpub:check      # فحص xpub من stdin محليًا (watch-only) قبل تفعيل Pro
npm run site:build      # توليد الموقع الثابت إلى site/dist (Day 5)
npm run site:preview    # معاينة الموقع محليًا على http://127.0.0.1:8090/
npm run leaderboard:dry-run    # طباعة منشور الترتيب بدون إرسال (Day 5)
npm run leaderboard:publish    # إرسال منشور الترتيب (يحتاج توكن وقناة الترتيب)
npm run validation:report      # تقرير تجربة الـ10 أيام (Day 6)
npm run indexnow               # إرسال sitemap إلى IndexNow بعد النشر (Day 7)
npm run ranking:intro          # منشور تعريف قناة الترتيب + تثبيته (--dry-run للمعاينة)
npm run bot:profile            # مزامنة وصف البوت وقائمة الأوامر عبر Bot API (--dry-run للمعاينة)
```

لإعادة تعيين قاعدة D1 المحلية بالكامل: أوقف `worker:dev` ثم احذف المجلد `worker/.wrangler` وأعد `npm run db:migrate:local` و`npm run data:collect`.

## 5) مراقب الإيداعات (Day 4) — كيف يعمل؟

- **التشغيل:** `worker/wrangler.toml` يعرّف `[triggers] crons = ["*/15 * * * *"]`، و`worker/src/index.ts` يصدّر `scheduled` الذي ينفّذ `runDepositMonitor` (نفس المنطق قابل للاختبار مباشرةً).
- **المسح:** `payments/transfers.ts` يقرأ `deposit_addresses`، ويتصل بأول RPC سليم من القائمة (مع failover عند فشل HTTP/الشبكة/`chainId != 56`/فشل التحقق من عقد USDT)، ثم يستدعي `eth_getLogs` على عقد USDT الرسمي فقط لأحداث `Transfer` إلى عناوين المستخدمين.
- **التحقق:** كل endpoint يجب أن يعيد `eth_chainId = 0x38`، وbytecode غير فارغ لعقد USDT الرسمي، و`decimals() == 18`.
- **النهائية:** لا تُسجَّل دفعة ولا تُقيَّد إلا إذا كان عدد التأكيدات ≥ 10 (`latestBlock - blockNumber + 1 >= 10`)، والمسح يتوقف عند `latestBlock - 9`.
- **القيد:** يُدرج الصف في `deposits` بقيد `UNIQUE (chain_id, tx_hash, log_index)`؛ إعادة المسح لنفس الحدث لا تنشئ صفًا ولا تقيد الرصيد مرة أخرى.
- **الدفتر:** `worker/src/ledger.ts` يحدّث `account_balances` و`ledger_entries` في batch ذري مع CAS على الرصيد ومفتاح idempotency فريد (`deposit:56:<tx>:<logIndex>` للإيداع، `subscription:deposit:<depositId>` للخصم، `renewal:<subId>:<oldExpiry>` للتجديد).
- **التفعيل:** إذا أصبح الرصيد ≥ 10 USDT يُخصم 10 USDT ويُفعّل Pro 30 يومًا (أو يُمدد الاشتراك النشط 30 يومًا) ويبقى الفائض في الرصيد؛ وإن كان أقل تُرسل رسالة المبلغ الناقص.
- **التذكير والتجديد:** عند دخول آخر يومين قبل `expires_at` يُرسل تذكير مرة واحدة لكل فترة؛ وعند `expires_at <= now` يُجدد تلقائيًا إذا كان الرصيد ≥ 10 USDT، وإلا يُعلَّم الاشتراك `expired`.
- **Fail-Closed:** إذا فشلت كل endpoints أو فشل التحقق من العقد/الشبكة، تفشل الدورة دون قيد أي دفعة أو تحديث المؤشر.

## 6) محرك الاكتشاف (اليوم 5): الموقع الثابت + منشور الترتيب + GitHub Actions

### أ) مولّد الموقع الثابت (`site/`) ومعاينته محليًا

يقرأ المولّد القنوات واللقطات وإحصاءات المنشورات فقط (لا نصوص رسائل) من D1 المحلية عبر Wrangler، أو من remote D1 مع `--remote`، أو من ملف SQLite عبر `--sqlite <path>` للاختبارات، ثم يولّد موقعًا عربيًا RTL جاهزًا لـ Cloudflare Pages في `site/dist/`:

- `index.html`: الصفحة الرئيسية — أداة «أنشئ Media Kit لقناتك في 30 ثانية» + لوحة صدارة أفضل قنوات الكريبتو العربية + بطاقتا المسارين `/ads/` و`/monetize/` + رابط البوت.
- `ads/index.html` و`monetize/index.html`: صفحتا هبوط تجربة الـ10 أيام للمعلنين وأصحاب القنوات (بدون دفع).
- `c/<channel>/index.html`: صفحة كل قناة عامة (غير منسحبة). تحمل `<meta name="robots" content="noindex, nofollow">` إذا كان عدد لقطات `PASS` أقل من 7، وتتحول تلقائيًا إلى `index, follow` عند بلوغ 7 لقطات أو أكثر.
- `sitemap.xml`: يشمل الرئيسية و`/ads/` و`/monetize/` + صفحات القنوات المؤهلة للفهرسة فقط (7 لقطات PASS أو أكثر).
- `robots.txt`: يوجّه الزواحف إلى `sitemap.xml` ويتحدث تلقائيًا حسب `SITE_BASE_URL`.
- `404.html` و`assets/style.css` و`assets/track.js` و`_headers` (ترويسات أمان + CSP).

**إضافات اليوم 7 (داخل المولّد نفسه):**
- كل صفحة قناة تحمل عنوانًا ووصفًا خاصين بها + بيانات منظمة JSON-LD (`ProfilePage` + `Organization`) مع تهريب آمن للعناوين، والرئيسية تحمل `WebSite`، وصفحتا `/ads/` و`/monetize/` تحملان `Service`.
- وسم «✅ ملكية القناة موثّقة» يظهر تلقائيًا في صفحة القناة والرئيسية و Media Kit وبطاقة البوت فقط عند وجود طلب `claim` بحالة `verified` في `validation_leads` (طلب معلّق لا يُظهر الوسم).
- ملف التحقق من IndexNow `channelscope2026indexnow.txt` يُولَّد في جذر الموقع ويُقدَّم عبر Pages ومرآة Worker (قائمة مسارات المرآة تشمل الملف).

قواعد إضافية: القنوات التي عليها `opted_out_at` تُستبعد كليًا من الصفحات والترتيب وsitemap؛ كل العناوين تُهرَّب من HTML/XML؛ القيم الناقصة تظهر «—» ولا تُختلق أرقام؛ وأي فشل في القراءة أو الإعداد يخرج بكود غير صفري دون استبدال `site/dist` القديم (Fail-Closed).

```powershell
# 1) توليد الموقع من D1 المحلية (يتطلب أن تكون قد نفذت db:migrate:local و data:collect)
npm run site:build

# أو مع عنوان محلي ثابت حتى تكون روابط canonical وsitemap مطابقة للمعاينة:
npm run site:build -- --site-base-url http://127.0.0.1:8090 --bot-url https://t.me/ChannelScopeBot

# 2) المعاينة المحلية (بدون نشر) — افتح http://127.0.0.1:8090/
npm run site:preview
```

- خيارات `site:build`: `--out <dir>` (افتراضي `site/dist`)، `--db <name>`، `--remote`، `--sqlite <path>`، `--site-base-url <url>`، `--bot-url <url>`.
- خيارات `site:preview`: `--dir <path>` (افتراضي `site/dist`)، `--port <n>` (افتراضي `8090`)، `--host <addr>`.
- يمكن وضع `SITE_BASE_URL` و`TELEGRAM_BOT_URL` (أو `TELEGRAM_BOT_USERNAME`) في `.env` المحلي (مستبعد من Git) بدل تمريرهما في كل أمر.
- **ملاحظة محلية:** قاعدة D1 المحلية الحالية فيها لقطة أو لقطتان لكل قناة (من `data:collect`)، لذلك ستظهر كل صفحات القنوات بـ `noindex` وسيحتوي `sitemap.xml` على الرئيسية فقط — وهذا هو السلوك الصحيح. تتحول الصفحات إلى `index, follow` وتدخل sitemap تلقائيًا بعد تراكم 7 لقطات PASS بمرور الأيام؛ الحالتان (6 لقطات و7 لقطات) مُختبرتان في `tests/site.test.ts`.
- للتحقق السريع من المخرجات: `Get-Content site/dist/sitemap.xml` و`Select-String -Path site/dist/c/cointelegraph_arabic/index.html -Pattern 'name="robots"'`.

### ب) ناشر منشور الترتيب (`site/leaderboard.ts`)

- يختار أفضل 5 قنوات من `ranked` (مرتبة بمزيج 50% نمو المشتركين منذ أول لقطة + 50% معدل التفاعل = متوسط المشاهدات ÷ المشتركين، مع استبعاد القنوات المنسحبة)، ويجهّز منشورًا عربيًا HTML يتضمن أسماء القنوات ومعرّفاتها والمشتركين ومتوسط المشاهدات والنمو والتفاعل وروابط الصفحات + رابط البوت + رابط الموقع.
- يدعم `--period daily|weekly` (`التقرير اليومي` / `التقرير الأسبوعي`)، و`--limit <n>` (افتراضي 5)، و`--dry-run` الذي يطبع المنشور فقط دون أي طلب شبكة أو أسرار تيليجرام.

```powershell
# معاينة منشور الترتيب محليًا (لا يتصل بتيليجرام ولا يحتاج توكن)
npm run leaderboard:dry-run
npm run leaderboard:dry-run -- --period weekly

# أو مباشرة من D1 المحلية مع عنواني الموقع والبوت
node site/leaderboard.ts --dry-run --site-base-url http://127.0.0.1:8090 --bot-url https://t.me/ChannelScopeBot
```

**اختبار الإرسال محليًا عبر Mock Telegram (بدون قناة حقيقية):**

النافذة 1:

```powershell
npm run dev:telegram-mock
```

النافذة 2 — PowerShell (تضع متغيرات مؤقتة للجلسة فقط):

```powershell
$env:TELEGRAM_BOT_TOKEN = "TEST_TOKEN"
$env:TELEGRAM_LEADERBOARD_CHAT_ID = "@test_rank"
$env:TELEGRAM_API_BASE = "http://127.0.0.1:8788"
npm run leaderboard:publish -- --period weekly
Remove-Item Env:TELEGRAM_BOT_TOKEN, Env:TELEGRAM_LEADERBOARD_CHAT_ID, Env:TELEGRAM_API_BASE
```

- في نافذة `dev:telegram-mock` تظهر رسالة JSON لطلب `sendMessage` تحتوي `chat_id: "@test_rank"` والمنشور الكامل؛ لم يُرسل شيء إلى تيليجرام الحقيقي.
- الإرسال الحقيقي يتطلب `TELEGRAM_BOT_TOKEN` (البوت يجب أن يكون مشرفًا في قناة الترتيب) و`TELEGRAM_LEADERBOARD_CHAT_ID` (مثل `@ChannelScopeRank` أو `-1001234567890`)، ويمكن وضعهما في `.env` المحلي أو GitHub Secrets. التوكن لا يُطبع في السجلات أو الأخطاء.
- خيارات إضافية: `--chat-id <id>`، `--site-base-url <url>`، `--bot-url <url>`، `--db <name>`، `--remote`، `--sqlite <path>`، `--help`.

### ج) أتمتة GitHub Actions (`.github/workflows/collect-and-publish.yml`)

الـ Workflow مُفعّل ويعمل في المستودع (نجح أول تشغيل إنتاجي، والتفاصيل في القسم 9). يعمل يوميًا الساعة 06:00 UTC عبر `schedule`، ويدويًا عبر `workflow_dispatch` مع اختيار `period` (`daily` أو `weekly`). الخطوات بالترتيب:

1. `npm ci` ثم `npm run typecheck` و`npm test`.
2. تطبيق `schema.sql` على remote D1 (idempotent).
3. `node scraper/persist.ts --remote` — بوابة البيانات Fail-Closed: عند `VERDICT: FAIL` يخرج السكربت غير صفري وتتوقف بقية الخطوات (لا حفظ ولا نشر ولا منشور).
4. `node site/build.ts --remote --out site/dist` — توليد الموقع من remote D1.
5. `node scripts/wrangler.ts pages deploy site/dist --project-name "$CLOUDFLARE_PAGES_PROJECT" --branch main` — النشر على Cloudflare Pages.
6. `node site/leaderboard.ts --remote --period ...` — إرسال منشور الترتيب إلى قناة الترتيب عبر Telegram Bot API. الجدولة اليومية 06:00 UTC (الأحد–الخميس والسبت `daily`، والجمعة `weekly`).
7. `node scripts/indexnow.ts --sitemap site/dist/sitemap.xml` — إرسال روابط sitemap المؤهلة فقط إلى IndexNow بعد نجاح النشر.
8. خطوتان اختياريتان عبر `workflow_dispatch`: `pin_intro` لإرسال وتثبيت منشور تعريف القناة، و`sync_profile` لمزامنة وصف البوت وأوامره. أي فشل في خطوة أساسية يمنع ما بعدها.

**إعداد الإنتاج لمرة واحدة (تم بالفعل في هذا المستودع؛ للتوثيق):**

1. أنشئ قاعدة D1 بعيدة وحدّث `database_id` في `worker/wrangler.toml`:
   ```powershell
   npx wrangler d1 create channelscope-db
   ```
2. أنشئ مشروع Cloudflare Pages (أو غيّر متغير `CLOUDFLARE_PAGES_PROJECT`):
   ```powershell
   npx wrangler pages project create channelscope --production-branch main
   ```
3. في GitHub: `Settings → Secrets and variables → Actions`:
   - **Secrets:** `CLOUDFLARE_API_TOKEN` (صلاحيات D1 Edit + Pages Edit)، `CLOUDFLARE_ACCOUNT_ID`، `TELEGRAM_BOT_TOKEN`، `TELEGRAM_LEADERBOARD_CHAT_ID`.
   - **Variables (اختيارية):** `SITE_BASE_URL` (مثل `https://channelscope.pages.dev` أو نطاقك المخصص)، `TELEGRAM_BOT_URL` (مثل `https://t.me/YourBotUsername`)، `CLOUDFLARE_PAGES_PROJECT` (افتراضي `channelscope`). محليًا فقط يمكن استخدام `TELEGRAM_BOT_USERNAME` في `.env` بدل الرابط الكامل.
4. شغّل الـ Workflow يدويًا أولًا للتأكد من نجاح الخطوات. لا تضع أي Seed/Mnemonic/Private Key في GitHub Secrets أو المتغيرات؛ الـ Workflow لا يحتاج أيًا منها.

## 7) تجربة التحقق المزدوجة (اليوم 6 — 10 أيام، بدون دفع)

الهدف: جمع إشارة طلب حقيقية لأفضل نموذج ربح قبل بناء أي دفع/أتمتة، مع **صفر دخل مفترض** و**صفر التزام مالي**. خلال الأيام العشرة لا توجد مدفوعات ولا احتجاز أموال؛ كل شيء "تسجيل اهتمام".

### أ) الصفحات ومسارات البوت

| الصفحة | الجمهور | زر البوت (Deep link) | أسئلة البوت | الجدول |
|---|---|---|---|---|
| `/ads/` | المعلنون | `?start=ads` أو `?start=ads_<channel>` | اسم المشروع ← القناة/الباقة (أفضل 6 قنوات) ← الميزانية ← تأكيد | `validation_leads` (`advertiser`) |
| `/monetize/` | أصحاب القنوات | `?start=monetize` أو `?start=monetize_<channel>` | معرف القناة ← هل يبيع اشتراكًا مدفوعًا حاليًا؟ ← السعر المتوقع ← تأكيد | `validation_leads` (`owner`) |
| صفحة القناة `/c/<channel>/` | الطرفان | `?start=claim_<channel>` | نشر كود `CS-XXXXXX` مؤقتًا في القناة العامة ثم زر «تحققت» | `validation_leads` (`claim`) |

- `POST /start` يعرض زرّي «📣 أعلن في قنوات الكريبتو» و«💰 اربح من قناتك»؛ كل بدء يكتب `bot_start` في `validation_events`.
- `POST /api/event` (من `assets/track.js`) يسجّل فقط: `ads_view`, `monetize_view`, `cta_click` — بدون IP أو معرّف مستخدم أو محتوى رسائل، وبحد أقصى 2KB للطلب.
- توثيق الملكية يجلب `https://t.me/s/<channel>` ويتحقق من ظهور الكود فيه؛ لا يخزّن نص المنشور (فقط الكود في `answers_json`). عند النجاح تتحول حالة الطلب إلى `verified` ويُسجّل `claim_verified`.
- جميع روابط الصفحات و`track.js` تُولَّد ضمن `site/dist`، وتُخدَم عبر مرآة Worker مع Cache-Control قصير لـ HTML (`max-age=0, s-maxage=60`) حتى لا تعلق صفحات الأمس.

### ب) تقرير القرار

```powershell
# من remote D1 (الإنتاج)
npm run validation:report -- --remote

# من D1 المحلية أو ملف SQLite (اختبارات/معاينة)
npm run validation:report
npm run validation:report -- --sqlite .\path\to\db.sqlite --json
```

- العتبات في `scripts/validation-report.ts`:
  - **سوق الإعلانات الموثّق (`/ads/`)**: ≥ 50 زيارة، ≥ 15 بدء بوت من روابط المعلنين، ≥ 3 طلبات مؤهلة (ميزانية ≥ $100)، ≥ 2 توثيق ملكية ناجح.
  - **اشتراكات USDT للقنوات (`/monetize/`)**: ≥ 50 زيارة، ≥ 10 بدء بوت من روابط أصحاب القنوات، ≥ 5 أصحاب قنوات يبيعون اشتراكًا مدفوعًا حاليًا.
- مصفوفة القرار: `ads_winner` / `monetize_winner` / `both_validated` / `inconclusive_distribution` (إجمالي الزيارات < 100 ← مدّد إلى 30 يومًا وحسّن التوزيع) / `neither_validated` (أوقف أو أعد صياغة العرض).
- التقرير يفلتر بنافذة آخر 10 أيام افتراضيًا (`--days n`)، ويستبعد الأحداث خارج النافذة، ولا يعدّ `claim_verified` ضمن أحداث الصفحات.
- الـ Workflow اليومي ينشر الموقع ويضيف سطر CTA في منشور الترتيب يشير إلى `/ads/` و`/monetize/`.

### ج) خطة الأيام العشرة

- **اليوم 1–2 (مُنجز):** بناء الصفحتين + مسارات البوت + الجداول + التقرير + الاختبارات، وتطبيق المخطط على remote D1 ونشر Worker والموقع.
- **اليوم 3–10 (قياس فقط):** لا تغيير في العرض أو التسعير؛ راقب `npm run validation:report -- --remote` يوميًا. أي تواصل يدوي أو نشر مدفوع ممنوع في هذه المرحلة.
- **القرار بعد اليوم 10:** إذا لم تصل الزيارات إلى 100 فهذه مشكلة توزيع لا فكرة؛ إن تجاوزت العتبات نموذج واحد فابدأ بأول 5 صفقات/عملاء يدويًا عبر الكود قبل أي أتمتة دفع. لا تُبنى بوابات دفع جديدة في هذه المرحلة، والدفع الوحيد المسموح لاحقًا هو USDT على BSC BEP20.

## 8) بوابة الدفع (اليوم 1)

```powershell
Copy-Item .env.example .env
npm run gate:payments
```

- تتحقق من `chainId 56` وعقد USDT الرسمي `0x55d398326f99059fF775485246999027B3197955` (`decimals = 18`) وتقرأ 5 أرصدة بـ `BigInt`.
- أسرار الإنتاج (xpub الحقيقي، توكن البوت، سر الـ Webhook) تُوضع لاحقًا عبر `wrangler secret put` ولا تُكتب في `wrangler.toml` أو Git.

## 9) الحالة الإنتاجية وتفعيل Pro

**الروابط الحية:**

- الموقع (مرآة العامل على Cloudflare Workers — تعمل على الشبكات التي تحجب `pages.dev`): `https://channelscope.matchingai-studio.workers.dev/`
- أصل Cloudflare Pages: `https://channelscope.pages.dev` (يستخدمه الـ Worker كمصدر للمرآة)
- بوت تيليجرام: `https://t.me/ChannelScopeeBot`
- قناة الترتيب العامة: `https://t.me/ChannelScopeRanking` (`chat_id = -1006046352441`، البوت مشرف فيها)
- صحة الـ Worker: `https://channelscope.matchingai-studio.workers.dev/health`

**البنية المنشورة:**

- Remote D1: `channelscope-db` (`worker/wrangler.toml` يحمل `database_id` الإنتاجي) — 29 قناة كريبتو عربية نشطة/مراقبة ولقطات يومية؛ لا تدخل لقطات المعاينة الحية من البوت (`gate_verdict IS NULL`) إلى الموقع العام أو الترتيب، والترتيب يستبعد القنوات دون 1000 مشترك. عناوين الإيداع والاشتراكات تُنشأ عند استخدام Pro.
- Worker: `channelscope.matchingai-studio.workers.dev` مع Cron كل 15 دقيقة لمراقب الإيداعات + Webhook للبوت + صفحات `/kit/<channel>` + مرآة الموقع.
- Cloudflare Pages: مشروع `channelscope` (إنتاج على فرع `main`). الـ Workflow يعيد البناء والنشر يوميًا.
- GitHub Actions (`Collect and Publish`): Secrets المضبوطة هي `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN` (صلاحيات D1 Edit + Pages Edit فقط), `TELEGRAM_BOT_TOKEN`, `TELEGRAM_LEADERBOARD_CHAT_ID`؛ والمتغيرات `SITE_BASE_URL=https://channelscope.matchingai-studio.workers.dev`, `TELEGRAM_BOT_URL=https://t.me/ChannelScopeeBot`, `CLOUDFLARE_PAGES_PROJECT=channelscope`.
- صفحات القنوات تبدأ بـ `noindex, nofollow` وتتحول تلقائيًا إلى `index, follow` وتدخل `sitemap.xml` بعد تراكم 7 لقطات `PASS` لكل قناة.

**تفعيل Pro (مفعّل بـ xpub حقيقي Watch-only):**

- `BEP20_XPUB` مضبوط كسر Worker (ديسمبر 2026) بعد فحصه محليًا عبر `npm run xpub:check` (depth 3، watch-only، يشتق مسار `m/44'/60'/0'/0/i`). القيمة الحقيقية لا توجد في Git ولا في أي سجل؛ لا يستخدم الإنتاج أبدًا الـ xpub التجريبي الموجود في `.env.example`.
- زر الترقية يظهر الآن في بطاقة القناة عبر البوت (ويعود للاختفاء تلقائيًا Fail-Closed إذا أُزيل السر). أول ضغطة تنشئ عنوان إيداع BEP20 دائمًا وفريدًا للمستخدم، ومراقب Cron يقيّد دفعات USDT BEP20 الرسمية النهائية (10 تأكيدات) في دفتر `BigInt` ويفعّل/يجدد Pro تلقائيًا.
- لتدوير المفتاح لاحقًا (من مالك المحفظة فقط) عبر stdin دون ظهوره في سجل الأوامر:
  ```powershell
  Get-Content <xpub-file> | npm run xpub:check
  Get-Content <xpub-file> | node scripts/wrangler.ts secret put BEP20_XPUB -c worker/wrangler.toml
  ```
- استخدم **xpub فقط** (Watch-only) بمستوى الحساب `m/44'/60'/0'` (depth 3) أو مستوى السلسلة الخارجية `m/44'/60'/0'/0` (depth 4) من محفظة تملكها. يُرفض master xpub وأي `xprv`/`tprv`/`ypub`/`zpub`.

## 10) حلقات النمو (اليوم 7) — كود فقط بصفر تكلفة

الهدف: أن يكتشف المستخدمون الأداة ويجرّبوها دون أي تواصل يدوي أو إعلانات مدفوعة. كل ما يلي يعمل تلقائيًا من الكود ومتاح للمعاينة المحلية:

### أ) وضع Inline في البوت (`worker/src/inline.ts` + `worker/src/telegram.ts`)

- داخل أي مجموعة/دردشة: `@ChannelScopeeBot اسم القناة` يعرض بطاقة القناة من **أحدث لقطة PASS** (المشتركون، متوسط المشاهدات، التفاعل، آخر تحديث) مع أزرار: «أعلن في هذه القناة» (`ads_<channel>`)، «سجّل قناتك» (`monetize_<channel>`)، «صفحة Media Kit»، و«وثّق الملكية» (`claim_<channel>`).
- البحث يقبل اسم المستخدم أو جزءًا من العنوان (عربي/إنجليزي)، والاستعلام الفارغ يعرض أفضل القنوات العامة. القنوات المنسحبة (`opted_out_at`) والقنوات بلا لقطة PASS لا تظهر أبدًا، والاستعلام بلا نتيجة يعرض بطاقة تعريفية عامة بالأداة. الاستعلامات تُهرَّب من HTML ولا تُستدعى أي شبكة خارج D1.
- **تفعيل إلزامي مرة واحدة من مالك البوت عبر BotFather:** `/setinline` ثم اختيار البوت (لا توجد دالة Bot API لتفعيل الوضع). لا يحتاج الـ Workflow أي إعداد إضافي.
- **مهم عند ضبط الـ Webhook:** يجب أن تتضمن `allowed_updates` النوع `inline_query` (الإعداد الإنتاجي الحالي: `["message", "inline_query", "callback_query"]`) مع نفس `secret_token` المضبوط في `TELEGRAM_WEBHOOK_SECRET`، وإلا فلن يصل البوت أي استعلام Inline. يمكن التحقق عبر Bot API `getMe` (الحقل `supports_inline_queries`) و`getWebhookInfo`.

### ب) وسم التوثيق وCTAs المشاركة

- بعد نجاح توثيق ملكية قناة عبر مسار `claim` (كود `CS-XXXXXX` يظهر في `t.me/s/<channel>`)، يظهر وسم «✅ ملكية موثّقة» تلقائيًا في صفحة القناة على الموقع، والرئيسية، وترتيب المنشور، و`/kit/<channel>`، وبطاقة البوت. لا يظهر لأي طلب معلّق/مرفوض.
- صفحة `/kit/<channel>` المجانية تعرض أزرار «📣 أعلن في هذه القناة»، «💰 هذه قناتك؟ سجّلها»، «🔐 وثّق الملكية»، «🚀 أنشئ Media Kit لقناتك في 30 ثانية»، و«📤 شارك الصفحة» (رابط مشاركة تيليجرام جاهز). النسخة Pro تحتفظ بزر الإعلان والمشاركة فقط دون كلمة العلامة المائية.
- رسالة `/start` تشرح الوضع Inline، وأوامر البوت صارت تشمل `start` و`link` و`cancel`.

### ج) SEO + IndexNow

- `site/build.ts` يولّد `channelscope2026indexnow.txt` (مفتاح تحقق عام وليس سرًا) في جذر الموقع؛ الثابت في `shared/indexnow.ts` ويُستخدم في المولّد والمرآة وسكربت الإرسال.
- بعد نشر Pages يقرأ `scripts/indexnow.ts` ملف `site/dist/sitemap.xml` (الروابط المؤهلة فقط: الرئيسية + `/ads/` + `/monetize/` + صفحات القنوات ذات 7 لقطات PASS) ويرسله إلى `https://api.indexnow.org/indexnow`. يدعم `--dry-run` (يطبع الحمولة JSON دون شبكة) و`--sitemap` و`--key` و`--key-location` و`--endpoint`.
- ملاحظة نشر: إن لم يُفعّل IndexNow تلقائيًا بعد أول تشغيل، تحقق من وصول `/<key>.txt` على عنوان `SITE_BASE_URL` ثم أعد التشغيل يدويًا عبر `npm run indexnow`.

### د) قناة الترتيب وملف البوت

- `npm run ranking:intro -- --dry-run` يطبع منشور التعريف العربي (يشرح الأداة والوضع Inline والمسارين `/ads/` و`/monetize/` مع أزرار)؛ بدون `--dry-run` يرسله إلى `TELEGRAM_LEADERBOARD_CHAT_ID` ويثبّته عبر `pinChatMessage` (يتطلب أن يكون البوت مشرفًا في القناة). متاح أيضًا من الـ Workflow بخيار `pin_intro`.
- `npm run bot:profile -- --dry-run` يطبع خطة تحديث ملف البوت (`setMyName`, `setMyShortDescription`, `setMyDescription`, `setMyCommands`)؛ بدون `--dry-run` يطبّقها عبر Bot API باستخدام `TELEGRAM_BOT_TOKEN` (التوكن لا يظهر في الأخطاء). متاح من الـ Workflow بخيار `sync_profile`.
- للاختبار محليًا دون تيليجرام الحقيقي: شغّل `npm run dev:telegram-mock` واضبط `TELEGRAM_BOT_TOKEN="TEST_TOKEN"` و`TELEGRAM_API_BASE="http://127.0.0.1:8788"` ثم نفّذ `npm run bot:profile` أو `npm run ranking:intro -- --chat-id @test_rank`. الاختبارات الآلية في `tests/growth.test.ts` (7 اختبارات: Inline، الوسم وCTAs، SEO/JSON-LD/IndexNow، سكربت IndexNow وCLI، ملف البوت، منشور التعريف والتثبيت، ومرآة Worker للمفتاح وWebhook).

## ملاحظات أمنية

- لا يوجد في الكود أي Seed/Mnemonic/Private Key؛ الاشتقاق watch-only من `xpub` فقط، والسكربت يرفض `xprv` و`tprv` و`ypub/zpub` و`xpub` بمستوى master.
- الـ Webhook محمي بمقارنة ثابتة الزمن لترويسة `X-Telegram-Bot-Api-Secret-Token`، ولا يُسجَّل توكن البوت في الأخطاء.
- صفحة Media Kit المجانية تحمل علامة مائية ثابتة ومتكررة، وترفض عرض أي قناة عليها `opted_out_at` (410) حتى لو كانت مرتبطة بـ Pro.
- إزالة العلامة المائية في `/kit` مشروطة بوجود `channel_links` لمستخدم لديه اشتراك `active` و`expires_at > now`؛ عند الفشل أو انتهاء الاشتراك تعود العلامة المائية (Fail-Closed).
- مراقب الإيداعات للقراءة فقط (`eth_chainId`, `eth_blockNumber`, `eth_getCode`, `eth_call`, `eth_getLogs`)؛ لا يوقّع معاملات ولا يملك مفاتيح خاصة.
- كل الحسابات المالية بـ `BigInt`/نص uint256 (`amount_raw`, `balance_raw`)؛ لا `Number`/`parseFloat`/`toFixed` للمبالغ.
- مولّد الموقع يقرأ فقط ولا يكتب في D1؛ يتحقق من صيغة `username` ويهرب كل العناوين من HTML/XML، ولا يولّد صفحات للقنوات المنسحبة أو غير ذات اللقطات. ملف `site/dist` مستبعد من Git.
- منشور الترتيب لا يُرسل شيئًا في وضع `--dry-run`، ولا يتصل بالشبكة قبل التحقق من وجود التوكن ومعرّف القناة؛ رسائل الأخطاء لا تحتوي التوكن.
- الـ Workflow يستخدم فقط أسرار GitHub (`CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_LEADERBOARD_CHAT_ID`) ولا يخزّن أي مفاتيح في المستودع.
- وضع Inline لا يقرأ إلا D1 المحلية عبر استعلامات مُعاملة (Prepared statements مع ESCAPE) ولا يستدعي شبكة؛ أي فشل قراءة يعيد بطاقة تعريفية عامة فقط دون اختلاق أرقام. نصوص القنوات تُهرَّب قبل إرسالها كـ HTML إلى تيليجرام.
- مفتاح IndexNow (`channelscope2026indexnow`) رمز تحقق عام وليس سرًا؛ لا يتضمن السكربتات أي توكن في مخرجاتها، وأخطاء Bot API تُنقّح لتحذف التوكن.
- الحالة الإنتاجية وتفعيل Pro موضحان في القسم 9. لا تُستخدم أبدًا عناوين xpub التجريبي لأموال حقيقية؛ وإزالة `BEP20_XPUB` تعيد إخفاء زر Pro تلقائيًا (Fail-Closed).
