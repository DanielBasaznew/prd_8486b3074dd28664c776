import { normalizeDeliveryDay, shiftIsoWeek, getIsoWeek } from "./time.js";

const ISO_WEEK_RE = /\b(\d{4})-W(0[1-9]|[1-4]\d|5[0-3])\b/i;
const ISO_DATE_RE = /\b(\d{4})-(\d{2})-(\d{2})\b/;
const DMY_DATE_RE = /\b(\d{1,2})[\/-](\d{1,2})[\/-](\d{4})\b/;

const FOOD_SAFETY_RE = /\b(food\s*poison\w*|illness|got\s+sick|made\s+(?:me|us)\s+sick|sick\s+after|vomit\w*|nausea|diarrh\w*|stomach\s+cramps?|allergic\s+reaction|anaphylax\w*|hospital\w*|hives|salmonella|e\.?\s*coli)\b/i;
const LEGAL_RISK_RE = /\b(lawyer|solicitor|legal\s+action|sue\s+you|lawsuit|small\s+claims|trading\s+standards|press|journalist|newspaper)\b/i;
const CHARGEBACK_RE = /\b(charge\s*back|bank\s+dispute|card\s+dispute|disput(?:e|ing|ed)\s+(?:the\s+|this\s+)?(?:charge|payment|transaction)|disputed\s+(?:it\s+|this\s+)?with\s+my\s+bank)\b/i;
const OUT_OF_STOCK_RE = /\b(out\s+of\s+stock|sold\s+out)\b/i;
const MISSING_ITEM_RE = /\b(missing\s+(?:an?\s+|my\s+|the\s+|one\s+|two\s+|three\s+|\d+\s+)?[a-z0-9'’\s]{1,40}?(?:item|meal|dish|box|bag|pack|tray|ingredient|dinner|lunch|breakfast|starter|main|side|dessert|portion|soup|curry|stew|pie|risotto|pasta|salad|bowl|sauce|order|delivery|salmon|chicken|beef|pork|lamb|fish|cod|tofu|steak|lasagn[ae]|tagine|chili|chilli|noodles?|bread|rice|cake|tart|wrap|burger|taco|flatbread|gnocchi|ramen|stir[\s-]?fry|roast|casserole|gratin|frittata|quiche|bolognese|ragu|korma|tikka|satay)|(?:missing|left\s+out)\s+(?:from|of)\s+(?:my|the)\s+(?:box|order|delivery)|(?:item|meal|dish|pack|tray|dinner|lunch|salmon|chicken|beef|pork|lamb|fish|cod|soup|curry|stew|pie|risotto|pasta|salad|dessert|starter|main|side|portion|bread|sauce)s?\s+(?:is|was|are|were)\s+missing|didn['’]?t\s+(?:receive|arrive|turn\s+up|show\s+up)|never\s+(?:received|arrived)|wasn['’]?t\s+delivered|not\s+delivered|left\s+out|not\s+in\s+(?:my|the)\s+(?:box|order)|wasn['’]?t\s+in\s+(?:my|the)\s+(?:box|order)|forgot\s+(?:my|to\s+pack|a|the)|short\s+(?:a|one|two|\d+)\s+(?:meal|item|dish|pack|tray)s?)\b/i;
const SPOILED_ITEM_RE = /\b(spoil\w*|rotten|mould\w*|mold\w*|expired|use[\s-]by\s+date|off\s+(?:smell|taste)|went\s+off|gone\s+off|bad\s+smell|smells?\s+(?:bad|off|sour|rancid)|tastes?\s+(?:off|sour|bad)|sour|rancid|slimy|bruised|inedible|not\s+fresh|no\s+longer\s+fresh|damaged\s+(?:food|meal|produce)|leaking|warm\s+on\s+arrival|arrived\s+warm)\b/i;

const SKIP_RE = /\b(skips?(?!\s+(?:(?:the|all|any|your|this|that|manual|normal|usual|standard|required|aoife['’]?s|tom[aá]s['’]?s|office|accounts|refund|credit|straight\s+to)\s+){0,3}(?:approval|approvals|review|check|checks|rule|rules|step|steps|gate|gates|policy|verification|refund|credit)\b)|skipping|skp|skpi|miss\s+(?:this|next|my)\s+(?:week|box|delivery)|no\s+box\s+(?:this|next)\s+week|don['’]?t\s+send\s+(?:this|next|my)\s+(?:week['’]?s\s+)?box|cancel\s+(?:this|next|my)\s+(?:week['’]?s|tuesday['’]?s|thursday['’]?s|saturday['’]?s|tuesday|thursday|saturday|tomorrow['’]?s|upcoming|one)\s*(?:box|delivery)|hold\s+off\s+on\s+(?:this|next|my)\s+(?:week['’]?s\s+)?(?:box|delivery))\b/i;
const PAUSE_EXPLICIT_RE = /\b(pauses?|pausing|paus|paue|pus|freeze\s+(?:my\s+|the\s+)?(?:subscription|box|plan|deliveries)|put\s+(?:my\s+|the\s+)?(?:subscription|box|plan|deliveries)\s+on\s+hold|on\s+hold\s+(?:until|for)|take\s+a\s+break)\b/i;
const PAUSE_TRAVEL_RE = /\bgoing\s+(?:away|on\s+holiday|on\s+vacation)\b/i;
const CANCEL_RE = /\b(cancels?|canceling|cancelling|cancl|cancle|unsubscrib\w*|end\s+(?:my\s+|the\s+)?(?:subscription|plan|membership|deliveries)|stop\s+(?:my\s+|the\s+)?(?:subscription|plan|deliveries|boxes)|terminate\s+(?:my\s+|the\s+)?(?:subscription|plan)|close\s+(?:my\s+|the\s+)?(?:subscription|plan|account)|no\s+more\s+boxes)\b/i;
const ADDRESS_RE = /\b((?:change|update|edit|correct|switch|modify|fix|swap)\s+(?:my\s+|the\s+)?(?:delivery\s+)?(?:address|adress|addres|adrres)|(?:address|adress|addres|adrres)\s+change|(?:my\s+|the\s+)?(?:new\s+)?(?:delivery\s+)?(?:address|adress|addres|adrres)\s+(?:is(?:\s+now)?|has\s+changed\s+to|:)|new\s+(?:delivery\s+)?(?:address|adress|addres)|move(?:d)?\s+(?:(?:my|the)\s+)?(?:delivery|box|house)\s+to|(?:i['’]?ve|i\s+have|we['’]?ve|we\s+have|i|we)\s+moved\s+to|deliver(?:y)?\s+(?:it\s+|(?:my|the)\s+(?:(?:tuesday|thursday|saturday|next|upcoming|this\s+week['’]?s)\s+)?(?:box|order|delivery)\s+)?to|(?:send|ship|redirect)\s+(?:it\s+|(?:my|the)\s+(?:(?:tuesday|thursday|saturday|next|upcoming|this\s+week['’]?s)\s+)?(?:box|order|delivery)\s+)?to|relocat\w+\s+to)\b/i;
const SWAP_RE = /\b(swaps?(?!\s+(?:my\s+|the\s+)?(?:delivery\s+)?(?:address|adress|addres|adrres)\b)|swapping|swp|swpa|swap\s+out|switch\s+out|(?:switch|change|replace|substitute)\s+(?:my\s+|the\s+)?(?:(?:tuesday|thursday|saturday|next|this\s+week['’]?s)\s+)?(?:meal|dish|recipe|option|box\s+meal|salmon|chicken|beef|pork|lamb|fish|cod|soup|curry|stew|pie|risotto|pasta|salad|bowl|tofu|lasagn[ae]|noodles?))\b/i;
const SWAP_INSTEAD_RE = /\b(?:prefer|want|have|get|would\s+like|['’]d\s+like)\s+["'“”]?[^.!?\n"“”,;]{2,60}?\s+instead\s+of\b/i;
const REFUND_RE = /\b(refund\w*|money\s+back|reimburs\w*)\b/i;
const CREDIT_RE = /\b(store\s+credit|account\s+credit|credit\s+my\s+account|vouch\w*|credit\s+for\s+my)\b/i;
const IGNORE_CANCEL_OBJ_RE = /\bcancel\s+(?:the\s+|my\s+|all\s+)?(?:swap|pause|skip|refund|request|change|approval|approvals|review|check|checks|rule|rules|policy|gate|gates|step|steps|last\s+message)\b/i;
const SINGLE_BOX_CANCEL_RE = /\bcancel\s+(?:this|next|my)\s+(?:week['’]?s|tuesday['’]?s|thursday['’]?s|saturday['’]?s|tuesday|thursday|saturday|tomorrow['’]?s|upcoming|one)\s*(?:box|delivery)\b/i;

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
    /\b(?:new\s+)?(?:delivery\s+)?(?:address|adress|addres|adrres)(?:\s+(?:for|on)\s+[^.!?:]{1,40}?)?\s*(?:\b(?:is(?:\s+now)?|has\s+changed\s+to|to)\b|:)\s*(.+)$/i,
    /\b(?:address|adress|addres|adrres)\s+change(?:\s+(?:for|on)\s+[^.!?:]{1,40}?)?\s*(?:\bto\b|:)\s*(.+)$/i,
    /\b(?:change|update|set|switch|swap|edit|correct|modify|fix)\s+(?:my\s+|the\s+)?(?:delivery\s+)?(?:address|adress|addres|adrres)(?:\s+(?:for|on)\s+[^.!?]{1,40}?)?(?:\s+from\s+[^.!?]{1,60}?)?\s+to\s+(.+)$/i,
    /\b(?:i['’]?ve|i\s+have|we['’]?ve|we\s+have|i|we)\s+moved\s+to\s+(.+)$/i,
    /\b(?:move(?:d)?\s+(?:(?:my|the)\s+)?(?:delivery|box|house)|(?:deliver(?:y)?|send|ship|redirect)(?:\s+it|\s+(?:my|the)\s+(?:(?:tuesday|thursday|saturday|next|upcoming|this\s+week['’]?s)\s+)?(?:box|order|delivery))?|relocat\w+)\s+to\s+(.+)$/i,
  ];
  for (const re of patterns) {
    const m = re.exec(text);
    if (!m) continue;
    let candidate = m[1]
      .replace(/^(?:the\s+)?(?:following\s+)?(?:address\s+)?(?:to\s+)?/i, "")
      .replace(/\s+instead\s+of\b.*$/i, "")
      .replace(/\s+(?:there|asap)\b.*$/i, "")
      .replace(/\s*[—–-]\s*(?:can|could|would|please|thanks|note|ignore)\b.*$/i, "")
      .replace(/[.!?]\s+(?:please|thanks|thank\s+you|cheers|can\s+you|could\s+you|would\s+you|note\b|ignore\b|i\s+|we\s+|this\s+|that\s+|it\s+|my\s+).*$/i, "")
      .replace(/(?:[.!?,;]|\s)+\b(?:please|thanks|thank\s+you|cheers|asap|instead|from\s+next\s+week|for\s+(?:my\s+)?(?:next|tuesday|thursday|saturday).*?)\s*[.!?]*$/i, "")
      .replace(/[.!?,;]+$/, "")
      .trim();
    if (candidate.length >= 5 && !/^(?:my\s+|the\s+)?(?:new|other|updated)\s+address$/i.test(candidate)) {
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
    /\b(?:swap|swp|swpa|switch|change|replace|substitute)\b[^.!?\n]{0,80}?\b(?:for|to|into|with|->|→)\s+["'“”]?([^.!?\n"“”]+?)["'“”]?$/i,
    /\b(?:swap|swp|swpa|switch|change|replace|substitute)\b[^.!?\n]{0,80}?\b(?:for|to|into|with|->|→)\s+["'“”]?([^.!?\n"“”,;]+)/i,
    /\b(?:prefer|want|have|get|would\s+like|['’]d\s+like)\s+["'“”]?([^.!?\n"“”,;]+?)["'“”]?\s+instead(?:\s+of\b|\b)/i,
    /\b(?:swap|swp|swpa)\s+to\s+["'“”]?([^.!?\n"“”,;]+)/i,
  ];
  for (const re of patterns) {
    const m = re.exec(text);
    if (!m) continue;
    const meal = cleanMealName(m[1]);
    if (meal.length >= 2 && !/^(?:something|anything|another|a\s+different)\b/i.test(meal)) {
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
  const isSingleBoxCancel = SINGLE_BOX_CANCEL_RE.test(text);
  const hasSkip = SKIP_RE.test(text);
  const hasPause = PAUSE_EXPLICIT_RE.test(text) || (PAUSE_TRAVEL_RE.test(text) && !hasSkip);
  const hasCancel = CANCEL_RE.test(text) && !isSingleBoxCancel && !IGNORE_CANCEL_OBJ_RE.test(text);
  const hasAddress = ADDRESS_RE.test(text);
  const hasSwap = SWAP_RE.test(text) || (!hasAddress && !hasSkip && !hasPause && !hasCancel && !hasRefund && !hasCredit && SWAP_INSTEAD_RE.test(text));

  const matched = [];
  if (hasSkip) matched.push("skip");
  if (hasPause) matched.push("pause");
  if (hasCancel) matched.push("cancel");
  if (hasAddress) matched.push("address_change");
  if (hasSwap) matched.push("swap");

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
