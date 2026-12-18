// Novastar Insurance Agency — ISC Quote API proxy (Cloudflare Worker)
//
// The static site (novastaria.com, public GitHub repo) must never contain the
// ISC API key. This Worker holds it as a secret (ISC_API_KEY), signs requests
// to the ISC Lead API, and returns a confirmation-only response (no pricing).
//
// ISC Lead API v2.5:
//   Staging:    POST https://dev.isceng.net/amp/api/createApp
//   Production: POST https://isc.onlinemga.com/amp/api/createApp
//   Auth: query params key_id, timestamp (unix epoch), signature, where
//         signature = lowercase MD5 of
//         "/amp/api/createApp/?key_id=...&timestamp=...|RAW_POST_BODY|API_KEY"
//
// Env:
//   ISC_API_KEY  (secret, required)  — from ISC Online MGA > Lead Sources
//   ISC_KEY_ID   (var)               — default "agency_website"
//   ISC_ENV      (var)               — "staging" (default) or "production"

const ALLOWED_ORIGINS = new Set([
  "https://novastaria.com",
  "https://www.novastaria.com",
]);

const ISC_HOSTS = {
  staging: "https://dev.isceng.net",
  production: "https://isc.onlinemga.com",
};

const MAX_BODY_BYTES = 16 * 1024;

// Best-effort per-isolate rate sanity (not a substitute for Cloudflare
// rate-limiting rules / Turnstile if spam becomes a problem).
const RATE_LIMIT = 5; // submissions
const RATE_WINDOW_MS = 60 * 1000; // per minute, per IP
const rateBuckets = new Map();

function corsHeaders(origin) {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

function jsonResponse(origin, status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders(origin) },
  });
}

function rateLimited(ip) {
  const now = Date.now();
  const bucket = (rateBuckets.get(ip) || []).filter(
    (t) => now - t < RATE_WINDOW_MS
  );
  bucket.push(now);
  rateBuckets.set(ip, bucket);
  if (rateBuckets.size > 10000) rateBuckets.clear(); // crude memory guard
  return bucket.length > RATE_LIMIT;
}

function cleanString(value, maxLength) {
  return typeof value === "string" ? value.trim().slice(0, maxLength) : "";
}

function validate(payload) {
  const errors = [];

  const name = cleanString(payload.name, 120);
  const email = cleanString(payload.email, 254);
  const phone = cleanString(payload.phone, 32);
  const zip = cleanString(payload.zip, 10);
  const companyName = cleanString(payload.company_name, 160);

  // Accept gross_receipts as a number or a formatted string ("$250,000").
  const grossReceiptsRaw =
    typeof payload.gross_receipts === "string"
      ? payload.gross_receipts.replace(/[$,\s]/g, "")
      : payload.gross_receipts;
  const grossReceipts = Number(grossReceiptsRaw);

  if (!name) errors.push("name is required");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
    errors.push("a valid email is required");
  if (phone.replace(/\D/g, "").length < 7)
    errors.push("a valid phone is required");
  if (!/^\d{5}(-\d{4})?$/.test(zip)) errors.push("a valid ZIP code is required");
  if (!companyName) errors.push("company_name is required");
  if (!Number.isFinite(grossReceipts) || grossReceipts < 0)
    errors.push("gross_receipts must be a non-negative number");

  const requestTypes = Array.isArray(payload.request_types)
    ? payload.request_types
        .map((v) => cleanString(v, 80))
        .filter(Boolean)
        .slice(0, 10)
    : [];
  const note = cleanString(payload.note, 500);

  return {
    errors,
    lead: {
      name,
      email,
      phone,
      zip,
      companyName,
      grossReceipts,
      requestTypes,
      note,
    },
  };
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    if (!ALLOWED_ORIGINS.has(origin)) {
      return new Response("Forbidden", { status: 403 });
    }

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }
    if (request.method !== "POST") {
      return jsonResponse(origin, 405, { ok: false, error: "Method not allowed" });
    }

    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    if (rateLimited(ip)) {
      return jsonResponse(origin, 429, {
        ok: false,
        error: "Too many requests. Please try again in a minute.",
      });
    }

    const contentLength = Number(request.headers.get("Content-Length") || 0);
    if (contentLength > MAX_BODY_BYTES) {
      return jsonResponse(origin, 413, { ok: false, error: "Request too large" });
    }

    let payload;
    try {
      const text = await request.text();
      if (text.length > MAX_BODY_BYTES) {
        return jsonResponse(origin, 413, { ok: false, error: "Request too large" });
      }
      payload = JSON.parse(text);
    } catch {
      return jsonResponse(origin, 400, { ok: false, error: "Invalid JSON" });
    }

    // Honeypot: real users never fill this hidden field. Pretend success so
    // bots don't learn anything, but send nothing to ISC.
    if (cleanString(payload._gotcha, 100)) {
      return jsonResponse(origin, 200, {
        ok: true,
        message: "Thank you. Your quote request has been received.",
      });
    }

    const { errors, lead } = validate(payload);
    if (errors.length > 0) {
      return jsonResponse(origin, 422, { ok: false, errors });
    }

    if (!env.ISC_API_KEY) {
      console.error("ISC_API_KEY secret is not configured");
      return jsonResponse(origin, 500, {
        ok: false,
        error: "Quote service is not configured yet.",
      });
    }

    const keyId = env.ISC_KEY_ID || "agency_website";
    const iscEnv = env.ISC_ENV === "production" ? "production" : "staging";
    const host = ISC_HOSTS[iscEnv];

    const nameParts = lead.name.split(/\s+/);
    const firstName = nameParts.shift() || "";
    const lastName = nameParts.join(" ");

    // phone + email + gross_receipts + zip are all present (validated above),
    // so the lead should land in ISC "Live Leads", not "Incomplete Leads".
    const iscBody = JSON.stringify({
      lead_campaign_name: "website",
      company_name: lead.companyName,
      first_name: firstName,
      last_name: lastName,
      email: lead.email,
      phone: lead.phone,
      zip: lead.zip,
      gross_receipts: lead.grossReceipts,
    });

    const timestamp = Math.floor(Date.now() / 1000);
    const uri = `/amp/api/createApp/?key_id=${encodeURIComponent(
      keyId
    )}&timestamp=${timestamp}`;
    const signature = md5(`${uri}|${iscBody}|${env.ISC_API_KEY}`);

    let iscResponse;
    try {
      iscResponse = await fetch(`${host}${uri}&signature=${signature}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: iscBody,
      });
    } catch (err) {
      console.error("ISC request failed:", err && err.message);
      return jsonResponse(origin, 502, {
        ok: false,
        error: "Could not reach the quote service. Please try again.",
      });
    }

    let iscResult = null;
    try {
      iscResult = await iscResponse.json();
    } catch {
      // Non-JSON response from ISC; handled by the status check below.
    }

    const statusCode =
      iscResult && iscResult.response
        ? iscResult.response.status_code
        : undefined;
    const succeeded =
      iscResponse.ok && (statusCode === undefined || Number(statusCode) < 400);

    if (!succeeded) {
      console.error(
        "ISC rejected lead:",
        iscResponse.status,
        iscResult && iscResult.response
          ? iscResult.response.message
          : "(no message)"
      );
      return jsonResponse(origin, 502, {
        ok: false,
        error: "The quote service could not accept your request. Please try again.",
      });
    }

    // Confirmation only — deliberately no pricing/fees returned to browser.
    return jsonResponse(origin, 200, {
      ok: true,
      message:
        "Thank you. Your quote request has been received and an agent will follow up shortly.",
    });
  },
};

// --- MD5 (RFC 1321), pure JS -------------------------------------------------
// WebCrypto in Workers does not guarantee MD5, and ISC requires an MD5
// signature, so we compute it here. Input is UTF-8 encoded first.

const MD5_SHIFTS = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];

const MD5_K = Array.from({ length: 64 }, (_, i) =>
  Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296)
);

function leftRotate(x, c) {
  return (x << c) | (x >>> (32 - c));
}

function md5(input) {
  const bytes = new TextEncoder().encode(input);
  const bitLength = bytes.length * 8;

  // Pad to a multiple of 64 bytes: 0x80, zeros, then 64-bit LE bit length.
  const paddedLength = (((bytes.length + 8) >> 6) + 1) << 6;
  const padded = new Uint8Array(paddedLength);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLength - 8, bitLength >>> 0, true);
  view.setUint32(paddedLength - 4, Math.floor(bitLength / 4294967296), true);

  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;

  const words = new Int32Array(16);
  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let i = 0; i < 16; i++) {
      words[i] = view.getInt32(offset + i * 4, true);
    }

    let a = a0;
    let b = b0;
    let c = c0;
    let d = d0;

    for (let i = 0; i < 64; i++) {
      let f;
      let g;
      if (i < 16) {
        f = (b & c) | (~b & d);
        g = i;
      } else if (i < 32) {
        f = (d & b) | (~d & c);
        g = (5 * i + 1) % 16;
      } else if (i < 48) {
        f = b ^ c ^ d;
        g = (3 * i + 5) % 16;
      } else {
        f = c ^ (b | ~d);
        g = (7 * i) % 16;
      }
      const sum = (a + f + MD5_K[i] + words[g]) | 0;
      a = d;
      d = c;
      c = b;
      b = (b + leftRotate(sum, MD5_SHIFTS[i])) | 0;
    }

    a0 = (a0 + a) | 0;
    b0 = (b0 + b) | 0;
    c0 = (c0 + c) | 0;
    d0 = (d0 + d) | 0;
  }

  return [a0, b0, c0, d0]
    .map((word) => {
      let hex = "";
      for (let i = 0; i < 4; i++) {
        hex += ((word >>> (i * 8)) & 0xff).toString(16).padStart(2, "0");
      }
      return hex;
    })
    .join("");
}
