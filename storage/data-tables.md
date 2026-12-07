# ذخیره‌سازی و بازیابی

مهاجرت `001-news.sql` روی PostgreSQL و Supabase قابل اجرا است. قفل advisory در یک اتصال اختصاصی، اجرای هم‌زمان ارسال را متوقف می‌کند. وجود کلید یکتا به‌همراه تراکنش، ثبت payload و خبرهای آن را قبل از فراخوانی Discord تضمین می‌کند. در Supabase از اتصال مستقیم یا session pooler استفاده کنید تا قفل تا پایان session حفظ شود. رمز و URL اتصال را در secret store میزبان قرار دهید. روی شبکهٔ عمومی TLS و تأیید گواهی را فعال نگه دارید.

## نصب روی پایگاه موجود

با اتصال مدیریتی از `psql` یا ویرایشگر SQL میزبان استفاده کنید و `001-news.sql` را اجرا کنید. در صورت اجرای مهاجرت با کاربر مدیریتی، برای حساب جداگانهٔ برنامه (در مثال `rond_news_app`) این مجوزها را در همان پایگاه بدهید.

```sql
GRANT USAGE ON SCHEMA rond_news TO rond_news_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA rond_news TO rond_news_app;
```

اجرای مجدد مهاجرت اولیه مجاز است. در Docker، فایل init فقط هنگام ایجاد volume اجرا می‌شود. برای اعمال آن روی volume قبلی از این فرمان استفاده کنید.

```powershell
Get-Content -Raw storage/001-news.sql | docker compose --env-file .env -f deployment/docker-compose.yml exec -T db psql -v ON_ERROR_STOP=1 -U rond_news -d rond_news
```

| جدول | محتوا |
| --- | --- |
| `news_runs` | ساعت برنامه‌ریزی UTC، کلید نوبت محلی، شمار منابع و خبرها، نتیجه و شناسهٔ پیام‌های تأییدشده |
| `sources` | آخرین بررسی، آخرین دریافت موفق و کد خطا برای هر منبع |
| `articles` | خبرهای انتخاب‌شده و متن فارسی، با وضعیت و شناسهٔ پیام پس از ارسال |
| `deliveries` | هر بخش digest، شناسهٔ خبرها، fingerprints، payload، مقصد، وضعیت، زمان مجاز retry و شناسهٔ Discord |
| `gemini_budget` | تعداد درخواست‌های شروع‌شده در هر روز بر اساس ساعت اقیانوس آرام |

متن خام صفحات در بانک نگهداری نمی‌شود. retention پیش‌فرض ۳۰ روز است. وضعیت‌های نامطمئن تا تعیین تکلیف حفظ می‌شوند. تشخیص رویداد مشترک از URL، GUID، fingerprint، تیتر و تاریخ استفاده می‌کند و ممکن است تیترهای کاملاً متفاوت را یکی تشخیص ندهد. مدل خبرهای تکراری را در همان دستهٔ ورودی هم بررسی می‌کند.

## بررسی وضعیت

```sql
SELECT run_key, scheduled_at, status, stats, error_summary, discord_message_ids
FROM rond_news.news_runs ORDER BY scheduled_at DESC LIMIT 15;

SELECT delivery_key, status, attempts, last_error, retry_after, discord_message_id
FROM rond_news.deliveries WHERE run_key = '2026-12-03-morning' ORDER BY part;
```

## بازیابی همان نوبت

اگر پاسخ Discord مبهم باشد، ارسال متوقف می‌شود و وضعیت `uncertain` ثبت می‌شود. در صورت توقف فرایند بعد از آغاز ارسال، اجرای بعدی همان وضعیت را از `sending` بازیابی می‌کند. از تاریخ، نوبت و شمارهٔ بخش در payload ذخیره‌شده برای تطبیق با پیام `#news` استفاده کنید. گزینهٔ «Copy Message ID» در Discord را بردارید و اجرا کنید. فرمان زیر با درخواست خواندنی، تطابق پیام و payload را پیش از ثبت تأیید بررسی می‌کند.

```powershell
docker compose --env-file .env -f deployment/docker-compose.yml exec runner node /opt/news/scripts/news.js reconcile 2026-12-03-morning-1 MESSAGE_ID
```

فقط اگر وضعیت کانال را بررسی کردید و با اطمینان بخش ارسال نشده، از `--confirmed-absent` به‌جای `MESSAGE_ID` استفاده کنید. این عملیات بخش را دوباره واجد شرایط بازیابی می‌کند. در همان نوبت، بعد از رفع اختلال، اجرای ناموفق را در n8n دوباره اجرا کنید یا `resume` را با مقدار UTC ستون `scheduled_at` فراخوانی کنید. تاریخ و زمان زیر نمونه است. بخش‌های تأییدشده دوباره ارسال نمی‌شوند. اگر نوبت گذشته باشد، فرمان `SLOT_EXPIRED` برمی‌گرداند.

```powershell
docker compose --env-file .env -f deployment/docker-compose.yml exec runner node /opt/news/scripts/news.js resume 2026-12-03T04:30:00Z
```
