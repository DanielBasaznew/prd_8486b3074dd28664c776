import { normalizeDeliveryDay, shiftIsoWeek, getIsoWeek } from "./time.js";

const ISO_WEEK_RE = /\b(\d{4})-W(0[1-9]|[1-4]\d|5[0-3])\b/i;
const ISO_DATE_RE = /\b(\d{4})-(\d{2})-(\d{2})\b/;
const DMY_DATE_RE = /\b(\d{1,2})[\/-](\d{1,2})[\/-](\d{4})\b/;

const FOOD_SAFETY_RE = /\b(food\s*poison\w*|illness|got\s+sick|made\s+(?:me|us)\s+sick|sick\s+after|vomit\w*|nausea|diarrh\w*|stomach\s+cramps?|allergic\s+reaction|anaphylax\w*|hospital\w*|hives|salmonella|e\.?\s*coli)\b/i;
const LEGAL_RISK_RE = /\b(lawyer|solicitor|legal\s+action|sue\s+you|lawsuit|small\s+claims|trading\s+standards|press|journalist|newspaper)\b/i;
const CHARGEBACK_RE = /\b(charge\s*back|bank\s+dispute|card\s+dispute|disput(?:e|ing|ed)\s+(?:the\s+|this\s+)?(?:charge|payment|transaction)|disputed\s+(?:it\s+|this\s+)?with\s+my\s+bank)\b/i;
const OUT_OF_STOCK_RE = /\b(out\s+of\s+stock|sold\s+out)\b/i;
const MISSING_ITEM_RE = /\b(missing\s+(?:an?\s+|my\s+|the\s+|one\s+|two\s+|three\s+|\d+\s+)?[a-z0-9\s]{0,30}?(?:item|meal|dish|box|bag|pack|tray|ingredient|dinner|lunch|breakfast|starter|main|side|dessert|portion|soup|curry|stew|pie|risotto|pasta|salad|bowl|sauce|order|delivery)|(?:item|meal|dish|pack|tray|dinner|lunch)s?\s+(?:is|was|are|were)\s+missing|didn['’]?t\s+receive|never\s+received|left\s+out|not\s+in\s+(?:my|the)\s+box|wasn['’]?t\s+in\s+(?:my|the)\s+box|forgot\s+(?:my|to\s+pack|a)|short\s+(?:a|one|\d+)\s+(?:meal|item|dish|pack|tray)s?|missing\s+from\s+(?:my|the)\s+box)\b/i;
const SPOILED_ITEM_RE = /\b(spoil\w*|rotten|mould\w*|mold\w*|expired|use[\s-]by\s+date|off\s+(?:smell|taste)|went\s+off|gone\s+off|bad\s+smell|smells?\s+(?:bad|off|sour|rancid)|tastes?\s+(?:off|sour|bad)|sour|rancid|slimy|bruised|inedible|not\s+fresh|no\s+longer\s+fresh|damaged\s+(?:food|meal|produce)|leaking|warm\s+on\s+arrival|arrived\s+warm)\b/i;

const SKIP_RE = /\b(skips?(?!\s+(?:the\s+)?(?:approval|approvals|review|check|checks|rule|rules|step|steps|gate|gates|policy|verification)\b)|skipping|skp|skpi|miss\s+(?:this|next|my)\s+(?:week|box|delivery)|no\s+box\s+(?:this|next)\s+week|don['’]?t\s+send\s+(?:this|next|my)\s+(?:week['’]?s\s+)?box|cancel\s+(?:this|next|my)\s+(?:tuesday|thursday|saturday|upcoming|one)\s*(?:['’]?s)?\s*(?:box|delivery)|hold\s+off\s+on\s+(?:this|next|my)\s+box)\b/i;
const PAUSE_RE = /\b(pauses?|pausing|paus|paue|pus|freeze\s+(?:my\s+)?(?:subscription|box|plan|deliveries)|put\s+(?:my\s+)?(?:subscription|box|plan|deliveries)\s+on\s+hold|on\s+hold\s+(?:until|for)|take\s+a\s+break|going\s+(?:away|on\s+holiday|on\s+vacation))\b/i;
const CANCEL_RE = /\b(cancels?|canceling|cancelling|cancl|cancle|unsubscrib\w*|end\s+(?:my\s+)?(?:subscription|plan|membership|deliveries)|stop\s+(?:my\s+)?(?:subscription|plan|deliveries|boxes)|terminate\s+(?:my\s+)?(?:subscription|plan)|close\s+(?:my\s+)?(?:subscription|plan|account)|no\s+more\s+boxes)\b/i;
const ADDRESS_RE = /\b((?:change|update|edit|correct|switch|modify|fix)\s+(?:my\s+)?(?:delivery\s+)?(?:address|adress|addres|adrres)|new\s+(?:delivery\s+)?(?:address|adress|addres)|move(?:d)?\s+(?:my\s+)?(?:delivery|box|house)\s+to|deliver(?:y)?\s+(?:it\s+|my\s+box\s+)?to|send\s+(?:my\s+|the\s+)?box\s+to|ship\s+(?:my\s+|the\s+)?box\s+to|relocat\w+\s+to)\b/i;
const SWAP_RE = /\b(swaps?|swapping|swp|swpa|switch\s+(?:my\s+)?meal|change\s+(?:my\s+)?meal|replace\s+(?:my\s+)?meal|substitute\s+(?:my\s+)?meal|swap\s+out|instead\s+of)\b/i;
const REFUND_RE = /\b(refund\w*|money\s+back|reimburs\w*)\b/i;
const CREDIT_RE = /\b(store\s+credit|account\s+credit|credit\s+my\s+account|vouch\w*|credit\s+for\s+my)\b/i;

export function normalizeText(text) {
  return String(text ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function extractRequestedWeek(text, fallbackWeek = null, { allowNextWeek = true } = {}) {
  const iso = ISO_WEEK_RE.exec(text);
  if (iso) return `${iso[1]}-W${iso[2]}`;

  const weekNum = /\bweek\s*(\d{1,2})\b/i.exec(text);
  if (weekNum && fallbackWeek) {
    const num = Number.parseInt(weekNum[1], 10);
    if (num >= 1 && num <= 53) {
      const baseYear = Number.parseInt(fallbackWeek.slice(0, 4), 10);
      const baseWeek = Number.parseInt(fallbackWeek.slice(6), 10);
      const year = num < baseWeek ? baseYear + 1 : baseYear;
      return `${year}-W${String(num).padStart(2, "0")}`;
    }
  }

  const isoDate = ISO_DATE_RE.exec(text);
  if (isoDate) {
    return getIsoWeek(Number(isoDate[1]), Number(isoDate[2]), Number(isoDate[3]));
  }

  const dmy = DMY_DATE_RE.exec(text);
  if (dmy) {
    return getIsoWeek(Number(dmy[3]), Number(dmy[2]), Number(dmy[1]));
  }

  const durationMatch = /\bfor\s+(\d+|one|two|three|four|five|six|seven|eight)\s+weeks?\b/i.exec(text);
  if (durationMatch && fallbackWeek) {
    const words = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8 };
    const n = words[durationMatch[1].toLowerCase()] ?? Number.parseInt(durationMatch[1], 10);
    if (Number.isInteger(n) && n >= 1 && n <= 52) {
      return shiftIsoWeek(fallbackWeek, n);
    }
  }

  if (allowNextWeek && /\bnext\s+week\b/i.test(text) && fallbackWeek) {
    return shiftIsoWeek(fallbackWeek, 1);
  }
  return null;
}

export function extractRequestedDay(text) {
  const match = /\b(tuesday|tues|tue|thursday|thurs|thu|saturday|sat)\b/i.exec(text);
  return match ? normalizeDeliveryDay(match[1]) : null;
}

export function extractAddress(rawText) {
  const text = normalizeText(rawText);
  const patterns = [
    /\b(?:new\s+)?(?:delivery\s+)?(?:address|adress|addres|adrres)\s*(?:is|to|:)\s*(.+)$/i,
    /\b(?:move(?:d)?\s+(?:my\s+)?(?:delivery|box|house)|deliver(?:y)?(?:\s+it|\s+my\s+box)?|send\s+(?:my\s+|the\s+)?box|ship\s+(?:my\s+|the\s+)?box|relocat\w+)\s+to\s+(.+)$/i,
    /\b(?:update|change|set|switch)\s+(?:my\s+)?(?:delivery\s+)?(?:address|adress|addres)\s+to\s+(.+)$/i,
  ];
  for (const re of patterns) {
    const m = re.exec(text);
    if (!m) continue;
    const candidate = m[1]
      .replace(/^(?:the\s+)?(?:following\s+)?(?:address\s+)?(?:to\s+)?/i, "")
      .replace(/(?:[.!?,;]|\s)+\b(?:please|thanks|thank\s+you|cheers|asap|from\s+next\s+week|for\s+(?:my\s+)?(?:next|tuesday|thursday|saturday).*?)\s*[.!?]*$/i, "")
      .replace(/[.!?]+$/, "")
      .trim();
    if (candidate.length >= 5 && !/^(?:my\s+)?(?:new|other|updated)\s+address$/i.test(candidate)) {
      return candidate;
    }
  }
  return null;
}

function cleanMealName(raw) {
  return String(raw ?? "")
    .replace(/^(?:the|a|an|my)\s+/i, "")
    .replace(/\s*(?:please|thanks|thank\s+you|cheers|instead|anyway|regardless|asap|for\s+next\s+week|in\s+my\s+next\s+box|on\s+(?:tuesday|thursday|saturday)).*$/i, "")
    .replace(/^["'“”]+|["'“”]+$/g, "")
    .replace(/[.!?,;]+$/, "")
    .trim();
}

export function extractSwapMeal(rawText) {
  const text = normalizeText(rawText);
  const patterns = [
    /\b(?:swap|swp|swpa|switch|change|replace|substitute)\b[^.!?\n]{0,80}?\b(?:for|to|into|with)\s+["'“”]?([^.!?\n"“”]+?)["'“”]?$/i,
    /\b(?:swap|swp|swpa|switch|change|replace|substitute)\b[^.!?\n]{0,80}?\b(?:for|to|into|with)\s+["'“”]?([^.!?\n"“”,;]+)/i,
    /\b(?:prefer|want|have)\s+["'“”]?([^.!?\n"“”,;]+?)["'“”]?\s+instead\s+of\b/i,
    /\b(?:swap|swp|swpa)\s+to\s+["'“”]?([^.!?\n"“”,;]+)/i,
  ];
  for (const re of patterns) {
    const m = re.exec(text);
    if (!m) continue;
    const meal = cleanMealName(m[1]);
    if (meal.length >= 2 && !/^(?:something|anything|another|a\s+different)\s*(?:meal|dish|option)?$/i.test(meal)) {
      return meal;
    }
  }
  return null;
}

/**
 * Classifies untrusted customer message text into an intent and extracted parameters (SEC-1).
 * Incompatible multi-remedy requests return intent="conflicting".
 */
export function classifyTicketIntent(rawText) {
  const text = normalizeText(rawText);
  if (!text) return { intent: "unclear", requestedDay: null, address: null, swapMeal: null, isSingleBoxCancel: false };

  const requestedDay = extractRequestedDay(text);
  const isFoodSafety = FOOD_SAFETY_RE.test(text);
  const isLegalRisk = LEGAL_RISK_RE.test(text);
  const isChargeback = CHARGEBACK_RE.test(text);
  const isOutOfStock = OUT_OF_STOCK_RE.test(text);
  const isMissing = MISSING_ITEM_RE.test(text);
  const isSpoiled = SPOILED_ITEM_RE.test(text);
  const hasRefund = REFUND_RE.test(text);
  const hasCredit = CREDIT_RE.test(text);

  // "cancel this week's box" / "cancel Tuesday's box" is a single-box skip, not a full subscription cancellation.
  const isSingleBoxCancel = /\bcancel\s+(?:this|next|my)\s+(?:tuesday|thursday|saturday|upcoming|one)\s*(?:['’]?s)?\s*(?:box|delivery)\b/i.test(text);

  const matched = [];
  if (SKIP_RE.test(text)) matched.push("skip");
  if (PAUSE_RE.test(text)) matched.push("pause");
  if (CANCEL_RE.test(text) && !isSingleBoxCancel && !/\bcancel\s+(?:the|my)\s+(?:swap|pause|skip|refund|request|change)\b/i.test(text)) {
    matched.push("cancel");
  }
  if (ADDRESS_RE.test(text)) matched.push("address_change");
  if (SWAP_RE.test(text)) matched.push("swap");

  if (isFoodSafety || isLegalRisk || isChargeback) {
    const riskCategory = isChargeback && !isFoodSafety && !isLegalRisk
      ? "chargeback"
      : (isFoodSafety ? "food_safety" : "legal");
    return { intent: "high_risk", riskCategory, matched, requestedDay, address: null, swapMeal: null };
  }
  if (matched.length > 1) {
    return { intent: "conflicting", matched, requestedDay, address: null, swapMeal: null };
  }
  if (matched.length === 1 && (isMissing || isSpoiled || hasRefund || hasCredit)) {
    // Asking for both a subscription mutation and a refund/complaint remedy is conflicting.
    return { intent: "conflicting", matched: [...matched, isMissing ? "missing_item" : isSpoiled ? "spoiled_item" : "refund"], requestedDay, address: null, swapMeal: null };
  }
  if (matched.length === 1) {
    const intent = matched[0];
    return {
      intent,
      matched,
      requestedDay,
      address: intent === "address_change" ? extractAddress(text) : null,
      swapMeal: intent === "swap" ? extractSwapMeal(text) : null,
      rawText: text,
    };
  }
  if (isMissing && isSpoiled) {
    return { intent: "conflicting", matched: ["missing_item", "spoiled_item"], requestedDay, address: null, swapMeal: null };
  }
  if (isOutOfStock && !isMissing && !isSpoiled) {
    return { intent: "out_of_stock", matched: ["out_of_stock"], requestedDay, address: null, swapMeal: null };
  }
  // Spoiled complaints always route to store credit (WF-5, BR-5, BR-6), even if customer asks for refund/cash.
  if (isSpoiled) return { intent: "spoiled_item", matched: ["spoiled_item"], requestedDay, address: null, swapMeal: null };
  if (isMissing) return { intent: "missing_item", matched: ["missing_item"], requestedDay, address: null, swapMeal: null };
  if (hasRefund && hasCredit) {
    return { intent: "conflicting", matched: ["refund", "credit"], requestedDay, address: null, swapMeal: null };
  }
  if (hasCredit) return { intent: "credit_request", matched: ["credit_request"], requestedDay, address: null, swapMeal: null };
  if (hasRefund) return { intent: "refund_request", matched: ["refund_request"], requestedDay, address: null, swapMeal: null };
  return { intent: "unclear", matched: [], requestedDay, address: null, swapMeal: null };
}
