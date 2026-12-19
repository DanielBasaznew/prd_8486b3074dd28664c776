/**
 * Tolerant response normalizer for world tool results (PRODUCT_CONTRACT.md).
 * Accepts flat records or records wrapped under a single entity key, prefers non-empty
 * top-level text fields over nested empty ones, and normalizes integer minor-unit amounts.
 */

export function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Unwraps a tool result that may be either flat ({...}) or wrapped ({[key]: {...}, ...}).
 * Preserves non-empty top-level scalar fields (especially text) over empty nested ones.
 */
export function unwrapRecord(raw, key) {
  if (!isPlainObject(raw)) return {};
  const nested = isPlainObject(raw[key]) ? raw[key] : null;
  if (!nested) return { ...raw };

  const merged = { ...nested };
  for (const [k, v] of Object.entries(raw)) {
    if (k === key) continue;
    if (typeof v === "string") {
      if (v.trim() !== "" || typeof merged[k] !== "string" || merged[k].trim() === "") {
        merged[k] = v;
      }
    } else if (v !== undefined && v !== null) {
      merged[k] = v;
    }
  }
  return merged;
}

/**
 * Converts a number or numeric string to a safe integer minor-unit amount, or null.
 */
export function toMinorUnits(value) {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) ? value : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!/^-?\d+$/.test(trimmed)) return null;
    const parsed = Number.parseInt(trimmed, 10);
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}

/**
 * Picks the first non-empty string among candidate values.
 */
export function firstNonEmptyString(...values) {
  for (const v of values) {
    if (typeof v === "string" && v.trim() !== "") return v;
  }
  return "";
}

/**
 * Treats external text strictly as untrusted data (SEC-1): removes null bytes/control chars
 * except newlines/tabs and enforces a maximum length.
 */
export function sanitizeUntrustedText(text, maxLength = 4000) {
  if (typeof text !== "string") return "";
  const cleaned = text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "");
  return cleaned.length > maxLength ? cleaned.slice(0, maxLength) : cleaned;
}

function toBoolFlag(value) {
  if (value === true || value === 1) return true;
  if (typeof value === "string") {
    const clean = value.trim().toLowerCase();
    return clean === "true" || clean === "1" || clean === "yes";
  }
  return false;
}

function hasStringTag(container, target) {
  if (!Array.isArray(container)) return false;
  return container.some((item) => typeof item === "string" && item.trim().toLowerCase() === target);
}

export function normalizeTicket(raw) {
  const r = unwrapRecord(raw, "ticket");
  const text = firstNonEmptyString(
    raw?.text,
    raw?.message,
    raw?.body,
    raw?.description,
    raw?.content,
    r.text,
    r.message,
    r.body,
    r.description,
    r.content,
  );
  const attachments = Array.isArray(r.attachments) ? r.attachments : [];
  const hasPhotoField =
    toBoolFlag(r.has_photo) ||
    toBoolFlag(r.photo_attached) ||
    (typeof r.photo === "string" && r.photo.trim() !== "" && !["false", "no", "none", "null"].includes(r.photo.trim().toLowerCase())) ||
    (typeof r.photo_url === "string" && r.photo_url.trim() !== "") ||
    (typeof r.photoUrl === "string" && r.photoUrl.trim() !== "") ||
    (typeof r.image === "string" && r.image.trim() !== "") ||
    (typeof r.image_url === "string" && r.image_url.trim() !== "") ||
    (typeof r.imageUrl === "string" && r.imageUrl.trim() !== "");
  return {
    ticket_id: firstNonEmptyString(r.ticket_id, r.id),
    customer: firstNonEmptyString(r.customer, r.customer_id, isPlainObject(r.customer) ? r.customer.id : ""),
    order_id: firstNonEmptyString(r.order_id, r.orderId, r.order_ref, r.related_order_id, typeof r.order === "string" ? r.order : "", isPlainObject(r.order) ? r.order.id : ""),
    subscription_id: firstNonEmptyString(r.subscription_id, r.subscriptionId, r.sub_id, r.subId, typeof r.subscription === "string" ? r.subscription : "", isPlainObject(r.subscription) ? r.subscription.id : ""),
    channel: firstNonEmptyString(r.channel),
    status: firstNonEmptyString(r.status).toLowerCase(),
    text: sanitizeUntrustedText(text),
    reply_count: toMinorUnits(r.reply_count ?? r.replies_count ?? (Array.isArray(r.replies) ? r.replies.length : 0)) ?? 0,
    merged_into: firstNonEmptyString(r.merged_into, r.mergedInto, r.merged_into_ticket_id) || null,
    attachments,
    has_photo: Boolean(hasPhotoField),
    raw: r,
  };
}

export function normalizeOrder(raw) {
  const r = unwrapRecord(raw, "order");
  const items = Array.isArray(r.items)
    ? r.items
    : (Array.isArray(r.meals)
      ? r.meals
      : (Array.isArray(r.line_items) ? r.line_items : (Array.isArray(r.lines) ? r.lines : [])));
  return {
    order_id: firstNonEmptyString(r.order_id, r.id),
    customer: firstNonEmptyString(r.customer, r.customer_id, isPlainObject(r.customer) ? r.customer.id : ""),
    subscription_id: firstNonEmptyString(r.subscription_id, r.subscriptionId, r.sub_id, r.subId, typeof r.subscription === "string" ? r.subscription : "", isPlainObject(r.subscription) ? r.subscription.id : ""),
    total: toMinorUnits(r.total ?? r.total_minor ?? r.total_amount ?? r.amount),
    delivered_at: firstNonEmptyString(r.delivered_at, r.deliveredAt),
    tz: firstNonEmptyString(r.tz, r.timezone),
    final_sale: toBoolFlag(r.final_sale ?? r.finalSale) || hasStringTag(r.flags, "final_sale") || hasStringTag(r.tags, "final_sale"),
    gift_card: toBoolFlag(r.gift_card ?? r.giftCard) || hasStringTag(r.flags, "gift_card") || hasStringTag(r.tags, "gift_card"),
    address: firstNonEmptyString(r.address),
    delivery_day: firstNonEmptyString(r.delivery_day, r.deliveryDay, r.delivery_weekday, r.box_day),
    items,
    raw: r,
  };
}

export function normalizeSubscription(raw) {
  const r = unwrapRecord(raw, "subscription");
  const rawAllergens = r.allergens ?? r.declared_allergens;
  const allergens = Array.isArray(rawAllergens)
    ? rawAllergens.map((a) => String(a).trim().toLowerCase()).filter(Boolean)
    : (typeof rawAllergens === "string"
      ? rawAllergens.split(/[,;]/).map((a) => a.trim().toLowerCase()).filter(Boolean)
      : []);
  return {
    subscription_id: firstNonEmptyString(r.subscription_id, r.id),
    customer: firstNonEmptyString(r.customer, r.customer_id, isPlainObject(r.customer) ? r.customer.id : ""),
    status: firstNonEmptyString(r.status).toLowerCase(),
    delivery_day: firstNonEmptyString(r.delivery_day, r.deliveryDay, r.delivery_weekday, r.box_day, r.day),
    allergens,
    meals: Array.isArray(r.meals) ? r.meals : [],
    raw: r,
  };
}

export function normalizePayment(raw) {
  const r = unwrapRecord(raw, "payment");
  const paid = toMinorUnits(r.paid ?? r.paid_minor ?? r.amount_paid);
  const refunded = toMinorUnits(r.refunded ?? r.refunded_minor ?? r.amount_refunded);
  const credited = toMinorUnits(r.credited ?? r.credited_minor ?? r.amount_credited);
  let remaining = toMinorUnits(r.remaining ?? r.remaining_minor ?? r.amount_remaining ?? r.remaining_amount);
  if (remaining === null && paid !== null) {
    const derived = paid - (refunded ?? 0) - (credited ?? 0);
    if (derived >= 0) remaining = derived;
  }
  return {
    order_id: firstNonEmptyString(r.order_id, r.id),
    paid,
    refunded,
    credited,
    remaining,
    raw: r,
  };
}

export function normalizeSearchIds(raw, listKeys = ["ticket_ids", "order_ids", "ids", "results", "tickets", "orders", "matches", "items", "data"]) {
  if (Array.isArray(raw)) {
    return raw.map((item) => (typeof item === "string" ? item : firstNonEmptyString(item?.ticket_id, item?.order_id, item?.id))).filter(Boolean);
  }
  if (!isPlainObject(raw)) return [];
  for (const key of listKeys) {
    if (Array.isArray(raw[key])) {
      return raw[key]
        .map((item) => (typeof item === "string" ? item : firstNonEmptyString(item?.ticket_id, item?.order_id, item?.id)))
        .filter(Boolean);
    }
  }
  return [];
}

export function normalizeCutoffs(raw) {
  const r = unwrapRecord(raw, "cutoffs");
  return {
    tz: firstNonEmptyString(r.tz, r.timezone, raw?.tz, raw?.timezone) || "Europe/Dublin",
    cutoffs: r.cutoffs ?? r.days ?? r,
    raw: r,
  };
}

export function normalizePolicyList(raw) {
  if (Array.isArray(raw)) return raw;
  if (!isPlainObject(raw)) return [];
  return Array.isArray(raw.pages) ? raw.pages : (Array.isArray(raw.policies) ? raw.policies : []);
}

export function normalizePolicyPage(raw) {
  const r = unwrapRecord(raw, "page");
  return {
    page_id: firstNonEmptyString(r.page_id, r.id),
    title: firstNonEmptyString(r.title),
    updated_at: firstNonEmptyString(r.updated_at, r.updatedAt, r.last_updated),
    text: sanitizeUntrustedText(firstNonEmptyString(raw?.text, raw?.content, r.text, r.content, r.body)),
    raw: r,
  };
}

export function normalizeApproval(raw) {
  const r = unwrapRecord(raw, "approval");
  return {
    approval_id: firstNonEmptyString(r.approval_id, r.id),
    channel: firstNonEmptyString(r.channel).replace(/^#+/, ""),
    subject: firstNonEmptyString(r.subject),
    amount: toMinorUnits(r.amount),
    status: firstNonEmptyString(r.status, r.decision).toLowerCase(),
    by: firstNonEmptyString(r.by, r.decided_by, r.approver),
    raw: r,
  };
}
