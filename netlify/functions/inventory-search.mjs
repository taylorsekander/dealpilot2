/* ============================================================================
   [PLUG:LIVE-INVENTORY]  POST /.netlify/functions/inventory-search

   This is the seam between DealPilot and the real world. The browser never
   talks to a provider directly — API keys would be public and providers block
   browser origins anyway.

   Supported providers (pick with the INVENTORY_PROVIDER env var):
     autodev      api.auto.dev            1,000 free calls/month. Start here.
     marketcheck  api.marketcheck.com     Larger dealer coverage. Paid.

   Environment variables to set in Netlify
   (Site configuration → Environment variables):
     INVENTORY_PROVIDER   autodev | marketcheck
     AUTODEV_API_KEY      your auto.dev key
     MARKETCHECK_API_KEY  your MarketCheck key

   Adding a third provider = one more entry in PROVIDERS below. Nothing in the
   client changes, because every provider returns the SAME normalized shape.
   ============================================================================ */

const NORMALIZED_SHAPE = `
  { id, vin, stockNumber, condition, year, make, model, trim, bodyStyle,
    price, msrp, mileage, engine, drivetrain, transmission,
    exteriorColor:{name,hex,group}, interiorColor:{name,hex},
    dealer:{ id, name, city, state, distanceMi, rating },
    photos:[], vdpUrl, listedDaysAgo, providerId }`;

/* Feeds give colour as free text. Map it to a group so filters and swatches work. */
const COLOR_GROUPS = [
  [/black|ebony|onyx|midnight/i,            "Black",  "#111318"],
  [/white|pearl|ivory|frost/i,              "White",  "#EDEEEA"],
  [/silver|aluminum|platinum/i,             "Silver", "#B6BABD"],
  [/gray|grey|graphite|magnetic|gunmetal/i, "Gray",   "#6B7178"],
  [/blue|navy|cobalt|azure/i,               "Blue",   "#2F5D9E"],
  [/red|ruby|crimson|maroon|burgundy/i,     "Red",    "#9C2029"],
  [/green|forest|jade|sage/i,               "Green",  "#27473B"],
  [/brown|bronze|copper|tan|beige|khaki/i,  "Brown",  "#6B4F35"],
  [/gold|champagne/i,                       "Gold",   "#B99552"],
  [/orange/i,                               "Orange", "#C4611F"],
  [/yellow/i,                               "Yellow", "#D7B024"],
];

function normalizeColor(raw) {
  const name = (raw || "").trim();
  for (const [re, group, hex] of COLOR_GROUPS) {
    if (re.test(name)) return { name: name || group, hex, group };
  }
  return { name: name || "Not listed", hex: "#8A9096", group: "Other" };
}

function bodyStyleOf(raw) {
  const s = (raw || "").toLowerCase();
  if (/truck|pickup|crew cab|super cab/.test(s)) return "truck";
  if (/suv|crossover|wagon|van|minivan/.test(s)) return "suv";
  return "sedan";
}

function conditionOf(raw, certified) {
  if (certified) return "Certified";
  const s = (raw || "").toLowerCase();
  if (s.includes("new")) return "New";
  if (s.includes("certified")) return "Certified";
  return "Used";
}

const daysSince = (iso) => {
  if (!iso) return null;
  const d = Math.round((Date.now() - new Date(iso).getTime()) / 86400000);
  return Number.isFinite(d) && d >= 0 ? d : null;
};

/* ------------------------------------------------------------------ auto.dev ---------- */
const autodev = {
  id: "auto.dev",
  async fetchListings(c, key) {
    const p = new URLSearchParams();
    if (c.make && c.make !== "Any") p.set("vehicle.make", c.make);
    if (c.model && c.model !== "Any") p.set("vehicle.model", c.model);
    if (c.trim && c.trim !== "Any") p.set("vehicle.trim", c.trim);
    if (c.budgetMax) p.set("retailListing.price", `1-${Math.round(c.budgetMax)}`);
    if (c.maxMileage) p.set("retailListing.mileage", `0-${Math.round(c.maxMileage)}`);
    if (c.zip) {
      p.set("retailListing.zip", c.zip);
      p.set("retailListing.radius", String(c.radiusMi || 50));
    }
    p.set("limit", "50");

    const url = `https://api.auto.dev/listings?${p}`;
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    });
    if (!res.ok) throw new Error(`auto.dev ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const json = await res.json();
    return Array.isArray(json.data) ? json.data : json.records || [];
  },

  normalize(raw, i) {
    const v = raw.vehicle || raw;
    const r = raw.retailListing || raw;
    const d = raw.dealer || r.dealer || {};
    return {
      id: raw.id || r.vin || v.vin || `autodev_${i}`,
      isMock: false,
      providerId: "auto.dev",
      vin: v.vin || r.vin || null,
      stockNumber: r.stockNumber || r.stock_no || null,
      condition: conditionOf(r.condition || v.condition, r.certified),
      year: Number(v.year) || null,
      make: v.make || null,
      model: v.model || null,
      trim: v.trim || v.trimName || null,
      bodyStyle: bodyStyleOf(v.bodyStyle || v.bodyType),
      price: Number(r.price ?? r.listPrice) || 0,
      msrp: Number(r.msrp ?? v.msrp) || null,
      mileage: Number(r.mileage ?? r.miles) || 0,
      engine: v.engine || v.engineDescription || null,
      drivetrain: v.drivetrain || v.driveType || null,
      transmission: v.transmission || null,
      exteriorColor: normalizeColor(v.exteriorColor || r.exteriorColor),
      interiorColor: normalizeColor(v.interiorColor || r.interiorColor),
      dealer: {
        id: d.id || d.dealerId || `d_${i}`,
        name: d.name || d.dealerName || "Dealer name not provided",
        city: d.city || r.city || null,
        state: d.state || r.state || null,
        distanceMi: Number(r.distance ?? d.distance) || 0,
        rating: Number(d.rating) || null,
      },
      photos: raw.photoUrls || raw.photos || (r.primaryPhotoUrl ? [r.primaryPhotoUrl] : []),
      vdpUrl: r.vdpUrl || raw.url || null,
      listedDaysAgo: daysSince(r.firstSeenAt || r.listedAt),
    };
  },
};

/* --------------------------------------------------------------- MarketCheck ---------- */
const marketcheck = {
  id: "marketcheck",
  async fetchListings(c, key) {
    const p = new URLSearchParams({ api_key: key, rows: "50", start: "0" });
    if (c.make && c.make !== "Any") p.set("make", c.make);
    if (c.model && c.model !== "Any") p.set("model", c.model);
    if (c.trim && c.trim !== "Any") p.set("trim", c.trim);
    if (c.condition === "New") p.set("car_type", "new");
    if (c.condition === "Used") p.set("car_type", "used");
    if (c.condition === "Certified") p.set("car_type", "certified");
    if (c.zip) { p.set("zip", c.zip); p.set("radius", String(c.radiusMi || 50)); }
    if (c.budgetMax) p.set("price_range", `0-${Math.round(c.budgetMax)}`);
    if (c.maxMileage) p.set("miles_range", `0-${Math.round(c.maxMileage)}`);

    const res = await fetch(`https://api.marketcheck.com/v2/search/car/active?${p}`, {
      headers: { Accept: "application/json" },
    });
    if (!res.ok) throw new Error(`marketcheck ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const json = await res.json();
    return json.listings || [];
  },

  normalize(raw, i) {
    const b = raw.build || {};
    const d = raw.dealer || {};
    return {
      id: raw.id || raw.vin || `mc_${i}`,
      isMock: false,
      providerId: "marketcheck",
      vin: raw.vin || null,
      stockNumber: raw.stock_no || null,
      condition: conditionOf(raw.inventory_type, raw.is_certified),
      year: Number(b.year) || null,
      make: b.make || null,
      model: b.model || null,
      trim: b.trim || null,
      bodyStyle: bodyStyleOf(b.body_type || b.vehicle_type),
      price: Number(raw.price) || 0,
      msrp: Number(raw.msrp) || null,
      mileage: Number(raw.miles) || 0,
      engine: b.engine || [b.engine_size && `${b.engine_size}L`, b.cylinders && `${b.cylinders}-cyl`].filter(Boolean).join(" ") || null,
      drivetrain: b.drivetrain || null,
      transmission: b.transmission || null,
      exteriorColor: normalizeColor(raw.exterior_color),
      interiorColor: normalizeColor(raw.interior_color),
      dealer: {
        id: String(d.id || `d_${i}`),
        name: d.name || "Dealer name not provided",
        city: d.city || null,
        state: d.state || null,
        distanceMi: Number(raw.dist) || 0,
        rating: Number(d.dealer_rating) || null,
      },
      photos: raw.media?.photo_links || [],
      vdpUrl: raw.vdp_url || null,
      listedDaysAgo: Number(raw.dom) || null,
    };
  },
};

const PROVIDERS = { autodev, marketcheck };

/* ------------------------------------------------------------------- handler ---------- */
export default async (req) => {
  if (req.method !== "POST") {
    return json({ error: "POST only", normalizedShape: NORMALIZED_SHAPE }, 405);
  }

  let body;
  try { body = await req.json(); } catch { return json({ error: "invalid JSON body" }, 400); }
  const criteria = body.criteria || {};

  const name = body.provider || process.env.INVENTORY_PROVIDER || "autodev";
  const provider = PROVIDERS[name];
  if (!provider) return json({ error: `unknown provider "${name}"` }, 400);

  const key = name === "autodev" ? process.env.AUTODEV_API_KEY : process.env.MARKETCHECK_API_KEY;
  if (!key) {
    return json({
      error: `Missing API key. Set ${name === "autodev" ? "AUTODEV_API_KEY" : "MARKETCHECK_API_KEY"} ` +
             `in Netlify → Site configuration → Environment variables, then redeploy.`,
    }, 503);
  }

  try {
    const raw = await provider.fetchListings(criteria, key);
    const results = raw.map((r, i) => provider.normalize(r, i)).filter((v) => v.price > 0);
    return json({
      results,
      source: provider.id,
      meta: { totalScanned: raw.length, returned: results.length, fetchedAt: new Date().toISOString() },
    });
  } catch (err) {
    console.error("[inventory-search]", err);
    return json({ error: String(err.message || err) }, 502);
  }
};

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}
