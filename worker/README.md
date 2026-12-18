# Novastar Quote Form → ISC Quote API

End-to-end setup for sending Free Quote form submissions from
[novastaria.com](https://novastaria.com) into ISC Online MGA as leads.

## How it works

```
Browser (index.html Free Quote form)
  │  POST JSON: name, email, phone, zip, company_name, gross_receipts, …
  ▼
Cloudflare Worker  (this directory — holds the ISC API key as a secret)
  │  validates, signs (MD5), POST /amp/api/createApp
  ▼
ISC Online MGA  →  Live Leads (phone + email + gross_receipts + zip present)
```

- The site is a **public** static repo, so the ISC API key must never be in
  the HTML/JS. It lives only as a Worker secret.
- The browser only ever sees a confirmation message — no pricing is returned.
- ISC lead source already created (Dec 17, 2026): **"Novastar website"**,
  lead campaign **`website`**, key_id **`agency_website`**. The generated API
  key is visible in ISC Online MGA → agency (people icon) → Lead Sources.
- Formspree decision: the form's primary path is the Worker. If the Worker
  request fails (network error / 5xx), the page falls back to submitting the
  original Formspree form so the lead isn't lost. Trade-off: a rare duplicate
  is possible if ISC accepted the lead but the response was lost. Validation
  errors (422) do **not** fall back — the user is asked to fix the fields.

## Checklist for Kien

### 1. Cloudflare account + domain

- [ ] Log in / create a Cloudflare account.
- [ ] Make sure `novastaria.com` is a zone on that account (needed for the
      `quote.novastaria.com` custom domain). If DNS stays elsewhere, you can
      use the `*.workers.dev` URL instead — just update `WORKER_URL` in
      `index.html` to match.

### 2. Deploy the Worker (staging first)

From this `worker/` directory:

```sh
npx wrangler login
npx wrangler deploy
```

`wrangler.toml` ships with `ISC_ENV = "staging"`, so test leads go to
`dev.isceng.net`, not production.

### 3. Set the API key secret

Copy the API key from ISC Online MGA → Lead Sources (row "Novastar website"),
then:

```sh
npx wrangler secret put ISC_API_KEY
# paste the key when prompted — it is stored encrypted, never in git
```

Also save the key in 1Password. Never commit it, email it, or paste it in chat.

### 4. Attach the custom domain

Either uncomment the `[[routes]]` block in `wrangler.toml` and redeploy, or in
the Cloudflare dashboard: Workers & Pages → `novastar-isc-quote` → Settings →
Domains & Routes → add `quote.novastaria.com`.

Confirm `WORKER_URL` in `index.html` matches the deployed URL
(default placeholder: `https://quote.novastaria.com/`).

### 5. Test on staging

- [ ] Submit the Free Quote form on the live site (or a local copy pointed at
      the Worker) with test data — include company name and gross receipts.
- [ ] Expect: "Thank you. Your quote request has been received…"
- [ ] Check ISC staging (`dev.isceng.net`) → Live Leads for the test lead.
      If it lands in Incomplete Leads, one of phone/email/gross_receipts/zip
      was missing.
- [ ] Worker logs if anything fails: `npx wrangler tail`

### 6. Go live

- [ ] Edit `wrangler.toml`: `ISC_ENV = "production"`, then `npx wrangler deploy`.
- [ ] Submit one real test lead and verify it in ISC Online MGA
      (`isc.onlinemga.com`) → **Live Leads**; work it with **Take & Rate**,
      then delete/ignore the test.
- [ ] Check **Incomplete Leads** regularly — those get no notification.

## Notes / decisions

- **Required fields** (form + Worker): name, email, phone, ZIP, company name,
  gross receipts. Company/gross receipts are required so leads land in Live
  Leads; if that hurts Auto/Home/Health conversions, we can make them
  required only for Business / Workers Comp requests later.
- **CORS** is restricted to `https://novastaria.com` and
  `https://www.novastaria.com`. Local testing from `file://` or another origin
  will be rejected by design — test via the live site or temporarily add your
  test origin in `index.js`.
- **Spam sanity**: honeypot field (`_gotcha`), 16 KB body cap, best-effort
  5 submissions/minute/IP in the Worker. Add Cloudflare Turnstile + a WAF
  rate-limit rule if spam shows up.
- **Signature**: `md5("/amp/api/createApp/?key_id=…&timestamp=…|BODY|API_KEY")`,
  computed with a small pure-JS MD5 in `index.js` (WebCrypto doesn't guarantee
  MD5). Verified against standard MD5 test vectors.
- Request types / note from the form are validated and accepted by the Worker
  but not forwarded to ISC yet (no confirmed field name in the API docs we
  read). They still reach Ngoc via the Formspree fallback path only when the
  Worker fails — if we want them on every lead, confirm the ISC field name
  with api-support@iscmga.com or add an email notification step in the Worker.
