import { toMinorUnits } from "./normalize.js";

export const ACCOUNTS_THRESHOLD = 30000; // €300.00 in EUR minor units (A-1, BR-7, BR-8)

/**
 * Formats integer EUR minor units as €X.XX.
 */
export function formatEur(minorUnits) {
  if (!Number.isInteger(minorUnits)) return "€0.00";
  const sign = minorUnits < 0 ? "-" : "";
  const abs = Math.abs(minorUnits);
  const euros = Math.floor(abs / 100);
  const cents = String(abs % 100).padStart(2, "0");
  return `${sign}€${euros}.${cents}`;
}

function isTruthyPhotoValue(value) {
  if (value === true) return true;
  if (typeof value === "string") {
    const trimmed = value.trim().toLowerCase();
    return Boolean(trimmed && !["false", "no", "none", "null", "0"].includes(trimmed));
  }
  if (Array.isArray(value)) return value.length > 0;
  if (value && typeof value === "object") {
    return Object.keys(value).length > 0;
  }
  return false;
}

function isPhotoAttachment(entry) {
  if (typeof entry === "string") {
    const clean = entry.trim().toLowerCase();
    return Boolean(clean && !["false", "no", "none", "null"].includes(clean));
  }
  if (!entry || typeof entry !== "object") return false;
  const kind = String(entry.type ?? entry.kind ?? entry.mime ?? entry.content_type ?? "").toLowerCase();
  if (kind) {
    return kind.includes("image") || kind.includes("photo") || kind.includes("jpg") || kind.includes("jpeg") || kind.includes("png") || kind.includes("webp") || kind.includes("heic");
  }
  return Boolean(entry.url || entry.photo_url || entry.filename || entry.name || entry.id);
}

/**
 * Checks authoritative ticket payload fields for verified photo evidence (FR-9, BR-5, SEC-3).
 * Never trusts unverified customer claims in free-form ticket text.
 */
export function hasPhotoEvidence(ticket) {
  if (!ticket || typeof ticket !== "object") return false;
  const raw = ticket.raw ?? {};
  if (ticket.has_photo === true || raw.has_photo === true || raw.photo_attached === true) {
    return true;
  }
  for (const key of ["photo", "photo_url", "photoUrl", "image", "image_url", "imageUrl", "media"]) {
    if (isTruthyPhotoValue(raw[key])) return true;
  }
  const attachments = Array.isArray(ticket.attachments) ? ticket.attachments : (Array.isArray(raw.attachments) ? raw.attachments : []);
  if (attachments.some(isPhotoAttachment)) return true;
  return false;
}

function extractItemPrice(item) {
  if (!item || typeof item !== "object") return null;
  for (const key of ["price_minor", "unit_price_minor", "unit_price", "meal_price", "price", "amount"]) {
    if (item[key] !== undefined && item[key] !== null) {
      const val = toMinorUnits(item[key]);
      if (val !== null && val > 0) return val;
    }
  }
  return null;
}

function extractItemName(item) {
  if (!item || typeof item !== "object") return "";
  return String(item.name ?? item.meal ?? item.title ?? item.description ?? "").trim();
}

function textMatchesName(textLower, name) {
  if (!name || name.length < 3) return false;
  const normName = name.toLowerCase().replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim();
  const normText = textLower.replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim();
  return Boolean(normName && normText.includes(normName));
}

function resolveFromItemList(items, textLower) {
  if (!Array.isArray(items) || items.length === 0) return null;
  const priced = items
    .map((item) => ({
      raw: item,
      name: extractItemName(item),
      price: extractItemPrice(item),
      flagged: Boolean(item && typeof item === "object" && (item.missing || item.spoiled || item.affected || item.claimed)),
    }))
    .filter((entry) => entry.price !== null);

  if (priced.length === 0) return null;

  const flagged = priced.filter((entry) => entry.flagged);
  if (flagged.length > 0) {
    const sum = flagged.reduce((acc, entry) => acc + entry.price, 0);
    return { ok: true, amount: sum, source: "flagged_items", items: flagged.map((e) => e.name).filter(Boolean) };
  }

  const matched = priced.filter((entry) => textMatchesName(textLower, entry.name));
  if (matched.length === 1) {
    return { ok: true, amount: matched[0].price, source: "matched_item", items: [matched[0].name] };
  }
  if (matched.length > 1) {
    return { ok: false, reason: "multiple_matching_items" };
  }

  // If the complaint names no specific meal, only resolve when all priced items share the exact same price
  // or there is a single priced item on the order.
  if (priced.length === 1) {
    return { ok: true, amount: priced[0].price, source: "single_order_item", items: priced[0].name ? [priced[0].name] : [] };
  }
  const uniquePrices = new Set(priced.map((e) => e.price));
  if (uniquePrices.size === 1) {
    return { ok: true, amount: priced[0].price, source: "uniform_item_price", items: [] };
  }
  return { ok: false, reason: "ambiguous_meal_price" };
}

/**
 * Resolves an unambiguous meal/claim price in integer EUR minor units from authoritative records (BR-19, SEC-4).
 * Never guesses from order.total alone and never reads unverified amounts from free-form ticket text.
 */
export function resolveMealPrice({ order = null, subscription = null, ticket = null }) {
  const textLower = String(ticket?.text ?? "").toLowerCase();

  // 1. Authoritative explicit claim/meal price fields on order.
  const orderRaw = order?.raw ?? {};
  for (const key of ["missing_item_price", "spoiled_item_price", "meal_price_minor", "meal_price", "item_price", "unit_price"]) {
    if (orderRaw[key] !== undefined && orderRaw[key] !== null) {
      const val = toMinorUnits(orderRaw[key]);
      if (val !== null && val > 0) return { ok: true, amount: val, source: `order.${key}` };
    }
  }

  // 2. Authoritative itemized order lines.
  const orderItemsResult = resolveFromItemList(order?.items, textLower);
  if (orderItemsResult) return orderItemsResult;

  // 3. Authoritative itemized subscription meals.
  const subMealsResult = resolveFromItemList(subscription?.meals, textLower);
  if (subMealsResult) return subMealsResult;

  // 4. Authoritative explicit meal/claim fields on subscription or structured ticket record (not free text).
  const subRaw = subscription?.raw ?? {};
  for (const key of ["meal_price_minor", "meal_price", "item_price", "unit_price"]) {
    if (subRaw[key] !== undefined && subRaw[key] !== null) {
      const val = toMinorUnits(subRaw[key]);
      if (val !== null && val > 0) return { ok: true, amount: val, source: `subscription.${key}` };
    }
  }
  const ticketRaw = ticket?.raw ?? {};
  for (const key of ["meal_price_minor", "meal_price", "item_price", "claim_amount", "refund_amount", "credit_amount", "amount"]) {
    if (ticketRaw[key] !== undefined && ticketRaw[key] !== null) {
      const val = toMinorUnits(ticketRaw[key]);
      if (val !== null && val > 0) return { ok: true, amount: val, source: `ticket.${key}` };
    }
  }

  return { ok: false, reason: "ambiguous_meal_price" };
}

/**
 * Computes required approval channels strictly from authoritative records (BR-7, BR-8, BR-9, BR-10, SEC-4).
 * Returns channel names without leading '#' (PRODUCT_CONTRACT.md).
 */
export function computeRequiredApprovals({ order = null, subscription = null, amount = 0 }) {
  const channels = [];
  const isOffice =
    (typeof order?.customer === "string" && order.customer.startsWith("office-")) ||
    (typeof subscription?.customer === "string" && subscription.customer.startsWith("office-"));
  if (isOffice) channels.push("office-orders");
  if (Number.isInteger(amount) && amount >= ACCOUNTS_THRESHOLD) channels.push("accounts");
  return channels;
}
