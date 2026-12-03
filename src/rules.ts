// Business rules shared by the API and the tests. No Cloudflare imports here.

/**
 * Access to a project, given per member by the administrator (the administrator has 2 everywhere):
 * 0 none; 1 records entries in their own cash box of that project and sees their own; 2 also manages the project's
 * general cash box: records entries in it, confirms deposits, hands out cash and sees every box and entry of the project.
 */
export const ACCESS = {none: 0, own: 1, all: 2} as const;
export const validAccess = (value: unknown): value is 0 | 1 | 2 => value === 0 || value === 1 || value === 2;

export const ENTRY_KINDS = ["expense", "income"] as const;
export type EntryKind = typeof ENTRY_KINDS[number];

/** How the money moved. */
export const PAYMENTS: Record<string, string> = {
  cash: "Espèces",
  flooz: "Flooz",
  tmoney: "T-Money",
  bank: "Banque / virement",
  cheque: "Chèque",
  other: "Autre",
};

/** Largest amount accepted, in FCFA: a typing error with too many zeros is refused rather than stored. */
export const AMOUNT_MAX = 1_000_000_000;
export const LABEL_MAX = 120;
export const PROJECT_MAX = 80;
export const NOTE_MAX = 1000;
export const CATEGORY_NAME_MAX = 60;
export const PROJECT_NAME_MAX = 60;
/** Receipts are photos or PDF, at most 15 MB (photos are shrunk by the page before sending). */
export const RECEIPT_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "application/pdf"]);
export const RECEIPT_MAX_BYTES = 15 * 1024 * 1024;

export const PASSWORD_MIN = 10;
export const PASSWORD_MAX = 128;
export const COLORS = ["#0f7a55", "#7b68ee", "#ec4899", "#ef4444", "#f97316", "#f59e0b", "#14b8a6", "#06b6d4", "#3b82f6", "#64748b"];

export type EntryInput = {
  kind: EntryKind; date: string; amount: number; categoryId: number; project: string; general: boolean; quoteId: number | null;
  payment: string; label: string; note: string; receiptId: string | null; receiptName: string | null;
};

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
/** Trims a text, removes control characters (keeps line breaks) and cuts it to size. */
export const clean = (value: unknown, max: number) => typeof value === "string" ? value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").trim().slice(0, max) : "";
export const positiveId = (value: unknown) => {
  const n = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  return typeof n === "number" && Number.isSafeInteger(n) && n > 0 ? n : null;
};
export const isEntryKind = (value: unknown): value is EntryKind => ENTRY_KINDS.includes(value as EntryKind);
export const validUuid = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);

/* ---------- accounts ---------- */

export const normalizeUsername = (value: unknown) => typeof value === "string" ? value.trim().toLowerCase() : "";
/** 3 to 32 lowercase letters, digits, dots, dashes or underscores, e.g. « komla.a ». */
export const validUsername = (value: string) => /^[a-z0-9][a-z0-9._-]{2,31}$/.test(value);
export const validColor = (value: unknown): value is string => typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value);

/** Returns an error message in French, or null when the password is acceptable. */
export function passwordProblem(password: unknown) {
  if (typeof password !== "string" || password.length < PASSWORD_MIN) return `Le mot de passe doit contenir au moins ${PASSWORD_MIN} caractères.`;
  if (password.length > PASSWORD_MAX) return `Le mot de passe ne peut pas dépasser ${PASSWORD_MAX} caractères.`;
  if (!/\S/.test(password)) return "Le mot de passe ne peut pas être vide.";
  return null;
}

/* ---------- entries ---------- */

/** A real calendar date YYYY-MM-DD between 2020 and one week from today. */
export function validEntryDate(value: unknown, today = new Date()): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(value + "T00:00:00Z");
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) return false;
  const latest = new Date(today.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  return value >= "2020-01-01" && value <= latest;
}

/** Amounts are typed in FCFA, with or without spaces or dots between thousands: « 25 000 », « 25.000 », 25000. */
export function parseAmount(value: unknown): number | null {
  const raw = typeof value === "number" ? String(value) : typeof value === "string" ? value.replace(/[\s  .]/g, "").replace(/(fcfa|cfa|f)$/i, "") : "";
  if (!/^\d{1,10}$/.test(raw)) return null;
  const amount = Number(raw);
  return amount > 0 && amount <= AMOUNT_MAX ? amount : null;
}

const empty = (value: unknown) => value === null || value === undefined || value === "";

/** Checks a new entry sent by the form. Returns the cleaned entry, or a French error message. */
export function parseEntry(input: unknown, today = new Date()): {entry: EntryInput} | {error: string} {
  const raw = isObject(input) ? input : {};
  if (!isEntryKind(raw.kind)) return {error: "Choisissez Dépense ou Revenu."};
  if (!validEntryDate(raw.date, today)) return {error: "Date invalide."};
  const amount = parseAmount(raw.amount);
  if (amount === null) return {error: "Montant invalide : un nombre entier de FCFA, supérieur à 0."};
  const categoryId = positiveId(raw.categoryId);
  if (categoryId === null) return {error: "Choisissez une catégorie."};
  if (typeof raw.payment !== "string" || !Object.hasOwn(PAYMENTS, raw.payment)) return {error: "Choisissez le moyen de paiement."};
  if (raw.kind === "income" && !empty(raw.quoteId) && positiveId(raw.quoteId) === null) return {error: "Devis invalide."};
  let receiptId: string | null = null, receiptName: string | null = null;
  if (!empty(raw.receiptId)) {
    if (!validUuid(raw.receiptId)) return {error: "Reçu invalide. Ajoutez la photo à nouveau."};
    receiptId = raw.receiptId;
    receiptName = clean(raw.receiptName, 200) || "reçu";
  }
  return {entry: {
    kind: raw.kind, date: raw.date as string, amount, categoryId, general: raw.box === "general", quoteId: raw.kind === "income" && !empty(raw.quoteId) ? positiveId(raw.quoteId) : null, project: clean(raw.project, PROJECT_MAX).replace(/\s+/g, " "),
    payment: raw.payment, label: clean(raw.label, LABEL_MAX), note: clean(raw.note, NOTE_MAX), receiptId, receiptName,
  }};
}

export type TransferInput = {toGeneral: boolean; userId: number | null; amount: number; date: string; payment: string; note: string};

/**
 * Checks a transfer between cash boxes: « deposit » takes money from the sender's own box to the general box,
 * « handout » takes money from the general box to a member's box (userId).
 */
export function parseTransfer(input: unknown, today = new Date()): {transfer: TransferInput} | {error: string} {
  const raw = isObject(input) ? input : {};
  if (raw.type !== "deposit" && raw.type !== "handout") return {error: "Type de mouvement inconnu."};
  const amount = parseAmount(raw.amount);
  if (amount === null) return {error: "Montant invalide : un nombre entier de FCFA, supérieur à 0."};
  if (!validEntryDate(raw.date, today)) return {error: "Date invalide."};
  if (typeof raw.payment !== "string" || !Object.hasOwn(PAYMENTS, raw.payment)) return {error: "Choisissez le moyen de paiement."};
  const userId = raw.type === "handout" ? positiveId(raw.userId) : null;
  if (raw.type === "handout" && userId === null) return {error: "Choisissez la personne qui reçoit l’argent."};
  return {transfer: {toGeneral: raw.type === "deposit", userId, amount, date: raw.date as string, payment: raw.payment, note: clean(raw.note, NOTE_MAX)}};
}

export type ClientInput = {name: string; phone: string; place: string; note: string};

/** Checks a customer. Returns the cleaned fields, or a French error message. */
export function parseClient(input: unknown): {client: ClientInput} | {error: string} {
  const raw = isObject(input) ? input : {};
  const name = clean(raw.name, 100).replace(/\s+/g, " ");
  if (name.length < 2) return {error: "Indiquez le nom du client."};
  const phone = clean(raw.phone, 40).replace(/[^\d+ ]/g, "").replace(/\s+/g, " ").trim();
  return {client: {name, phone, place: clean(raw.place, 100), note: clean(raw.note, NOTE_MAX)}};
}

export type QuoteInput = {clientId: number; reference: string; title: string; amount: number; date: string; dueDate: string | null};

/** Checks a quote (devis): the customer, its reference (e.g. D-2026-014), total amount and dates. */
export function parseQuote(input: unknown, today = new Date()): {quote: QuoteInput} | {error: string} {
  const raw = isObject(input) ? input : {};
  const clientId = positiveId(raw.clientId);
  if (clientId === null) return {error: "Choisissez le client."};
  const reference = clean(raw.reference, 40).replace(/\s+/g, " ");
  if (!reference) return {error: "Indiquez le numéro du devis."};
  const amount = parseAmount(raw.amount);
  if (amount === null) return {error: "Montant du devis invalide."};
  if (!validEntryDate(raw.date, today)) return {error: "Date du devis invalide."};
  let dueDate: string | null = null;
  if (!empty(raw.dueDate)) {
    if (typeof raw.dueDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(raw.dueDate) || raw.dueDate < (raw.date as string)) return {error: "Date d’échéance invalide."};
    dueDate = raw.dueDate;
  }
  return {quote: {clientId, reference, title: clean(raw.title, 200), amount, date: raw.date as string, dueDate}};
}

/** Checks a new category. Returns the cleaned name and kind, or a French error message. */
export function parseCategory(input: unknown): {name: string; kind: EntryKind} | {error: string} {
  const raw = isObject(input) ? input : {};
  if (!isEntryKind(raw.kind)) return {error: "Choisissez Dépense ou Revenu."};
  const name = clean(raw.name, CATEGORY_NAME_MAX).replace(/\s+/g, " ");
  if (name.length < 2) return {error: "Le nom de la catégorie doit contenir au moins 2 caractères."};
  return {name, kind: raw.kind};
}

/** Checks a project (company) name and colour, set by the administrator. */
export function parseProject(input: unknown): {name: string; color: string} | {error: string} {
  const raw = isObject(input) ? input : {};
  const name = clean(raw.name, PROJECT_NAME_MAX).replace(/\s+/g, " ");
  if (name.length < 2) return {error: "Le nom du projet doit contenir au moins 2 caractères."};
  return {name, color: validColor(raw.color) ? raw.color : COLORS[0]};
}

/** 1250000 → « 1 250 000 FCFA ». */
export const formatFcfa = (amount: number) => String(Math.round(amount)).replace(/\B(?=(\d{3})+(?!\d))/g, " ") + " FCFA";
