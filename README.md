# Analytics

Plausible jaisa chhota, privacy-friendly web analytics. Isme koi cookie nahi lagti, IP save nahi hota, aur koi npm dependency nahi hai.

## Chalana

Node.js 22.5 ya usse naya version chahiye.

```bash
npm start
```

`http://localhost:8000/` par logged-out visitors ko landing page (features, screenshots, FAQ) dikhta hai, aur login ke baad wahi address dashboard kholta hai. Landing page login ke baad bhi `/home` par dekh sakte hain. Screenshots `public/img/` me hain.

Phir browser mein `http://localhost:8000/signup` kholiye, account banaiye aur **+ Add site** se apni website jodiye. Har user ko sirf apni sites dikhti hain.

Upar right corner me trial pill ("30 trial days left") aur account menu hai. **Account settings** (`/settings`) me naam badalna, password badalna, theme (Auto / Light / Dark) chunna, plan/trial dekhna aur account delete karna hota hai. Theme account menu se bhi badal sakte hain, aur ye account me save hoti hai. `ADMIN_EMAIL` wale owner account par trial pill nahi dikhta.

Password bhool gaye to login page par **Forgot password?** se email par reset link aata hai. Link 1 ghante chalta hai aur ek hi baar kaam karta hai. Password badalte hi baaki saare devices logout ho jaate hain.

### Email setup (password reset ke liye)

DigitalOcean jaise hosts naye server par SMTP band rakhte hain, isliye email HTTP API se jaata hai:

- **Brevo** (300 email/din free): brevo.com par account banaiye, *Senders* me apna email verify kijiye, *SMTP & API → API keys* se key banaiye. `.env` me `MAIL_FROM` (verify kiya hua email) aur `BREVO_API_KEY` daaliye.
- **Resend** (3000 email/mahina free): resend.com par apna domain verify kijiye (DNS records), API key banaiye. `.env` me `MAIL_FROM=no-reply@aapkidomain.com` aur `RESEND_API_KEY` daaliye.

Key na ho to reset link server log me print hota hai: `docker compose logs analytics | grep reset`

### Telegram alerts setup (optional)

1. Telegram me **@BotFather** kholiye, `/newbot` bhejiye, naam aur username (jaise `VaseraAlertsBot`) dijiye.
2. Jo token mile use `.env` me `TELEGRAM_BOT_TOKEN` me daaliye, aur `TELEGRAM_BOT_USERNAME` me bot ka username.
3. Restart. Ab dashboard ke "Traffic alerts" card me "Connect Telegram" button dikhega. Customer us par click karke bot me Start dabata hai, bas.

Server bot ke messages khud padhta hai (long polling), isliye koi webhook ya extra setup nahi chahiye.

Tests: `npm test`

## Website par lagana

Har site ki apni script file hoti hai. Code dashboard ke **Tracking code** card se copy kariye:

```html
<script defer src="https://analytics.aapki-site.com/js/<site-id>.js"></script>
```

Is file me site ka naam aur uski settings pehle se hoti hain (outbound links/downloads, rage/dead clicks, speed: har ek ka on/off dashboard me). Setting badalne par site ka code nahi badalna padta; file 10 minute ke cache ke baad nayi settings le leti hai. Purana shared code (`data-domain` ke saath `/js/s.js`) bhi chalta rehta hai.

Custom event (goal) bhejne ke liye: `analytics('Signup')`

Goal ke saath extra jaankari (properties) bhejne ke liye:

```js
analytics('Signup', { plan: 'Pro', billing: 'yearly' })
```

Ek event par zyada se zyada 30 properties. Naam mein letters, numbers aur `_ . : -` chal sakte hain, value text ya number ho sakti hai (200 characters tak).

## Settings (environment variables)

| Variable | Kaam |
|---|---|
| `PORT` | Server ka port (default 8000) |
| `DB_PATH` | SQLite file ka path (default `./analytics.db`) |
| `APP_NAME` | Product ka naam jo dashboard aur login page par dikhta hai (default: Analytics) |
| `ADMIN_EMAIL` | Is email wale account ko purani (bina owner wali) sites aur unka data mil jata hai |
| `SIGNUPS` | `closed` karne par naye account nahi bante (default: open) |
| `PWA` | `off` karne par install wala app band ho jaata hai aur pehle se installed browsers se service worker hat jaata hai (default: on) |
| `TRIAL_DAYS` | Naye account ka free trial kitne din ka ho (default: 30). Header me "N trial days left" pill dikhta hai |
| `HELP_URL` | Account menu me "Help center" link (sirf https) |
| `FEEDBACK_URL` | Account menu me "Feature requests" link (sirf https) |
| `SUPPORT_EMAIL` | Account menu me "Contact support" (mailto) |
| `MAIL_FROM` | Password reset email kis address se jaaye, jaise `no-reply@aapkidomain.com` |
| `RESEND_API_KEY` / `BREVO_API_KEY` | Email bhejne wali service ki API key (dono me se ek) |
| `PAID_PLANS` | Khaali = paid plans "Coming soon" (trial chalta hai, koi plan chun nahi sakta; admin portal se aap plan de sakte hain). `open` = plans khul jaate hain. |
| `TELEGRAM_BOT_TOKEN` / `TELEGRAM_BOT_USERNAME` | Traffic alerts Telegram par bhejne ke liye (optional, upar dekhiye) |
| `HEALTH_CHECKS=0` | Site health checks band (har 5 minute wale) |
| `BASE_URL` | Email ke links me lagne wala address. Khali ho to `https://DOMAIN` use hota hai |
| `SITES` | Purane single-user version ke liye. Ye domains bina owner ke register ho jaate hain aur `ADMIN_EMAIL` ko mil jaate hain |
| `TRUST_PROXY=1` | Server nginx ya Cloudflare ke peeche chal raha ho to ise set kijiye, taaki asli IP mile |

## Dashboard

- 6 metrics: unique visitors, total visits, pageviews, views per visit, bounce rate, visit duration. Har metric ke neeche pichle period se % badlav. Metric par click karo to chart wahi dikhata hai, saath mein pichle period ki dashed line.
- Date range: Today, Yesterday, 7/30 din, This month, Last month, 12 mahine, ya custom dates. ‹ › se aage-peeche.
- Filters: kisi bhi list ki row par click karo (page, source, country…), poora dashboard usi hisaab se badal jaata hai. Filter poori visit par lagta hai.
- Channels (Organic Search, Social, Email, AI Assistants…), sources, UTM campaigns, top/entry/exit pages, world map, countries, regions, cities, devices, browsers, OS, goals (conversion rate ke saath).
- Visit ka source uske pehle page se tay hota hai.
- **Properties:** Goals panel ke Properties tab mein har property ki values aur unke visitors. Value par click karke filter.
- **Funnels:** Goals panel ke Funnels tab se 2–8 steps ka funnel banao (page visit ya goal; `/blog/*` poore section se match karta hai). Ek hi visit mein steps sahi order mein hone chahiye. Har step par kitne visitors pahunche aur kitne chhod gaye, ye dikhta hai.
- URL mein site, dates aur filters rehte hain, to link share karke wahi view khulta hai (login zaroori hai).

## Accounts

- Har customer `/signup` par apna account banata hai (email + password) aur dashboard se apni sites jodta/hatata hai.
- Event sirf unhi domains ke liye jaate hain jo kisi account mein add hain. Baaki domains ko `403` milta hai.
- Password scrypt se hash hote hain. Login cookie `HttpOnly` + `SameSite=Lax` hai aur 30 din chalti hai.
- Login/signup par ek IP se 15 minute mein 20 se zyada koshish block ho jaati hai.

## Kaise kaam karta hai

- `visitor_id = sha256(daily_salt + domain + IP + UserAgent)`. Salt har din badalta hai aur purana salt delete ho jata hai.
- 30 minute tak koi activity na ho to session khatam maana jata hai. Isi se bounce rate aur visit duration nikalte hain.
- Country, region aur city: free **DB-IP City Lite** database se ([CC BY 4.0](https://db-ip.com)). Server ise apne aap download karta hai (~60 MB download, disk par ~125 MB, RAM ~200 MB) aur har mahine update karta hai. Kam RAM wale server par `GEOIP_EDITION=country` se sirf country wala chhota database use hota hai. Band karne ke liye `GEOIP=0`.
- World map: [Natural Earth](https://www.naturalearthdata.com) (public domain) ke 1:110m countries, Equal Earth projection mein. Dobara banane ke liye `tools/build-world.js` dekhiye.
- Script `/js/<site-id>.js` (ya shared `/js/s.js`) par aur events `/e` par jaate hain. Ye naam ad blockers ki lists mein nahi hote. Purane `/script.js` aur `/api/event` bhi chalte rehte hain.
- Script apne aap **outbound link clicks** (`Outbound Link: Click`) aur **file downloads** (`File Download`, jaise PDF, ZIP) goals me bhejta hai, link ke saath. Band karna ho to script tag me `data-auto="off"`. **404 pages** ke liye "page not found" page par wahi script tag `data-404` ke saath lagaiye.
- **TV mode**: LIVE card par button, ya URL me `?tv=1`. Full screen live view, office TV ke liye.
- **Google Analytics import**: dashboard ka "Bring your Google Analytics history" card. Customer Google se login karta hai (sirf read-only), GA4 property chunta hai, aur roz ke totals (visitors, pageviews, visits, bounce, time, pages, entry pages, sources, channels, country, device, browser, OS) `imported` table me aa jaate hain. Site ke pehle recorded visit se ek din pehle tak hi import hota hai, taaki koi din do baar na gina jaaye. Filter lagne par imported din nahi gine jaate. Token sirf memory me rehta hai aur import ke baad Google ko wapas (revoke) kar diya jaata hai. Chalane ke liye `.env` me `GOOGLE_CLIENT_ID` aur `GOOGLE_CLIENT_SECRET` chahiye (`.env.example` dekhiye); inke bina card chhupa rehta hai.
- **Contact form** (`/contact`): bug report, suggestion, question ya billing. Message `messages` table me save hota hai (IP nahi), owner (`ADMIN_EMAIL`) ko e-mail jaata hai (Reply karo to seedha bhejne wale ko jaata hai) aur Telegram linked ho to Telegram par bhi. Admin portal ke "Messages" section me sab dikhte hain. Ek connection se ghante me 5 message tak.
- **Apni site par apna tracking**: owner dashboard me `BASE_URL` wala domain (jaise `vasera.app`) site ki tarah add kare, to landing, features, pricing, docs aur policy pages par uska tracking code apne aap lag jaata hai. Dashboard, settings aur admin pages par nahi.
- **App (install kar sakte hain)**: vasera.app ek PWA hai. Chrome/Edge (Android, Windows, Mac) me install ka option aata hai, aur dashboard par ek "Your stats, one tap away" card aur account menu me "Install app" dikhta hai (Not now dabao to 30 din tak card nahi aata). iPhone/iPad Safari par card "Share → Add to Home Screen" batata hai. App `/login` se khulti hai, yaani logged in ho to seedha dashboard. Manifest `/manifest.webmanifest` (`server.js` me `manifestJson`), icons aur screenshots `public/img/` me (`icon-*`, `shortcut-*`, `app-wide.webp`). Service worker (`public/sw.js`) kuch cache nahi karta: pages, API aur data hamesha server se aate hain. Wo sirf internet na hone par `/offline` page dikhata hai, jo connection wapas aate hi khud reload ho jaata hai. Dashboard khula ho aur net chala jaaye to upar ek chhoti patti dikhti hai. Customers ki sites aur unki tracking script par iska koi asar nahi. **Band karna ho** to `.env` me `PWA=off` daal kar deploy karo: manifest hat jaata hai aur `/sw.js` khud ko har browser se hata deta hai.
- **Share link**: `/share/<secret>` par bina login read-only dashboard. "New link" purana link band kar deta hai, "Turn off" sab band.
- **Traffic alerts**: X ya zyada log ek saath online hon to email aur/ya Telegram. Har site ke liye ek ghante me zyada se zyada ek alert.
- **AI visibility**:
  - **AI Orbit**: beech me aapki site, aur har AI crawler ek grah ki tarah ghoomta hai. Andar wala ring "Live answers" hai (kisi ke sawal ka jawab dene ke liye AI ne page abhi khola: ChatGPT-User, Claude-User, Perplexity-User). Beech wala "AI search" hai, aur bahar wala "Training". Grah jitna bada, utni zyada reads.
  - **AI Journey**: AI ne padha → jawab ke liye page khola → log aaye → goal pura kiya.
  - **Can AI read your site?**: robots.txt padh kar batata hai ki kaun sa AI crawler allowed hai aur kaun blocked, aur llms.txt hai ya nahi. Ye har 6 ghante me check hota hai, ya "Check again" dabane par.
  - Har crawler kab aakhri baar aaya, ye dikhta hai. Jo crawler pehle 5+ baar aaya ho aur 14 din se na aaye, uski khabar owner ko email/Telegram par jaati hai (zyadatar robots.txt ya firewall badalne ki wajah se hota hai).
  - Kaun se AI assistant visitors bhejte hain, aur kaun se page AI padhta hai par wahan se koi nahi aata, ye bhi dikhta hai.
- **Server snippet (AI crawlers ke liye)**: ChatGPT, Claude jaise crawlers JavaScript nahi chalate, isliye script unhe nahi dekh pata. Setup card me WordPress, Cloudflare Worker aur Node.js ke liye chhota snippet hai. Ye sirf bots ki request `/e` par bhejta hai (`s: 1` aur crawler ka `ua`). Insaan ignore hote hain, aur CSS/JS/image files nahi gini jaatin. Script aur snippet dono ne ek hi hit bheja to wo ek hi baar gina jaata hai.
- **Plan**: sirf ek plan, **Pro**, jisme saare features aur unlimited websites hain. Daam pageviews ke hisaab se slider par: 10k ₹499 / $9, 25k ₹799 / $14, 50k ₹1,099 / $19, 100k ₹1,499 / $25, 250k ₹1,999 / $34, 500k ₹2,999 / $49, 1M ₹4,199 / $69, 2M ₹5,999 / $99; 2M se upar "Contact us". Yearly = 10 mahine ka daam. Purane Starter/Growth/Business customers server start hote hi Pro 10k / Pro 100k / Pro 1M par aa jaate hain (wahi tareekhen). Trial me 1 website (`TRIAL_SITES`). Pageviews account ki saari sites me milakar, plan shuru hone ki tareekh se har mahine gine jaate hain. Daam `server.js` me `PRO_STEPS` me hain.
  - Trial: 14 din, 1 website, poore trial me 10,000 pageviews (`TRIAL_DAYS`, `TRIAL_PAGEVIEWS`, `TRIAL_SITES` se badal sakte hain).
  - Paid plan ki pageview ginti plan shuru hone ki tareekh se har mahine 0 hoti hai (10 ko liya to har 10 ko), calendar mahine se nahi.
  - Admin portal `/admin` (sirf `ADMIN_EMAIL` wala account, menu me "Customers (admin)"): totals (customers, paying, trial, 7 din me khatam, limit ke paas, is mahine ki collection), 30 din ke signups, filter + search + sort wali customer list, aur har customer ka panel: websites aur last visit, plan dena/badhana saath me payment (₹/$, note) record karna, apne notes, plan aur payment history. "Export CSV" se poori list Excel/Sheets me.
  - Limit puri hote hi naye visits save nahi hote (script ko phir bhi 202 milta hai, site par koi error nahi) jab tak agla mahina shuru na ho ya bada plan na mile. 80% aur 100% par owner ko email/Telegram.
  - Trial khatam ya plan expire: dashboard lock ("Choose a plan" screen), share links bhi band, aur tracking band. Purana data rehta hai. Trial khatam hone se 3 din pehle, khatam hone par, aur paid plan khatam hone se 3 din pehle/khatam hone par ek-ek email.
  - Abhi online payment nahi hai: customer Settings → Plan me plan chunta hai to `SUPPORT_EMAIL` par request email banta hai. Paise milne par **Settings → Customers** (sirf `ADMIN_EMAIL` wale account ko dikhta hai) me plan aur +1 month / +1 year chun kar Apply. Wahi plan dobara dene par end date aage badhti hai.
- **Policy pages**: `/privacy`, `/terms`, `/refund`, `/delivery`, `/contact` (footer me links). Naam, pata, phone, email aur shahar `.env` se aate hain (`LEGAL_NAME`, `LEGAL_ADDRESS`, `SUPPORT_PHONE`, `SUPPORT_EMAIL`, `LEGAL_CITY`); khali hon to server start par warning deta hai. Text `legal.js` me hai. Ye ek achha shuruaati draft hai, legal advice nahi: launch se pehle kisi CA/lawyer se ek baar padhwa lijiye.
- **Website (public pages)**: `/home` (landing), `/features`, `/ai-visibility`, `/pricing`, `/docs` (setup guides), `/why-switch` (10 reasons, "6 tools in 1"), `/changelog` ("What's new"), plus `/sitemap.xml` aur `/robots.txt` (Google ke liye).
  - Saare pages ek hi nav (`public/nav.html`) aur footer (`public/footer.html`) use karte hain. Naye pages ka content `public/pages/*.html` me hai, frame `public/site.html` me, aur list `server.js` ke `SITE_PAGES` me. Pricing ka hissa `public/pricing-block.html` me hai (home aur `/pricing` dono par).
  - Effects `public/fx.js` me hain (koi library nahi): hero me chalta-phirta demo dashboard (sample data, "Live demo" likha), example activity ki patti, scroll par aate sections, cards par tilt/glow, "Beyond the numbers" ki sticky scroll story, privacy ka before/after slider, aur pricing me "kaun sa plan fits" slider. Phone me "reduce motion" on ho to kuch nahi hilta, sab content waise hi dikhta hai.
  - Hero ka dots wala world map `public/img/world-dots.svg` hai, jo `node tools/build-dots.js` se `world.json` se banta hai.
  - `/changelog` haath se update hota hai: naya feature aaye to `public/pages/changelog.html` me upar ek entry jod dein.
- **Tracking script ka size**: server `public/script.js` ke comment wali lines aur indentation hata kar bhejta hai: gzip ke baad ~2.5 KB (isliye website par "under 3 KB" likha hai).
- **Setup wizard**: signup ke baad (aur "+ Add site" par) popup khulta hai: 1) website (`https://www.` jaisa kuch bhi chalega, site khulti hai ya nahi aur kis platform par bani hai, ye bhi check hota hai), 2) code, WordPress / Shopify / Wix / Webflow / Blogger / Squarespace / Custom HTML ke steps ke saath, aur "Send to developer" (WhatsApp/email), 3) **Test installation**: home page me code dhoondta hai aur batata hai kya galat hai (code nahi mila, kisi aur domain ka code, code text ban kar dikh raha, cache, Google Tag Manager, site nahi khul rahi), phir pehli visit ka live intezaar karta hai aur aate hi ✅. "Baad me" chunne par dashboard par patti dikhti rahegi jab tak pehli visit na aaye. Site add hone ke 24 ghante baad bhi koi visit nahi aayi to owner ko ek baar "One step left" email/Telegram jaata hai (7 din se purani sites ko nahi).
- **Speed for real visitors (Core Web Vitals)**: script asli visitors ke browser me Loading (LCP), Responsiveness (INP), Visual stability (CLS), First paint (FCP) aur Server response (TTFB) naapta hai aur page chhodte waqt ek baar bhejta hai. Dashboard 75th percentile dikhata hai (Google bhi yahi use karta hai), Google ki limits ke hisaab se Good / Needs work / Poor, mobile vs desktop, aur sabse slow pages. Bots naape nahi jaate. Band karna ho to script tag me `data-speed="off"`.
- **Where people get stuck (rage aur dead clicks)**: 1 second me ek hi jagah 3+ clicks = rage click. Button jaisa dikhne wala element click hua aur 1 second me kuch nahi hua (page, URL ya scroll nahi badla) = dead click. Dashboard me kaun sa button, kis page par, kitne logon ne. Button ka text hi save hota hai; email `[email]` aur 4+ digits `####` ban jaate hain, input/`data-private` ke andar ka text kabhi nahi. `data-auto="off"` isse bhi band karta hai.
- **QR codes & short links**: owner ek naam aur apni site ka URL deta hai, aur `/go/<code>` short link + QR code (PNG/SVG download) banta hai. Link UTM tags ke saath redirect karta hai (QR → `utm_source=qr&utm_medium=print`, WhatsApp/Instagram/Facebook/YouTube → `social`, SMS, Email → `newsletter`), `utm_campaign` = naam. Har scan/click, us hafte ke clicks, aaye visitors aur goals dikhte hain. Destination sirf usi site ka domain ya subdomain ho sakta hai, aur bots ke scans nahi gine jaate.
- **Site health**: har 5 minute har site khol kar dekhta hai. Down hone par wajah bhi batata hai: domain/DNS nahi mila, server band (refused/timeout), SSL expire ya galat (browser ki "not private" laal screen), 5xx/404, Cloudflare 52x, redirect loop. Warnings: SSL 14 din me expire, site slow (>5 s), tracking code gayab. Do baar lagatar fail hone par down maana jata hai (SSL error turant). Owner ko email aur Telegram par down, wapas up, aur SSL expire hone wala hai, sab ki khabar jaati hai. Private/local IPs check nahi kiye jaate.
- Bots visitors me nahi gine jaate. Unhe alag table me rakha jata hai aur dashboard par "bots" pill aur Bots panel me naam aur type (Search, AI, Social, SEO, Monitoring, Automation) ke saath dikhaya jata hai. Sirf wahi bots dikhte hain jo page ka JavaScript chalate hain. IP ya visitor ID save nahi hoti.

## DigitalOcean par deploy karna

**1. Droplet banaiye:** Ubuntu 24.04, Basic plan ($6/mahina kaafi hai). Marketplace se "Docker" image chunenge to Docker pehle se install milega.

**2. DNS set kijiye:** apne domain mein ek `A` record banaiye, jaise `analytics.yourdomain.com`, jo droplet ke IP par point kare.

**3. Droplet par (SSH karke):**

```bash
git clone https://github.com/peteradss129-star/myanalytics
cd myanalytics
cp .env.example .env
nano .env          # DOMAIN aur ADMIN_EMAIL bhariye
docker compose up -d --build
```

Caddy apne aap HTTPS certificate le leta hai. Ab `https://analytics.yourdomain.com/signup` kholiye aur `ADMIN_EMAIL` wale email se account banaiye.

**4. Website par script lagaiye:**

Dashboard me site add kariye aur **Tracking code** card wala code copy kariye. Wo is tarah ka hota hai:

```html
<script defer src="https://analytics.yourdomain.com/js/<site-id>.js"></script>
```

**Update karna:** `git pull && docker compose up -d --build`

**Backup:** saara data `analytics-data` naam ke Docker volume mein rehta hai. Sabse aasaan tareeka hai DigitalOcean mein droplet ke **Backups** on kar dena. Haath se copy lene ke liye:

```bash
docker compose stop analytics
docker run --rm -v myanalytics_analytics-data:/data -v "$PWD":/backup alpine cp /data/analytics.db /backup/
docker compose start analytics
```
