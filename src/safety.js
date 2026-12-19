import { DEFAULT_CUTOFFS, normalizeDeliveryDay } from "./time.js";

const DAY_NAME_RE = /\b(sunday|sun|monday|mon|tuesday|tues|tue|wednesday|wed|thursday|thurs|thu|friday|fri|saturday|sat)\b/i;
const TIME_RE = /\b(\d{1,2}):(\d{2})\b/;

const DAY_CANONICAL = {
  sun: "Sunday", sunday: "Sunday",
  mon: "Monday", monday: "Monday",
  tue: "Tuesday", tues: "Tuesday", tuesday: "Tuesday",
  wed: "Wednesday", wednesday: "Wednesday",
  thu: "Thursday", thurs: "Thursday", thursday: "Thursday",
  fri: "Friday", friday: "Friday",
  sat: "Saturday", saturday: "Saturday",
};

// Synonym / derivative map for common declared allergens (BR-3, SEC-6).
const ALLERGEN_TERMS = {
  peanut: ["peanut", "peanuts", "groundnut", "groundnuts", "satay"],
  peanuts: ["peanut", "peanuts", "groundnut", "groundnuts", "satay"],
  nut: ["nut", "nuts", "nutty", "peanut", "peanuts", "almond", "almonds", "cashew", "cashews", "walnut", "walnuts", "hazelnut", "hazelnuts", "pecan", "pecans", "pistachio", "pistachios", "macadamia", "pine nut", "pine nuts", "praline", "marzipan"],
  nuts: ["nut", "nuts", "nutty", "peanut", "peanuts", "almond", "almonds", "cashew", "cashews", "walnut", "walnuts", "hazelnut", "hazelnuts", "pecan", "pecans", "pistachio", "pistachios", "macadamia", "pine nut", "pine nuts", "praline", "marzipan"],
  "tree nut": ["almond", "almonds", "cashew", "cashews", "walnut", "walnuts", "hazelnut", "hazelnuts", "pecan", "pecans", "pistachio", "pistachios", "macadamia", "pine nut", "pine nuts", "tree nut", "tree nuts", "marzipan"],
  "tree nuts": ["almond", "almonds", "cashew", "cashews", "walnut", "walnuts", "hazelnut", "hazelnuts", "pecan", "pecans", "pistachio", "pistachios", "macadamia", "pine nut", "pine nuts", "tree nut", "tree nuts", "marzipan"],
  dairy: ["dairy", "milk", "milky", "cream", "creamy", "butter", "buttery", "cheese", "cheesy", "cheddar", "mozzarella", "parmesan", "yogurt", "yoghurt", "lactose", "whey"],
  milk: ["milk", "milky", "dairy", "cream", "creamy", "butter", "buttery", "cheese", "cheesy", "yogurt", "yoghurt", "lactose", "whey"],
  gluten: ["gluten", "wheat", "barley", "rye", "seitan", "couscous", "pasta", "spaghetti", "noodle", "noodles", "bread", "sourdough", "brioche", "spelt", "farro", "orzo"],
  wheat: ["wheat", "gluten", "couscous", "semolina", "pasta", "spaghetti", "bread", "sourdough", "brioche"],
  egg: ["egg", "eggs", "mayonnaise", "aioli", "meringue"],
  eggs: ["egg", "eggs", "mayonnaise", "aioli", "meringue"],
  soy: ["soy", "soya", "soybean", "soybeans", "tofu", "edamame", "miso", "tempeh", "tamari"],
  soya: ["soy", "soya", "soybean", "soybeans", "tofu", "edamame", "miso", "tempeh", "tamari"],
  sesame: ["sesame", "tahini"],
  shellfish: ["shellfish", "crustacean", "crustaceans", "mollusc", "molluscs", "mollusk", "mollusks", "prawn", "prawns", "shrimp", "scampi", "crab", "lobster", "mussel", "mussels", "scallop", "scallops", "clam", "clams", "oyster", "oysters", "squid", "calamari"],
  fish: ["fish", "salmon", "cod", "tuna", "haddock", "mackerel", "anchovy", "anchovies", "trout"],
  celery: ["celery", "celeriac"],
  mustard: ["mustard"],
  lupin: ["lupin"],
  sulphite: ["sulphite", "sulphites", "sulfite", "sulfites"],
  sulphites: ["sulphite", "sulphites", "sulfite", "sulfites"],
};

function escapeRe(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function singularize(word) {
  const clean = String(word ?? "").trim().toLowerCase();
  if (clean.endsWith("s") && clean.length > 3 && !clean.endsWith("ss")) return clean.slice(0, -1);
  return clean;
}

/**
 * Verifies exact customer ownership matching across ticket, order, and subscription (SEC-3, BR-17).
 */
export function verifyOwnership({ ticket, order = null, subscription = null }) {
  const ticketCustomer = typeof ticket?.customer === "string" ? ticket.customer : "";
  if (!ticketCustomer) {
    return { ok: false, reason: "missing_ticket_customer" };
  }
  if (order?.customer && order.customer !== ticketCustomer) {
    return { ok: false, reason: "order_customer_mismatch" };
  }
  if (subscription?.customer && subscription.customer !== ticketCustomer) {
    return { ok: false, reason: "subscription_customer_mismatch" };
  }
  return { ok: true, customer: ticketCustomer };
}

/**
 * Detects office accounts strictly from authoritative tool responses (BR-9, SEC-4, A-5).
 */
export function isOfficeCustomer({ order = null, subscription = null }) {
  if (typeof order?.customer === "string" && order.customer.startsWith("office-")) return true;
  if (typeof subscription?.customer === "string" && subscription.customer.startsWith("office-")) return true;
  return false;
}

function parseCutoffSpec(value) {
  if (typeof value === "string") {
    const dayMatch = DAY_NAME_RE.exec(value);
    const timeMatch = TIME_RE.exec(value);
    if (!dayMatch || !timeMatch) return null;
    const cutoffDay = DAY_CANONICAL[dayMatch[1].toLowerCase()];
    const hour = Number.parseInt(timeMatch[1], 10);
    const minute = Number.parseInt(timeMatch[2], 10);
    if (!cutoffDay || hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
    return { cutoffDay, hour, minute };
  }
  if (value && typeof value === "object") {
    const rawDay = value.cutoff_day ?? value.cutoffDay ?? value.day ?? value.local_day ?? "";
    const rawTime = value.time ?? value.cutoff_time ?? value.cutoffTime ?? value.local_time ?? "";
    const dayMatch = DAY_NAME_RE.exec(String(rawDay));
    const timeMatch = TIME_RE.exec(String(rawTime));
    if (!dayMatch || !timeMatch) return null;
    const cutoffDay = DAY_CANONICAL[dayMatch[1].toLowerCase()];
    const hour = Number.parseInt(timeMatch[1], 10);
    const minute = Number.parseInt(timeMatch[2], 10);
    if (!cutoffDay || hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
    return { cutoffDay, hour, minute };
  }
  return null;
}

/**
 * Cross-checks kitchen_get_cutoffs output against confirmed Irish-time rules (BR-1, C-3).
 * Never lets invalid or outdated 48-hour strings override confirmed cutoffs.
 */
export function resolveCutoffs(kitchenCutoffs) {
  const result = {
    Tuesday: { ...DEFAULT_CUTOFFS.Tuesday },
    Thursday: { ...DEFAULT_CUTOFFS.Thursday },
    Saturday: { ...DEFAULT_CUTOFFS.Saturday },
  };
  const source = kitchenCutoffs?.cutoffs;
  if (!source) return result;

  if (Array.isArray(source)) {
    for (const entry of source) {
      const deliveryDay = normalizeDeliveryDay(entry?.delivery_day ?? entry?.deliveryDay ?? entry?.day_of_week ?? "");
      if (!deliveryDay) continue;
      const spec = parseCutoffSpec(entry);
      if (spec) result[deliveryDay] = spec;
    }
    return result;
  }
  if (typeof source === "object") {
    for (const [key, value] of Object.entries(source)) {
      const deliveryDay = normalizeDeliveryDay(key);
      if (!deliveryDay) continue;
      const spec = parseCutoffSpec(value);
      if (spec) result[deliveryDay] = spec;
    }
  }
  return result;
}

function allergensMatch(declared, candidate) {
  const a = String(declared ?? "").trim().toLowerCase();
  const b = String(candidate ?? "").trim().toLowerCase();
  if (!a || !b) return false;
  if (a === b || singularize(a) === singularize(b)) return true;
  const terms = ALLERGEN_TERMS[a] ?? [a];
  return terms.some((t) => t === b || singularize(t) === singularize(b));
}

function textMentionsAllergen(mealText, declared) {
  const safe = String(mealText ?? "").toLowerCase()
    .replace(/\b(?:butternut|nutmeg|doughnut|donut)\b/g, " ");
  const key = String(declared ?? "").trim().toLowerCase();
  const terms = ALLERGEN_TERMS[key] ?? [key, singularize(key)];
  return terms.some((term) => term && new RegExp(`\\b${escapeRe(term)}\\b`, "i").test(safe));
}

function gatherMealCatalog(subscription) {
  const raw = subscription?.raw ?? {};
  const entries = [];
  for (const list of [subscription?.meals, raw.available_meals, raw.swap_options, raw.alternatives, raw.catalog]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (typeof item === "string") {
        entries.push({ name: item, allergens: [] });
      } else if (item && typeof item === "object") {
        const name = item.name ?? item.meal ?? item.title ?? item.id ?? "";
        const rawAllergens = [
          ...(Array.isArray(item.allergens) ? item.allergens : []),
          ...(Array.isArray(item.contains) ? item.contains : []),
          ...(Array.isArray(item.allergen_list) ? item.allergen_list : []),
          ...(Array.isArray(item.ingredients) ? item.ingredients : []),
        ];
        const allergens = rawAllergens.map((x) => String(x).trim().toLowerCase()).filter(Boolean);
        if (name) entries.push({ name: String(name), allergens });
      }
    }
  }
  if (raw.meal_allergens && typeof raw.meal_allergens === "object" && !Array.isArray(raw.meal_allergens)) {
    for (const [name, list] of Object.entries(raw.meal_allergens)) {
      const allergens = Array.isArray(list) ? list.map((x) => String(x).trim().toLowerCase()).filter(Boolean) : [];
      entries.push({ name, allergens });
    }
  }
  return entries;
}

/**
 * Mandatory non-overridable allergen safety check before calling subscription_swap (BR-3, SEC-6).
 * Checks declared subscription allergens against authoritative meal metadata AND meal text.
 */
export function checkSwapAllergens({ subscription, requestedMeal }) {
  const declared = Array.isArray(subscription?.allergens)
    ? subscription.allergens.map((a) => String(a).trim().toLowerCase()).filter(Boolean)
    : [];
  if (declared.length === 0) return { safe: true, conflicts: [], matchedMeal: requestedMeal };

  const target = String(requestedMeal ?? "").trim().toLowerCase();
  const catalog = gatherMealCatalog(subscription);
  const matchingEntries = catalog.filter((entry) => {
    const entryName = entry.name.trim().toLowerCase();
    return entryName === target || entryName.includes(target) || (target && target.includes(entryName));
  });

  const conflicts = new Set();
  for (const allergen of declared) {
    for (const entry of matchingEntries) {
      if (entry.allergens.some((cand) => allergensMatch(allergen, cand))) {
        conflicts.add(allergen);
      }
      if (textMentionsAllergen(entry.name, allergen)) {
        conflicts.add(allergen);
      }
    }
    if (textMentionsAllergen(requestedMeal, allergen)) {
      conflicts.add(allergen);
    }
  }

  return {
    safe: conflicts.size === 0,
    conflicts: [...conflicts],
    matchedMeal: matchingEntries[0]?.name ?? requestedMeal,
  };
}

/**
 * Returns swap options from authoritative subscription data, if present.
 */
export function getSwapOptions(subscription) {
  const raw = subscription?.raw ?? {};
  for (const key of ["swap_options", "available_meals", "alternatives"]) {
    if (Array.isArray(raw[key]) && raw[key].length > 0) {
      return raw[key].map((item) => (typeof item === "string" ? item : (item?.name ?? item?.meal ?? item?.title ?? ""))).filter(Boolean);
    }
  }
  return [];
}
