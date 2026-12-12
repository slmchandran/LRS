# Farm App (template)

A mobile-first poultry-farm app: daily work, egg dispatch/sales, feed, mortality, batches, vaccines, egg bills and earnings. Static web page (`public/index.html`) + one Netlify function (`netlify/functions/farm.js`). Data lives as JSON in a **private** GitHub repo.

## Deploy
1. Create a **private** GitHub repo for the data, and a fine-grained token with *Contents: read/write* on it.
2. Put this folder in its own GitHub repo and connect it to Netlify (publish dir `public`, functions `netlify/functions` – already in `netlify.toml`).
3. In Netlify → Environment variables add `GITHUB_TOKEN` and `GITHUB_REPO` (`owner/data-repo`) Optional: `APP_PIN` (a setup code that must be typed when creating the admin) and `GITHUB_BRANCH` (default `main`).
4. Open the site. The first person to log in creates the **admin** PIN.

## First-run setup (admin)
The app opens **Farm Setup** automatically:
- **Farm details** – name, suffix (e.g. "Poultry Farm"), blessing line, phones, address.
- **Logo** – upload; used on login, header, bill and the auto-generated stamp.
- **Sheds** – number of layer sheds (1–12). Grower and Chick are always present; placing a batch starts everything.
- **Locations / billing names** – used in Billing Address and WhatsApp.
- **Egg bill template** – either the standard bill (English/Tamil labels, editable) or **your own bill image** as background with tap-to-place fields. Check the sample preview and press **Looks right**; printing/copying bills stays locked until you confirm.

## Roles
- **Admin** – everything.
- **User** – daily entry.
- **Supervisor** (optional tick in Users) – may keep the supervisor's account on Egg Sales and edit merchants.

## Notes
- **Vaccine schedule** – each farm uploads its own (Excel .xlsx or CSV: Day, Vaccine / Medicine, Product / Brand, Qty, Notes) in the Vaccine Schedule page; a sample file can be downloaded there. Dates follow the chick placement date.
- **Feed Formula & Cost** – starts empty. The admin adds the farm's own grains, proteins and medicines (with prices) in the Prices tab, then fills each formula (Chick, Developer, Phase 1–3; the week ranges are editable) and attaches sheds to formulas.
- **Merchants** – the list starts empty; add your own merchants (and fixed vehicles) in Tools → Merchants.
- Egg Rates (NEPA / NECC) is always on.
- Feed formulas, ingredient prices and recipes are **sample defaults** – edit them to your farm.
- Internal browser-storage keys start with `svic…`; they are invisible to users and harmless.


## Egg rates (NEPA and NECC) are saved every day

The server reads both rate sites at 4:00 pm and 6:00 pm India time (a Netlify scheduled function, `rates-cron`, set in `netlify.toml`) and saves each day's rate in your data repo, so no day is lost even if nobody opens the app. NEPA shows only today's rate, so the history builds up from the day this is deployed. Rates you type by hand are never overwritten. Check it in Netlify: Functions, then `rates-cron`, then its logs. Open Egg Rates in the app to review the history by week, month, quarter or year.
