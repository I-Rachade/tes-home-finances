// Every request of TES-HOME Finances except the static files of public/ (icons, manifest), which Cloudflare serves first.
import type {Env} from "./env.ts";
import {allowAttempt, currentUser, endSessions, login, logout, openSession, passwordRecord, recordFailure, sameText, type User} from "./auth.ts";
import {
  ACCESS, COLORS, RECEIPT_MAX_BYTES, RECEIPT_TYPES, clean, normalizeUsername, parseCategory, parseEntry, passwordProblem,
  positiveId, validAccess, validColor, validUsername, validUuid,
} from "./rules.ts";

/** The HTML pages, passed in by the entry point (tests pass placeholders). */
export type Pages = {app: string; login: string; setup: string; denied: string};

/** How many recent entries the page shows under the form. */
const RECENT = 30;

const HTML_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "x-robots-tag": "noindex, nofollow",
  "x-content-type-options": "nosniff",
  "referrer-policy": "same-origin",
  "content-security-policy": "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};
const page = (html: string, status = 200) => new Response(html, {status, headers: HTML_HEADERS});
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  Response.json(body, {status, headers: {"cache-control": "no-store", ...headers}});
const fail = (error: string, status = 400) => json({error}, status);
const signedOut = () => fail("Session expirée. Reconnectez-vous.", 401);
const noAccess = () => fail("Vous n’avez pas accès aux Finances. Demandez l’accès à l’administrateur.", 403);

/** Writes from another site are refused: the browser always sends Origin on POST. */
const sameOrigin = (request: Request) => request.headers.get("origin") === new URL(request.url).origin;

async function readJson(request: Request): Promise<Record<string, unknown> | null> {
  if (Number(request.headers.get("content-length") || 0) > 20_000) return null;
  try {
    const body = await request.json();
    return body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

const userCount = async (env: Env) => (await env.DB.prepare("SELECT COUNT(*) AS n FROM users").first<{n: number}>())?.n ?? 0;

export async function handle(request: Request, env: Env, pages: Pages): Promise<Response> {
  const url = new URL(request.url), path = url.pathname, method = request.method;
  try {
    if (path === "/" && method === "GET") {
      if (!await userCount(env)) return page(pages.setup);
      const user = await currentUser(env, request);
      if (!user) return page(pages.login);
      return user.access ? page(pages.app) : page(pages.denied, 403);
    }
    if (!path.startsWith("/api/")) return new Response("Page introuvable", {status: 404});
    if (method === "POST" && !sameOrigin(request)) return fail("Origine non autorisée.", 403);

    if (path === "/api/setup" && method === "POST") return setup(request, env);
    if (path === "/api/login" && method === "POST") {
      const body = await readJson(request);
      const cookie = await login(env, request, normalizeUsername(body?.username), typeof body?.password === "string" ? body.password : "");
      if (cookie === "limited") return fail("Trop d’essais. Réessayez dans 15 minutes.", 429);
      return cookie ? json({ok: true}, 200, {"set-cookie": cookie}) : fail("Identifiant ou mot de passe incorrect.", 401);
    }
    if (path === "/api/logout" && method === "POST") return json({ok: true}, 200, {"set-cookie": await logout(env, request)});

    const user = await currentUser(env, request);
    if (!user) return signedOut();
    if (path === "/api/users") {
      if (user.role !== "admin") return fail("Réservé à l’administrateur.", 403);
      if (method === "GET") return listUsers(env);
      if (method === "POST") return saveUser(request, env, user);
    }
    if (!user.access) return noAccess();
    if (path === "/api/data" && method === "GET") return data(env, user);
    if (path === "/api/entries" && method === "POST") return addEntry(request, env, user);
    if (path === "/api/categories" && method === "POST") return addCategory(request, env, user);
    if (path === "/api/receipts" && method === "POST") return uploadReceipt(request, env, user);
    const receipt = path.match(/^\/api\/receipts\/([0-9a-f-]{36})$/);
    if (receipt && method === "GET") return readReceipt(env, user, receipt[1]);
    return fail("Introuvable.", 404);
  } catch (error) {
    console.error("Request failed", path, error);
    return path.startsWith("/api/") ? fail("Service temporairement indisponible. Réessayez.", 503) : new Response("Service indisponible", {status: 503});
  }
}

/* ---------- first installation ---------- */

/** Creates the administrator account, once, with the secret SETUP_CODE set in Cloudflare. */
async function setup(request: Request, env: Env) {
  const body = await readJson(request);
  if (!env.SETUP_CODE || env.SETUP_CODE.length < 12) return fail("Installation non configurée : ajoutez le secret SETUP_CODE dans Cloudflare.", 503);
  if (await userCount(env)) return fail("Le compte administrateur existe déjà. Connectez-vous.", 409);
  // A wrong code counts like a failed sign-in, so the code cannot be guessed.
  if (!await allowAttempt(env, request)) return fail("Trop d’essais. Réessayez dans 15 minutes.", 429);
  if (typeof body?.code !== "string" || !sameText(body.code.trim(), env.SETUP_CODE)) {
    await recordFailure(env, request);
    return fail("Code d’installation incorrect.", 403);
  }
  const fields = accountFields(body!);
  if ("error" in fields) return fail(fields.error);
  const problem = passwordProblem(body!.password);
  if (problem) return fail(problem);
  const {hash, salt} = await passwordRecord(body!.password as string), now = new Date().toISOString();
  const created = await env.DB.prepare(
    "INSERT INTO users(username,name,color,role,access,password_hash,password_salt,created_at,updated_at) SELECT ?,?,?,'admin',2,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM users)",
  ).bind(fields.username, fields.name, fields.color, hash, salt, now, now).run();
  if (!created.meta.changes) return fail("Le compte administrateur existe déjà. Connectez-vous.", 409);
  return json({ok: true}, 200, {"set-cookie": await openSession(env, request, created.meta.last_row_id)});
}

/* ---------- accounts (administrator) ---------- */

function accountFields(body: Record<string, unknown>): {name: string; username: string; color: string} | {error: string} {
  const name = clean(body.name, 80).replace(/\s+/g, " "), username = normalizeUsername(body.username);
  if (name.length < 2) return {error: "Indiquez le nom complet."};
  if (!validUsername(username)) return {error: "L’identifiant doit compter 3 à 32 caractères : lettres minuscules, chiffres, point, tiret ou tiret bas."};
  return {name, username, color: validColor(body.color) ? body.color : COLORS[0]};
}

async function listUsers(env: Env) {
  const rows = await env.DB.prepare("SELECT id,username,name,color,role,access,active,last_login_at,created_at FROM users ORDER BY active DESC,role,name COLLATE NOCASE").all();
  return json({users: rows.results});
}

async function saveUser(request: Request, env: Env, admin: User) {
  const body = await readJson(request);
  if (!body) return fail("Données invalides.");
  const now = new Date().toISOString(), id = positiveId(body.id);
  const target = id ? await env.DB.prepare("SELECT id,role FROM users WHERE id=?").bind(id).first<{id: number; role: string}>() : null;
  if (id && !target) return fail("Compte introuvable.", 404);

  if (body.action === "save") {
    const fields = accountFields(body);
    if ("error" in fields) return fail(fields.error);
    // The administrator always keeps full access.
    const access = target?.role === "admin" ? ACCESS.all : validAccess(body.access) ? body.access : ACCESS.none;
    const taken = await env.DB.prepare("SELECT id FROM users WHERE username=?").bind(fields.username).first<{id: number}>();
    if (taken && taken.id !== id) return fail("Cet identifiant est déjà utilisé.", 409);
    if (!target) {
      const problem = passwordProblem(body.password);
      if (problem) return fail(problem);
      const {hash, salt} = await passwordRecord(body.password as string);
      const created = await env.DB.prepare("INSERT INTO users(username,name,color,role,access,password_hash,password_salt,created_at,updated_at) VALUES (?,?,?,'member',?,?,?,?,?)")
        .bind(fields.username, fields.name, fields.color, access, hash, salt, now, now).run();
      return json({ok: true, id: created.meta.last_row_id});
    }
    await env.DB.prepare("UPDATE users SET username=?,name=?,color=?,access=?,updated_at=? WHERE id=?").bind(fields.username, fields.name, fields.color, access, now, target.id).run();
    return json({ok: true, id: target.id});
  }
  if (body.action === "password" && target) {
    const problem = passwordProblem(body.password);
    if (problem) return fail(problem);
    const {hash, salt} = await passwordRecord(body.password as string);
    await env.DB.prepare("UPDATE users SET password_hash=?,password_salt=?,updated_at=? WHERE id=?").bind(hash, salt, now, target.id).run();
    if (target.id !== admin.id) await endSessions(env, target.id);
    return json({ok: true});
  }
  if (body.action === "active" && target && typeof body.active === "boolean") {
    if (target.id === admin.id) return fail("Vous ne pouvez pas désactiver votre propre compte.");
    await env.DB.prepare("UPDATE users SET active=?,updated_at=? WHERE id=?").bind(body.active ? 1 : 0, now, target.id).run();
    if (!body.active) await endSessions(env, target.id);
    return json({ok: true});
  }
  return fail("Action inconnue.");
}

/* ---------- entries ---------- */

type EntryRow = {
  id: number; kind: string; date: string; amount: number; payment: string; label: string; project: string; note: string;
  receipt_id: string | null; receipt_name: string | null; created_at: string; category: string; user: string;
};

/** What the page needs: who is signed in, the categories, recent project names and the latest entries the user may see. */
async function data(env: Env, user: User) {
  const seesAll = user.access >= ACCESS.all;
  const [categories, projects, entries] = await Promise.all([
    env.DB.prepare("SELECT id,name,kind FROM categories WHERE active=1 ORDER BY kind,name COLLATE NOCASE").all<{id: number; name: string; kind: string}>(),
    env.DB.prepare("SELECT project FROM entries WHERE project<>'' AND deleted_at IS NULL GROUP BY project ORDER BY MAX(id) DESC LIMIT 100").all<{project: string}>(),
    env.DB.prepare(
      `SELECT e.id,e.kind,e.date,e.amount,e.payment,e.label,e.project,e.note,e.receipt_id,e.receipt_name,e.created_at,c.name AS category,u.name AS user
       FROM entries e JOIN categories c ON c.id=e.category_id JOIN users u ON u.id=e.user_id
       WHERE e.deleted_at IS NULL${seesAll ? "" : " AND e.user_id=?"} ORDER BY e.date DESC,e.id DESC LIMIT ${RECENT}`,
    ).bind(...(seesAll ? [] : [user.id])).all<EntryRow>(),
  ]);
  return json({
    me: {name: user.name, color: user.color, admin: user.role === "admin"}, seesAll,
    categories: categories.results, projects: projects.results.map(p => p.project), entries: entries.results,
  });
}

/** Records one expense or income, signed by the user who sends it. */
async function addEntry(request: Request, env: Env, user: User) {
  const parsed = parseEntry(await readJson(request));
  if ("error" in parsed) return fail(parsed.error);
  const entry = parsed.entry;
  const category = await env.DB.prepare("SELECT kind FROM categories WHERE id=? AND active=1").bind(entry.categoryId).first<{kind: string}>();
  if (!category) return fail("Cette catégorie n’existe plus. Rechargez la page.");
  if (category.kind !== entry.kind) return fail(entry.kind === "expense" ? "Choisissez une catégorie de dépense." : "Choisissez une catégorie de revenu.");
  if (entry.receiptId) {
    // The receipt must be a file this user uploaded.
    const object = await env.RECEIPTS.head(`receipts/${entry.receiptId}`);
    if (!object || object.customMetadata?.user !== String(user.id)) return fail("Reçu introuvable. Ajoutez la photo à nouveau.");
  }
  const now = new Date().toISOString();
  const saved = await env.DB.prepare(
    "INSERT INTO entries(kind,date,amount,category_id,project,payment,label,note,receipt_id,receipt_name,user_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
  ).bind(entry.kind, entry.date, entry.amount, entry.categoryId, entry.project, entry.payment, entry.label, entry.note, entry.receiptId, entry.receiptName, user.id, now, now).run();
  return json({ok: true, id: saved.meta.last_row_id});
}

/** Adds a category. A name that already exists (in any letter case) gives back that category. */
async function addCategory(request: Request, env: Env, user: User) {
  const parsed = parseCategory(await readJson(request));
  if ("error" in parsed) return fail(parsed.error);
  const find = () => env.DB.prepare("SELECT id,name,kind,active FROM categories WHERE kind=? AND name=? COLLATE NOCASE")
    .bind(parsed.kind, parsed.name).first<{id: number; name: string; kind: string; active: number}>();
  let category = await find();
  if (category && !category.active) await env.DB.prepare("UPDATE categories SET active=1 WHERE id=?").bind(category.id).run();
  if (!category) {
    await env.DB.prepare("INSERT INTO categories(name,kind,created_by,created_at) VALUES (?,?,?,?) ON CONFLICT DO NOTHING")
      .bind(parsed.name, parsed.kind, user.id, new Date().toISOString()).run();
    category = await find();
    if (!category) throw new Error("Category not stored");
  }
  return json({ok: true, category: {id: category.id, name: category.name, kind: category.kind}});
}

/* ---------- receipts ---------- */

/** Stores a receipt photo or PDF. The page sends the raw file, its type as Content-Type and its name (URI-encoded) in X-File-Name. */
async function uploadReceipt(request: Request, env: Env, user: User) {
  const mime = (request.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  if (!RECEIPT_TYPES.has(mime)) return fail("Choisissez une photo (JPEG, PNG, WebP) ou un PDF.", 415);
  const size = Number(request.headers.get("content-length"));
  if (!Number.isSafeInteger(size) || size <= 0 || !request.body) return fail("Fichier vide.");
  if (size > RECEIPT_MAX_BYTES) return fail("Fichier trop lourd : 15 Mo au maximum.", 413);
  let name = "reçu";
  try {
    name = clean(decodeURIComponent(request.headers.get("x-file-name") || ""), 200).replace(/[\\/]/g, " ") || name;
  } catch {
    // Keep the default name when the header is not valid URI encoding.
  }
  const id = crypto.randomUUID();
  await env.RECEIPTS.put(`receipts/${id}`, request.body, {
    httpMetadata: {contentType: mime},
    customMetadata: {name, user: String(user.id), at: new Date().toISOString()},
  });
  return json({ok: true, file: {id, name, mime, size}});
}

/** Shows a receipt to the user who uploaded it, or to a user who sees all entries. */
async function readReceipt(env: Env, user: User, id: string) {
  if (!validUuid(id)) return fail("Introuvable.", 404);
  const object = await env.RECEIPTS.get(`receipts/${id}`);
  if (!object || (user.access < ACCESS.all && object.customMetadata?.user !== String(user.id))) return fail("Introuvable.", 404);
  const mime = object.httpMetadata?.contentType || "application/octet-stream";
  return new Response(object.body, {headers: {
    "content-type": mime,
    "cache-control": "private, max-age=3600",
    "x-content-type-options": "nosniff",
    "content-disposition": `inline; filename*=UTF-8''${encodeURIComponent(object.customMetadata?.name || "recu")}`,
    "content-security-policy": mime === "application/pdf" ? "default-src 'none'; object-src 'self'" : "sandbox; default-src 'none'; img-src 'self'",
  }});
}
