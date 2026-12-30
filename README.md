# تورنت مفتوح — Open Torrent Search

موقع بحث تجميعي (Meta Search) بالعربية RTL وواجهة داكنة، يبحث في **مصادر تورنت قانونية ومفتوحة فقط**
ويوحّد النتائج في صفحة واحدة. مستوحى وظيفيًا من فكرة Trove Search، لكن بهوية واسم وكود مستقلين تمامًا.

- الاستضافة: **Cloudflare Pages + Pages Functions** (مجانية، بدون بطاقة، بدون قاعدة بيانات، بدون مفاتيح API).
- الواجهة: `index.html` واحد (HTML/CSS/JS بدون مكتبات).
- الـ API: `functions/api/search.js` — يجمع المصادر بالتوازي مع مهلة (timeout) لكل مصدر،
  وفشل مصدر واحد لا يُفشل البحث كاملًا (`Promise.allSettled`)، بل يظهر تنبيه «خطأ جزئي» في الواجهة.

## المصادر المستخدمة فعليًا

| المصدر | طريقة الربط | ما يوفره | ما لا يوفره (يظهر «—») |
|---|---|---|---|
| Internet Archive | Advanced Search JSON (`archive.org/advancedsearch.php`، `output=json`، مع `btih:*` لضمان وجود تورنت) | العنوان، الحجم (`item_size`)، التحميلات، التاريخ، InfoHash (`btih`) ومنه Magnet ورابط `.torrent` | Seeders / Leechers |
| LinuxTracker | صفحات HTML: البحث `/torrents/?q=`، القائمة `/torrents/`، والأعلى `/torrents/top/` (تم التحقق أيضًا من RSS الرسمي `rss.linuxtracker.org/feed.xml`) | العنوان، التصنيف، الحجم، التاريخ، Seeds/Leech/Done، InfoHash ومنه Magnet | رابط `.torrent` مباشر (لا يوجد نمط موثّق، فلا نخترعه) |
| FOSS Torrents | RSS (`fosstorrents.com/feed/torrents.xml`) مع فلترة محلية بكلمات البحث | العنوان، الوصف، رابط `.torrent` مباشر، تاريخ النشر | الحجم، Seeders، التحميلات، Magnet (الـ GUID في الخلاصة 64 حرفًا وليس InfoHash) |

### مصادر لم تُربط في النسخة الأولى (بقصد)

- **Academic Torrents**: لا يوجد بحث HTTP موثّق بالكلمات؛ الطريقة الرسمية هي تنزيل قاعدة
  `database.xml` كاملة ليلًا والبحث محليًا، وهذا ضخم وغير مناسب لـ Pages Function بدون قاعدة بيانات.
- **Public Domain Torrents**: لا يوجد API أو RSS موثّق، والربط كان سيعتمد على Scraping هش لصفحات HTML.

يمكن إضافتهما لاحقًا كـ Adapter جديد (انظر «إضافة مصدر») إذا ظهرت واجهة مستقرة ومسموحة.

## قواعد البيانات والصدق في الأرقام

- الحقول الموحدة لكل نتيجة: `id, title, infoHash, magnet, torrentUrl, sourceUrl, sizeBytes,
  seeders, leechers, downloads, publishedAt, category, source, sources, description, fileCount`.
- أي رقم لا يوفره المصدر يبقى `null` ويظهر «—» — لا تقدير ولا اختراع.
- عند دمج نتيجة مكررة من أكثر من مصدر (نفس InfoHash، أو بصمة عنوان+حجم+تصنيف عند غياب InfoHash):
  تُدمج قائمة المصادر، ويُؤخذ **أكبر** Seeders/تحميلات مُبلَّغة من مصدر واحد — لا تُجمع أرقام المصادر
  لأن نفس الـ Peers قد يُحسبون أكثر من مرة.
- أعداد LinuxTracker الخارجية (`+350 ext`) تُستبعد عمدًا للسبب نفسه؛ نعرض عدّاد التراكر نفسه فقط.
- الحماية: تنظيف عناوين/وصف المصادر من HTML، والتحقق أن الروابط `https:` فقط وأن Magnet يحمل
  InfoHash صالحًا (40 حرفًا Hex)، وحدّ لطول كلمة البحث (100 حرف) وعدد النتائج (60 كحد أقصى)،
  ومهلة 8 ثوانٍ وسقف حجم لكل مصدر، وEscape كامل عند العرض في الواجهة.

## التشغيل المحلي

المتطلبات: Node.js حديث (للاختبارات) وWrangler لتشغيل Pages Functions محليًا.

```bash
# الاختبارات (Node المدمج، بدون تثبيت حزم)
npm test

# تشغيل الموقع كاملًا مع الـ API محليًا
npx wrangler pages dev .
# ثم افتح http://localhost:8788
```

> فتح `index.html` مباشرة أو بخادم ملفات ثابت يعرض الواجهة فقط؛ البحث يحتاج الـ Function على `/api/search`.

## النشر على Cloudflare Pages

1. ادفع هذا المشروع إلى مستودع GitHub.
2. في Cloudflare Dashboard: **Workers & Pages → Create → Pages → Connect to Git** واختر المستودع.
3. إعدادات البناء: Framework preset = **None**، Build command = فارغ، Build output directory = `/` (الجذر).
4. انشر. ملف `_routes.json` يضمن أن Functions تعمل على `/api/*` فقط، وبقية الموقع ثابت.
5. لا توجد متغيرات بيئة أو أسرار مطلوبة.

## الـ API

```
GET /api/search?q=debian&category=software&sort=seeders&sources=archive,linuxtracker,foss
                &mode=search|newest|downloads&minSeeders=5&minSizeMB=100&maxSizeMB=5000&limit=30
```

- `q` فارغة + `mode=newest` = الأحدث، و`mode=downloads` = الأكثر تحميلًا (وهما وضعا فتح الموقع).
- `category`: `all | software | movies | audio | books | data | other`
  (LinuxTracker وFOSS Torrents برمجيات فقط، فلا يشاركان في بقية التصنيفات).
- `sort`: `relevance | newest | seeders | downloads | size` — القيم المجهولة تُرتَّب أخيرًا دائمًا.
- الرد يتضمن `meta.sources` بحالة كل مصدر (`ok`/`error` وعدد نتائجه) و`meta.partial` عند فشل جزئي.
- ترويسات Cache: `public, max-age=120, s-maxage=300, stale-while-revalidate=600`.

## إضافة مصدر (Adapter) جديد

في `functions/api/search.js`:

1. اكتب دالة `searchX(params, options)` تعيد مصفوفة نتائج مبنية بـ `baseResult({...})`
   (هي تتكفل بالتحقق من الروابط وMagnet وتنظيف النصوص). اترك أي حقل غير متوفر `null`.
2. استخدم `fetchText`/`fetchJson` (فيهما المهلة وسقف الحجم) ولا تستخدم `fetch` مباشرة.
3. أضف المصدر إلى `SOURCE_DEFS` و`ADAPTERS`، وأضف Checkbox له في `index.html`
   وترجمته في `SOURCE_LABELS`.
4. أضف اختبارات Fixture للدالة النقية (Parsing/Mapping) في `test/search.test.js`.
5. لا تضف إلا مصادر قانونية/مفتوحة بواجهة مستقرة ومسموحة — لا فهارس قرصنة.

## بلاغات حقوق النشر

الموقع لا يستضيف ملفات؛ النتائج والروابط من المصادر نفسها. يوجد قسم بلاغات في أسفل الواجهة
يوجّه صاحب الحق للإبلاغ لدى المصدر الأصلي عبر رابط «المصدر» في بطاقة النتيجة، فتختفي النتيجة
من هنا تلقائيًا عند حذفها هناك. عند النشر يُفضّل إضافة بريد تواصل خاص بصاحب الموقع في ذلك القسم.

## قيود معروفة

- FOSS Torrents: الخلاصة كبيرة وتُفلتر محليًا؛ لا أرقام Seeders/تحميلات/حجم منها.
- Internet Archive: لا Seeders/Leechers؛ «الأكثر تحميلًا» يعتمد على عدّاد التحميلات لديه.
- LinuxTracker: تحليل HTML قد يتأثر إذا غيّر الموقع بنية صفحاته (الاختبارات تغطي الشكل الحالي).
- «الأكثر تحميلًا» عبر المصادر تقريبي بطبيعته، لأن كل مصدر يعرّف التحميل بطريقته.
- لا توجد قاعدة بيانات: لا حسابات، لا مفضلة، ولا ترتيب تاريخي متراكم في النسخة الأولى.
