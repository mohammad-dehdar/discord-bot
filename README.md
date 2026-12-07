# بات خبری Rond-Bazzar

این Workflow هر سه ساعت فیدهای فناوری و توسعهٔ نرم‌افزار را بررسی می‌کند. Gemini خبرهای واجد شرایط را به فارسی خلاصه می‌کند و بات تا پنج خبر را با لینک مستقیم، منبع و تاریخ در `#news` می‌فرستد. اگر خبری واجد شرایط نباشد یا دریافت و پردازش دچار اختلال شود، پیام وضعیت همان نوبت منتشر می‌شود.

زمان‌های پیش‌فرض `02:00,05:00,08:00,11:00,14:00,17:00,20:00,23:00` در `Asia/Tehran` هستند. Workflow واردشده غیرفعال است و `NEWS_DRY_RUN=true` پیش‌فرض ارسال را می‌بندد. اجرای دستی داخل n8n یک نمونهٔ فارسی ثابت نمایش می‌دهد و به Gemini یا Discord وصل نمی‌شود.

## راه‌اندازی

1. روی یک میزبان همیشه‌روشن، Docker و Docker Compose را آماده کنید. این الگو از n8n و runner هر دو نسخهٔ `2.27.4` و PostgreSQL 16 استفاده می‌کند. فایل `.env.example` را به `.env` کپی کنید. برای `POSTGRES_PASSWORD`، `N8N_ENCRYPTION_KEY` و `N8N_RUNNERS_AUTH_TOKEN` سه مقدار تصادفی مستقل بگذارید. فرمان زیر یک مقدار hex تولید می‌کند. مقدار `POSTGRES_PASSWORD` را در `NEWS_DATABASE_URL` هم جای‌گذاری کنید.

   ```powershell
   node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
   ```

2. در سرور Rond-Bazzar، `#news` متنی را در دستهٔ Automation انتخاب کنید. اگر وجود ندارد، همان کانال را بسازید. در Discord، `Developer Mode` را روشن کنید و با `Copy Server ID` و `Copy Channel ID` مقادیر `DISCORD_GUILD_ID` و `DISCORD_NEWS_CHANNEL_ID` را بگذارید. از `Edit Channel → Integrations → Webhooks` برای همان کانال یک وب‌هوک بسازید و URL آن را در `DISCORD_WEBHOOK_URL` وارد کنید. بات با یک درخواست خواندنی، تطابق شناسهٔ سرور و کانال را پیش از ارسال بررسی می‌کند.

3. کلید `GEMINI_API_KEY` را از پروژهٔ Google AI Studio که در Free Tier است وارد کنید. مدل پیش‌فرض `gemini-3.1-flash-lite` از خروجی ساختاریافته و Free Tier پشتیبانی می‌کند. وضعیت طرح و سهمیه را در حساب میزبان بررسی کنید، `GEMINI_MAX_REQUESTS_PER_DAY` را با بودجهٔ واقعی تنظیم کنید و سپس `GEMINI_FREE_TIER_VERIFIED=true` بگذارید. سقف `0` پردازش مدل را می‌بندد و هر بار تلاش، حتی تلاش مجدد، یک واحد از بودجه کسر می‌کند. از همان پروژهٔ Free Tier برای این Workflow استفاده کنید و صورتحساب را فعال نکنید. [مدل](https://aistudio.google.com/docs/models/gemini-3.1-flash-lite) · [قیمت‌گذاری](https://ai.google.dev/gemini-api/docs/pricing?hl=en) · [محدودیت‌ها](https://ai.google.dev/gemini-api/docs/rate-limits)

4. از ریشهٔ پروژه اجرا کنید. پایگاه داده هنگام ساخت اولیهٔ volume با `storage/001-news.sql` آماده می‌شود. رابط مدیریت فقط روی loopback میزبان در دسترس است. برای میزبان راه‌دور از تونل SSH یا پراکسی HTTPS با احراز هویت استفاده کنید.

   ```powershell
   docker compose --env-file .env -f deployment/docker-compose.yml up -d --build
   ```

5. پیش‌نیازهای بیرونی را با دستورات زیر بررسی کنید. `feeds` همهٔ فیدها را، حتی اگر غیرفعال باشند، آزمایش می‌کند. `model` فقط دسترسی به نام مدل و `generateContent` را بررسی می‌کند. `destination` فقط اطلاعات webhook را می‌خواند. در `config/sources.json` می‌توانید فیدهای قابل دسترس را با توجه به شرایط استفادهٔ هر منبع فعال یا غیرفعال کنید. فهرست به صورت read-only در runner نصب می‌شود و در شروع هر اجرا دوباره خوانده می‌شود.

   ```powershell
   docker compose --env-file .env -f deployment/docker-compose.yml exec runner node /opt/news/scripts/news.js feeds
   docker compose --env-file .env -f deployment/docker-compose.yml exec runner node /opt/news/scripts/news.js model
   docker compose --env-file .env -f deployment/docker-compose.yml exec runner node /opt/news/scripts/news.js destination
   ```

6. به `http://localhost:5678` بروید، حساب مدیریت n8n را راه‌اندازی کنید و فایل `workflows/news-bot.workflow.json` را با `Import from File` وارد کنید. Workflow را در حالت Draft نگه دارید. اجرای دستی `Manual fixture trigger` را بررسی کنید. برای دیدن نتیجهٔ واقعی فید و Gemini، دستور `preview` را اجرا کنید. این دستور به بودجهٔ Gemini حساب می‌شود و به Discord ارسال نمی‌کند.

   ```powershell
   docker compose --env-file .env -f deployment/docker-compose.yml exec runner node /opt/news/scripts/news.js preview
   ```

7. پس از بررسی پیش‌نمایش، برای آزمایش واقعی ارسال با اجازهٔ مالک سرور، فقط در همان `#news` یک پیام آزمایشی از وب‌هوک ارسال کنید. سپس `NEWS_DRY_RUN=false` بگذارید، runner را با فرمان زیر از نو بسازید و Workflow را در n8n با **Publish** فعال کنید. در سه نوبت اول، زمان اجرا، پیام‌ها، شمار خبرها و شناسه‌های تأیید در PostgreSQL را بررسی کنید.

   ```powershell
   docker compose --env-file .env -f deployment/docker-compose.yml up -d --force-recreate runner
   ```

اگر n8n خودمیزبان از قبل دارید، runner جاوااسکریپت را با نسخهٔ همان n8n، تنظیم `deployment/task-runners.json` و ماژول بسته‌بندی‌شده در Dockerfile نصب کنید. روی یک instance اختصاصی یا instance با ویرایشگران مورد اعتماد اجرا کنید. برای Supabase یا PostgreSQL موجود، از اتصال مستقیم یا session pooler، TLS معتبر و حسابی با حداقل دسترسی به schema استفاده کنید. راهنمای [ذخیره‌سازی](storage/data-tables.md) مراحل نصب schema را توضیح می‌دهد. [مستند runner در n8n](https://docs.n8n.io/deploy/host-n8n/configure-n8n/set-up-task-runners.md)

## اجرا با n8n نصب‌شدهٔ ویندوز

اگر دریافت تصویر n8n در Docker متوقف می‌شود، از n8n `2.27.4` نصب‌شده با npm و همان PostgreSQL در Docker استفاده کنید. n8n در پوشهٔ `.n8n-local`، با Runner جدا و روی `http://localhost:5688` اجرا می‌شود. PostgreSQL روی `127.0.0.1:55432` در دسترس Runner است و از volume همان پروژه استفاده می‌کند.

```powershell
docker compose --env-file .env -f deployment/docker-compose.yml -f deployment/docker-compose.windows.yml up -d --wait db
node scripts/windows-runtime.js import
node scripts/windows-runtime.js preview
```

پس از بررسی پیش‌نمایش، برای فعال‌کردن انتشار خودکار `NEWS_DRY_RUN=false` را در `.env` بگذارید و در حالی که نسخهٔ محلی n8n متوقف است، اجرا کنید:

```powershell
node scripts/windows-runtime.js publish
node scripts/windows-runtime.js start
```

`import` و `publish` برای نصب اولیه‌اند. پس از راه‌اندازی مجدد ویندوز، PostgreSQL را بالا بیاورید و `start` را اجرا کنید. تمام تغییرات `.env` در اجرای بعدی `start` بارگیری می‌شوند.

## اجرا روی Vercel

در Vercel، تابع خصوصی `api/news` زمان‌بندی را از `vercel.json` می‌خواند. فیلد ساعت Cron در این فایل فهرستی از ساعت‌های روز است. پلن Hobby پنجرهٔ زمان‌بندی ۱۵ دقیقه‌ای دارد. زمان ثبت‌شدهٔ هر نوبت مبنای کلید اجراست تا تأخیر یا فراخوانی دوباره باعث تکرار ارسال نشود. اتصال مستقیم PostgreSQL را با `DATABASE_URL_UNPOOLED` یا `NEWS_DATABASE_URL` تأمین کنید و جدول‌ها را با `storage/001-news.sql` بسازید. [زمان‌بندی Vercel](https://vercel.com/docs/schedules/limits) · [اتصال مستقیم Neon](https://neon.com/docs/connect/connection-pooling)

اجرای آزمایشی، نتیجهٔ فید و Gemini را در Function Logs ثبت می‌کند. برای انتشار، `NEWS_DRY_RUN=false` را در محیط Production تنظیم کنید و پس از توقف ناشر قبلی و انتقال سوابق، نسخهٔ Production را منتشر کنید. با تغییر تنظیمات Production یک Deploy تازه انجام دهید. لاگ‌های اجرا در بخش **Schedules** و **Logs** پروژهٔ Vercel قابل بررسی‌اند.

## زمان‌بندی و منابع

- برای عوض کردن زمان در n8n، `NEWS_TIMEZONE` و `NEWS_SCHEDULE_TIMES` را در `.env` تنظیم کنید. زمان‌ها را متمایز و صعودی وارد کنید. `node --env-file=.env scripts/build-workflow.js` عبارت‌های Cron و تنظیم داخلی نوبت‌ها را تولید می‌کند. Workflow را در n8n از حالت انتشار خارج کنید، Compose را با تنظیمات جدید بالا بیاورید و نسخهٔ جدید Workflow را وارد و Publish کنید. برای منطقه‌های دارای تغییر ساعت فصلی، ساعتی را انتخاب کنید که در روز تغییر ساعت حذف نمی‌شود. کلید یکتا از تکرار ارسال برای ساعت تکرارشده جلوگیری می‌کند. [زمان‌بندی n8n](https://docs.n8n.io/integrations/builtin/core-nodes/n8n-nodes-base.scheduletrigger/)
- کاتالوگ `config/sources.json` شامل منابع درخواستی است. MIT Technology Review، Ars Technica، The Verge، WIRED، The Information، TLDR AI، OpenAI News و Google DeepMind فعال‌اند.
- در بررسی ۷ دسامبر ۲۰۲۶، فیدهای VentureBeat پاسخ ۴۲۹ دادند و مسیرهای RSS آزموده‌شدهٔ The Batch و Anthropic Research پاسخ ۴۰۴ دادند. انتشار خلاصهٔ فارسی TechCrunch به دلیل محدودیت تغییر محتوای فید در [شرایط استفادهٔ RSS ناشر](https://techcrunch.com/rss-terms-of-use/) غیرفعال است.
- پرامپت و schema در `prompts/` هستند. پس از تغییر آن‌ها runner را با `up -d --build runner` دوباره بسازید. پردازش در یک ماژول جاوااسکریپت از طریق Code node انجام می‌شود. RSS، انتخاب خبری، اعتبارسنجی خروجی و صف ارسال مراحل جداگانهٔ همین ماژول‌اند.

## عیب‌یابی و نگهداری

| وضعیت | اقدام |
| --- | --- |
| `GEMINI_FREE_TIER_NOT_CONFIGURED` یا `GEMINI_DAILY_BUDGET` | وضعیت پروژه و سقف درخواست را در AI Studio و `.env` بررسی کنید. نتیجهٔ خطا در `news_runs` ثبت می‌شود. |
| `FEED_INVALID_XML` یا `PUBLIC_HTTP_*` | `feeds` را روی میزبان اجرا کنید. URL، دامنهٔ تغییر مسیر و دسترسی آن منبع را بررسی کنید. مشکل یک منبع، خبر منابع سالم را متوقف نمی‌کند. |
| `NEWS_DATABASE_ERROR` | تنظیم URL، TLS، اجرای مهاجرت SQL و دسترسی کاربر به `rond_news` را بررسی کنید. |
| `DISCORD_DESTINATION_MISMATCH` | شناسهٔ سرور و کانال و وابستگی وب‌هوک به `#news` را با `destination` بررسی کنید. |
| `NEWS_RUN_BUSY` | اجرای جاری قفل پایگاه داده را در اختیار دارد. اجرای قبلی را در n8n بررسی کنید. |
| `RUN_UNCERTAIN` | بخش مشکوک در `deliveries` نگه داشته می‌شود. کانال را بررسی و طبق [راهنمای بازیابی](storage/data-tables.md) همان بخش را تعیین تکلیف کنید. |

سوابق را در `n8n → Executions` و جدول‌های `rond_news` بررسی کنید. اگر میزبان هنگام نوبت خاموش باشد، اولین اجرای بعدی نوبت‌های ازدست‌رفتهٔ بعد از اولین اجرای ثبت‌شده را با `SLOT_MISSED` ثبت می‌کند. بازیابی خودکار ارسال‌های قدیمی انجام نمی‌شود. از volumeهای `news_db` و `n8n_data` و کلید رمزنگاری n8n نسخهٔ پشتیبان امن بگیرید. Docker Compose را با همان نام پروژه و volumeهای پایدار بالا بیاورید.

برای اجرای تست‌های محلی `npm ci` و سپس `npm test` را اجرا کنید. نتیجهٔ تست‌های سناریویی و بررسی‌های زنده در [گزارش پذیرش](tests/acceptance-tests.md) آمده است.
