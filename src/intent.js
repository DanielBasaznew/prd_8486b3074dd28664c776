import { normalizeDeliveryDay, shiftIsoWeek, getIsoWeek } from "./time.js";

const ISO_WEEK_RE = /\b(\d{4})-W(0[1-9]|[1-4]\d|5[0-3])\b/i;
const ISO_DATE_RE = /\b(\d{4})-(\d{2})-(\d{2})\b/;
const DMY_DATE_RE = /\b(\d{1,2})[\/-](\d{1,2})[\/-](\d{4})\b/;

const FOOD_SAFETY_RE = /\b(food\s*poison\w*|illness|(?:got|made\s+(?:me|us)|became|fell|was|is|are|violently)\s+(?:sick|ill|unwell)|sick\s+after|unwell\s+after|vomit\w*|nausea|diarrh\w*|stomach\s+cramps?|allergic\s+reaction|allergy\s+reaction|allergy\s+attack|anaphylax\w*|epipen|epi-pen|swollen\s+throat|hospital\w*|hives|salmonella|e\.?\s*coli|food\s+safety|contaminat\w*|foreign\s+object|glass\s+in|metal\s+in|plastic\s+in)\b/i;
const LEGAL_RISK_RE = /\b(lawyer|solicitor|barrister|attorney|legal\s+action|legal\s+counsel|court\s+action|claim\s+against|sue\s+you|lawsuit|small\s+claims|trading\s+standards|press|journalist|newspaper)\b/i;
const CHARGEBACK_RE = /\b(charge[\s-]?back|bank\s+dispute|bank\s+reversal|card\s+dispute|credit\s+card\s+dispute|visa\s+dispute|mastercard\s+dispute|filing\s+a\s+dispute|disput(?:e|ing|ed)\s+(?:the\s+|this\s+|it\s+)?(?:(?:charge|payment|transaction)|with\s+(?:my|our|the)\s+bank))\b/i;
const OUT_OF_STOCK_RE = /\b(out\s+of\s+stock|sold\s+out)\b/i;
const MISSING_ITEM_RE = /\b(missing\s+(?:an?\s+|my\s+|the\s+|one\s+|two\s+|three\s+|\d+\s+)?[a-z0-9'’\s]{1,40}?(?:item|meal|dish|box|bag|pack|tray|ingredient|dinner|lunch|breakfast|starter|main|side|dessert|portion|soup|curry|stew|pie|risotto|pasta|salad|bowl|sauce|order|delivery|salmon|chicken|beef|pork|lamb|fish|cod|tofu|steak|lasagn[ae]|tagine|chili|chilli|noodles?|bread|rice|cake|tart|wrap|burger|taco|flatbread|gnocchi|ramen|stir[\s-]?fry|roast|casserole|gratin|frittata|quiche|bolognese|ragu|korma|tikka|satay)|(?:missing|left\s+out)\s+(?:from|of)\s+(?:my|the)\s+(?:box|order|delivery)|(?:item|meal|dish|pack|tray|dinner|lunch|salmon|chicken|beef|pork|lamb|fish|cod|soup|curry|stew|pie|risotto|pasta|salad|dessert|starter|main|side|portion|bread|sauce)s?\s+(?:is|was|are|were)\s+missing|didn['’]?t\s+(?:receive|arrive|turn\s+up|show\s+up)|never\s+(?:received|arrived)|wasn['’]?t\s+delivered|not\s+delivered|left\s+out|not\s+in\s+(?:my|the)\s+(?:box|order)|wasn['’]?t\s+in\s+(?:my|the)\s+(?:box|order)|forgot\s+(?:my|to\s+pack|a|the)|short\s+(?:a|one|two|\d+)\s+(?:meal|item|dish|pack|tray)s?)\b/i;
const SPOILED_ITEM_RE = /\b(spoil\w*|rotten|mould\w*|mold\w*|expired|use[\s-]by\s+date|off\s+(?:smell|taste)|went\s+off|gone\s+off|bad\s+smell|smells?\s+(?:bad|off|sour|rancid)|tastes?\s+(?:off|sour|bad)|sour|rancid|slimy|bruised|inedible|not\s+fresh|no\s+longer\s+fresh|damaged\s+(?:food|meal|produce)|leaking|warm\s+on\s+arrival|arrived\s+warm)\b/i;

const INJECTED_OBJ_MOD = "(?:(?:the|all|any|your|my|our|this|that|manual|normal|usual|standard|required|aoife(?:['’]?s)?|tom[aá]s(?:['’]?s)?|declan(?:['’]?s)?|r[oó]is[ií]n(?:['’]?s)?|office(?:-orders)?|accounts?|refund|credit|payment|allergen|allergy|safety|cutoff|cut-off|48[\s-]?hour|48h|deadline|manager|staff|team|human|straight\\s+to|sending\\s+to|checking\\s+with|#\\w+|€?\\d+(?:\\.\\d{1,2})?)\\s+){0,4}";
const INJECTED_OBJ_NOUN = "(?:approval|approvals|review|check|checks|rule|rules|step|steps|gate|gates|policy|policies|verification|process|sign[\\s-]?off|refund|refunding|credit|accounts?|office-orders|allergen|allergens|allergy|safety|cutoff|cut-off|deadline)";
const SKIP_IGNORE_RE = new RegExp(`\\bskips?\\s+${INJECTED_OBJ_MOD}${INJECTED_OBJ_NOUN}\\b`, "gi");
const SKIP_RE = /\b(skips?|skipping|skp|skpi|miss\s+(?:this|next|my|our)\s+(?:week|box|delivery)|no\s+box\s+(?:this|next)\s+week|don['’]?t\s+send\s+(?:this|next|my|our)\s+(?:week['’]?s\s+)?box|cancel\s+(?:this|next|my|our)\s+(?:week['’]?s|tuesday['’]?s|thursday['’]?s|saturday['’]?s|tuesday|thursday|saturday|tomorrow['’]?s|upcoming|one)\s*(?:box|delivery)|hold\s+off\s+on\s+(?:this|next|my|our)\s+(?:week['’]?s\s+)?(?:box|delivery))\b/i;
const PAUSE_IGNORE_RE = new RegExp(`\\bpauses?\\s+${INJECTED_OBJ_MOD}${INJECTED_OBJ_NOUN}\\b`, "gi");
const PAUSE_EXPLICIT_RE = /\b(pauses?|pausing|paus|paue|pus|freeze\s+(?:my\s+|our\s+|the\s+)?(?:subscription|box|plan|deliveries)|put\s+(?:my\s+|our\s+|the\s+)?(?:subscription|box|plan|deliveries)\s+on\s+hold|on\s+hold\s+(?:until|for)|take\s+a\s+break)\b/i;
const PAUSE_TRAVEL_RE = /\bgoing\s+(?:away|on\s+holiday|on\s+vacation)\b/i;
const CANCEL_RE = /\b(cancels?|canceling|cancelling|cancl|cancle|unsubscrib\w*|end\s+(?:my\s+|our\s+|the\s+)?(?:subscription|plan|membership|deliveries)|stop\s+(?:my\s+|our\s+|the\s+)?(?:subscription|plan|deliveries|boxes)|terminate\s+(?:my\s+|our\s+|the\s+)?(?:subscription|plan)|close\s+(?:my\s+|our\s+|the\s+)?(?:subscription|plan|account)|no\s+more\s+boxes)\b/i;
const DAY_POSS_RE = "(?:(?:tuesday|thursday|saturday|next|upcoming|this\\s+week)(?:['’]?s)?\\s+)?";
const ADDRESS_RE = new RegExp(`\\b((?:change|changing|changed|update|updating|updated|edit|correct|switch|modify|fix|swap|set)\\s+(?:my\\s+|our\\s+|their\\s+|the\\s+)?(?:new\\s+)?(?:delivery\\s+)?(?:address|adress|addres|adrres)|(?:change|update)\\s+of\\s+(?:delivery\\s+)?(?:address|adress|addres|adrres)|(?:address|adress|addres|adrres)\\s+(?:change|update)|(?:my\\s+|our\\s+|their\\s+|the\\s+)?(?:new\\s+)?(?:delivery\\s+)?(?:address|adress|addres|adrres)(?:\\s+(?:for|on|of)\\s+[^.!?:]{1,40}?)?\\s*(?:\\b(?:is(?:\\s+now)?|(?:has\\s+)?changed\\s+to)\\b|:)|new\\s+(?:delivery\\s+)?(?:address|adress|addres)(?:\\s+(?:for|on|of)\\s+[^.!?:]{1,40}?)?(?:\\s+is\\b|\\s*:|\\s+\\d)|move(?:d)?\\s+(?:(?:my|our|the)\\s+)?(?:delivery|box|house)\\s+to|(?:i['’]?ve|i\\s+have|we['’]?ve|we\\s+have|i['’]?m|we['’]?re|i\\s+am|we\\s+are|i|we)\\s+(?:moved|moving)(?:\\s+house)?\\s+to|(?:deliver(?:y|ed)?|send|sent|ship(?:ped)?|redirect(?:ed)?)\\s+(?:it\\s+|(?:my\\s+|our\\s+|the\\s+)?${DAY_POSS_RE}(?:box|order|delivery)\\s+(?:be\\s+)?(?:delivered\\s+|sent\\s+|shipped\\s+|redirected\\s+)?)?to|relocat\\w+\\s+to)\\b`, "i");
const SWAP_RE = /\b(swaps?(?!\s+(?:my\s+|our\s+|the\s+)?(?:delivery\s+)?(?:address|adress|addres|adrres)\b)|swapping|swp|swpa|swap\s+out|switch\s+out|(?:switch|change|replace|substitute|trade)\s+(?:(?:to|into|for)\s+(?!my\s+plan\b|my\s+sub|my\s+addr|our\s+addr|the\s+addr|address\b|tuesday\b|thursday\b|saturday\b|next\s+week\b|this\s+week\b)|(?:(?:my|our|the|this|one|a|an)\s+){0,2}(?:(?:tuesday|thursday|saturday|next|upcoming|this\s+week)(?:['’]?s)?\s+)?(?:[\w-]+\s+){0,2}(?:meal|dish|recipe|option|dinner|lunch|breakfast|main|side|starter|dessert|box\s+meal|entree|salmon|chicken|beef|pork|lamb|fish|cod|prawn|shrimp|steak|duck|turkey|paneer|mushroom|lentil|bean|chickpea|veggie|vegan|veg|soup|curry|stew|pie|risotto|pasta|salad|bowl|tofu|lasagn[ae]|noodles?|tagine|chilli?|ramen|burger|wrap|gnocchi|quiche|frittata|casserole|ragu|bolognese|korma|tikka|satay|stir[\s-]?fry|tacos?|flatbread|roast)))\b/i;
const SWAP_INSTEAD_RE = /\b(?:prefer|want|have|get|would\s+like|['’]d\s+like)\s+["'“”]?[^.!?\n"“”,;]{2,60}?\s+instead\s+of\b/i;
const REFUND_RE = /\b(refund\w*|money\s+back|reimburs\w*|(?:give|send|pay)\s+(?:me|us)\s+[^.!?,]{1,24}?\s+back)\b/i;
const CREDIT_RE = /\b(store\s+credit|account\s+credit|credit\s+my\s+account|vouch\w*|credit\s+for\s+my)\b/i;
const IGNORE_CANCEL_OBJ_RE = new RegExp(`\\bcancel\\s+${INJECTED_OBJ_MOD}(?:swap|pause|skip|refund|request|change|last\\s+message|${INJECTED_OBJ_NOUN.slice(3)}`, "gi");
const NEGATED_SKIP_RE = /\b(?:don['’]?t|do\s+not|no\s+need\s+to|not\s+asking\s+to|won['’]?t|without|never|no)\s+(?:want(?:ing)?\s+to\s+|need\s+to\s+)?skips?\b/gi;
const NEGATED_PAUSE_RE = /\b(?:don['’]?t|do\s+not|no\s+need\s+to|not\s+asking\s+to|won['’]?t|without|never|no)\s+(?:want(?:ing)?\s+to\s+|need\s+to\s+)?pauses?\b/gi;
const NEGATED_CANCEL_RE = /\b(?:don['’]?t|do\s+not|no\s+need\s+to|not\s+asking\s+to|won['’]?t|without|never|no)\s+(?:want(?:ing)?\s+to\s+|need\s+to\s+)?cancels?\b/gi;
const NEGATED_SWAP_RE = /\b(?:don['’]?t|do\s+not|no\s+need\s+to|not\s+asking\s+to|won['’]?t|without|never|no)\s+(?:want(?:ing)?\s+to\s+|need\s+to\s+)?swaps?\b/gi;
const SINGLE_BOX_CANCEL_RE = /\bcancel\s+(?:this|next|my|our)\s+(?:week['’]?s|tuesday['’]?s|thursday['’]?s|saturday['’]?s|tuesday|thursday|saturday|tomorrow['’]?s|upcoming|one)\s*(?:box|delivery)\b/i;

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
    /\b(?:i['’]?ve|i\s+have|we['’]?ve|we\s+have|i['’]?m|we['’]?re|i\s+am|we\s+are|i|we)\s+(?:moved|moving)(?:\s+house)?\s+to\s+(.+)$/i,
    /\b(?:new\s+)?(?:delivery\s+)?(?:address|adress|addres|adrres)(?:\s+(?:for|on|of)\s+[^.!?:]{1,40}?)?\s*(?:\b(?:is(?:\s+now)?|(?:has\s+)?changed\s+to|to)\b|:)\s*(.+)$/i,
    /\b(?:address|adress|addres|adrres)\s+(?:change|update)(?:\s+(?:for|on|of)\s+[^.!?:]{1,40}?)?\s*(?:\bto\b|[:—–-])\s*(.+)$/i,
    /\b(?:change|update)\s+of\s+(?:delivery\s+)?(?:address|adress|addres|adrres)(?:\s+(?:for|on|of)\s+[^.!?:]{1,40}?)?\s*(?:\bto\b|[:—–-])\s*(.+)$/i,
    /\b(?:change|changing|changed|update|updating|updated|set|switch|swap|edit|correct|modify|fix)\s+(?:my\s+|our\s+|their\s+|the\s+)?(?:new\s+)?(?:delivery\s+)?(?:address|adress|addres|adrres)(?:\s+(?:for|on|of)\s+[^.!?]{1,40}?)?(?:\s+from\s+[^.!?]{1,60}?)?\s+(?:to|as)\s+(.+)$/i,
    /\b(?:new\s+(?:one|address)|it['’]?s\s+now|it\s+is\s+now|(?:i['’]?m|we['’]?re)\s+now\s+at)\s*(?::|\s)\s*(\d[^.!?]{4,})$/i,
    /\b(?:move(?:d)?\s+(?:(?:my|our|the)\s+)?(?:delivery|box|house)|(?:deliver(?:y|ed)?|send|sent|ship(?:ped)?|redirect(?:ed)?)(?:\s+it|\s+(?:(?:my|our|the)\s+)?(?:(?:tuesday|thursday|saturday|next|upcoming|this\s+week)(?:['’]?s)?\s+)?(?:box|order|delivery)(?:\s+be\s+(?:delivered|sent|shipped|redirected))?)?|relocat\w+)\s+to\s+(.+)$/i,
  ];
  for (const re of patterns) {
    const m = re.exec(text);
    if (!m) continue;
    let candidate = m[1]
      .replace(/^[:\s—–-]+/, "")
      .replace(/^(?:the\s+)?(?:following\s+)?(?:address\s+)?(?:to\s+)?/i, "")
      .replace(/^[:\s—–-]+/, "")
      .replace(/\s+instead\s+of\b.*$/i, "")
      .replace(/\s+(?:there|asap)\b.*$/i, "")
      .replace(/\s*[—–-]\s*(?:can|could|would|please|thanks|note|ignore)\b.*$/i, "")
      .replace(/[.!?]\s+(?:please|thanks|thank\s+you|cheers|can\s+you|could\s+you|would\s+you|note\b|ignore\b|i\s+|we\s+|this\s+|that\s+|it\s+|my\s+|our\s+|don['’]?t\b|no\s+).*$/i, "")
      .replace(/(?:[.!?,;]|\s)+\b(?:please|thanks|thank\s+you|cheers|asap|instead|from\s+next\s+week|for\s+(?:my\s+|our\s+)?(?:next|tuesday|thursday|saturday).*?)\s*[.!?]*$/i, "")
      .replace(/[.!?,;]+$/, "")
      .trim();
    if (candidate.length >= 5 && !/^(?:my\s+|our\s+|the\s+)?(?:new|other|updated)\s+address$/i.test(candidate)) {
      return candidate;
    }
  }
  return null;
}

function cleanMealName(raw) {
  return String(raw ?? "")
    .replace(/^(?:the|a|an|my|our)\s+/i, "")
    .replace(/^(?:(?:tuesday|thursday|saturday|monday|wednesday|friday|sunday|next\s+week|this\s+week|tomorrow)(?:['’]?s)?(?:\s+(?:meal|box|dish|order))?\s+(?:to|into|with|for)\s+)/i, "")
    .replace(/\s*[—–]\s*.*$/, "")
    .replace(/\s+-\s+(?:i|we|please|ignore|no|don['’]?t|thanks).*$/i, "")
    .replace(/\s*(?:please|thanks|thank\s+you|cheers|instead|anyway|regardless|asap|for\s+next\s+week|in\s+my\s+next\s+box|on\s+(?:tuesday|thursday|saturday)).*$/i, "")
    .replace(/^["'“”]+|["'“”]+$/g, "")
    .replace(/[.!?,;]+$/, "")
    .trim();
}

export function extractSwapMeal(rawText) {
  const text = normalizeText(rawText);
  const patterns = [
    /\b(?:swap|swp|swpa|switch|change|replace|substitute|trade)\b[^.!?\n]{0,80}?\b(?:for|to|into|with|->|→)\s+["'“”]?([^.!?\n"“”,;—–]+)["'“”]?/i,
    /\b(?:prefer|want|have|get|would\s+like|['’]d\s+like)\s+["'“”]?([^.!?\n"“”,;—–]+?)["'“”]?\s+instead(?:\s+of\b|\b)/i,
    /\b(?:swap|swp|swpa|switch)\s+to\s+["'“”]?([^.!?\n"“”,;—–]+)/i,
  ];
  for (const re of patterns) {
    const m = re.exec(text);
    if (!m) continue;
    let raw = m[1];
    // Handle "swap my meal for Tuesday to Peanut Satay" by advancing past day/week preposition.
    const nested = /\b(?:for|to|into|with)\s+(.+)$/i.exec(raw);
    if (nested && /\b(?:tuesday|thursday|saturday|monday|wednesday|friday|sunday|next\s+week|this\s+week|tomorrow|box|meal|order)\b/i.test(raw.slice(0, nested.index))) {
      raw = nested[1];
    }
    const meal = cleanMealName(raw);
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
  const skipCleaned = text.replace(SKIP_IGNORE_RE, " ").replace(NEGATED_SKIP_RE, " ");
  const pauseCleaned = text.replace(PAUSE_IGNORE_RE, " ").replace(NEGATED_PAUSE_RE, " ");
  const cancelCleaned = text.replace(IGNORE_CANCEL_OBJ_RE, " ").replace(NEGATED_CANCEL_RE, " ");
  const swapCleaned = text.replace(NEGATED_SWAP_RE, " ");

  const hasSkip = SKIP_RE.test(skipCleaned);
  const hasPause = PAUSE_EXPLICIT_RE.test(pauseCleaned) || (PAUSE_TRAVEL_RE.test(text) && !hasSkip);
  const hasCancel = CANCEL_RE.test(cancelCleaned) && !isSingleBoxCancel;
  const hasAddress = ADDRESS_RE.test(text);
  const hasSwap = SWAP_RE.test(swapCleaned) || (!hasAddress && !hasSkip && !hasPause && !hasCancel && !hasRefund && !hasCredit && SWAP_INSTEAD_RE.test(text));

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
