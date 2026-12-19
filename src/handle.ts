// Every request of TES-HOME Finances except the static files of public/ (icons, manifest), which Cloudflare serves first.
import type {Env} from "./env.ts";
import {allowAttempt, currentUser, endSessions, login, logout, openSession, passwordRecord, recordFailure, sameText, type User} from "./auth.ts";
import {
  ACCESS, COLORS, PAYMENTS, formatFcfa, RECEIPT_MAX_BYTES, RECEIPT_TYPES, clean, normalizeUsername, parseCategory, parseEntry, passwordProblem,
  parseClient, parseProject, parseQuote, parseTransfer, positiveId, validAccess, validColor, validUsername, validUuid,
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
const noProject = () => fail("Vous n’avez pas accès à ce projet. Rechargez la page.", 403);

/** The project a request works on, chosen in the page and sent in the X-Project header, with the user's access to it. */
type Ctx = {user: User; projectId: number; access: number};
type Project = {id: number; name: string; color: string; access: number};

/** The active projects a user may open: all of them for the administrator, otherwise those the administrator gave them. */
async function projectsOf(env: Env, user: User) {
  const rows = user.role === "admin"
    ? await env.DB.prepare("SELECT id,name,color,2 AS access FROM projects WHERE active=1 ORDER BY name COLLATE NOCASE").all<Project>()
    : await env.DB.prepare("SELECT p.id,p.name,p.color,m.access FROM project_members m JOIN projects p ON p.id=m.project_id WHERE m.user_id=? AND p.active=1 ORDER BY p.name COLLATE NOCASE").bind(user.id).all<Project>();
  return rows.results;
}

async function projectContext(env: Env, user: User, request: Request): Promise<Ctx | null> {
  const projectId = positiveId(request.headers.get("x-project"));
  if (!projectId) return null;
  const row = user.role === "admin"
    ? await env.DB.prepare("SELECT 2 AS access FROM projects WHERE id=? AND active=1").bind(projectId).first<{access: number}>()
    : await env.DB.prepare("SELECT m.access FROM project_members m JOIN projects p ON p.id=m.project_id WHERE m.project_id=? AND m.user_id=? AND p.active=1").bind(projectId, user.id).first<{access: number}>();
  return row ? {user, projectId, access: row.access} : null;
}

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
      return (await projectsOf(env, user)).length ? page(pages.app) : page(pages.denied, 403);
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
    if (path === "/api/projects" && method === "POST") {
      if (user.role !== "admin") return fail("Réservé à l’administrateur.", 403);
      return saveProject(request, env);
    }
    const projects = await projectsOf(env, user);
    if (!projects.length) return noAccess();
    if (path === "/api/projects" && method === "GET") return json({me: {id: user.id, name: user.name, color: user.color, admin: user.role === "admin"}, projects});
    if (path === "/api/categories" && method === "POST") return addCategory(request, env, user);
    if (path === "/api/receipts" && method === "POST") return uploadReceipt(request, env, user);
    const receipt = path.match(/^\/api\/receipts\/([0-9a-f-]{36})$/);
    if (receipt && method === "GET") return readReceipt(env, user, receipt[1]);

    const ctx = await projectContext(env, user, request);
    if (!ctx) return noProject();
    if (path === "/api/data" && method === "GET") return data(env, ctx);
    if (path === "/api/statement" && method === "GET") return statement(env, ctx, url.searchParams.get("box"));
    if (path === "/api/entries" && method === "POST") return addEntry(request, env, ctx);
    if (path === "/api/entries/delete" && method === "POST") return deleteEntry(request, env, ctx);
    if (path === "/api/clients" && method === "GET") return listClients(env, ctx);
    if (path === "/api/clients" && method === "POST") return saveClient(request, env, ctx);
    if (path === "/api/quotes" && method === "POST") return addQuote(request, env, ctx);
    if (path === "/api/quotes/cancel" && method === "POST") return cancelQuote(request, env, ctx);
    if (path === "/api/transfers" && method === "POST") return addTransfer(request, env, ctx);
    if (path === "/api/transfers/decide" && method === "POST") return decideTransfer(request, env, ctx);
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

/** Every account with the projects it works on, and every project (archived ones too). */
async function listUsers(env: Env) {
  const [users, members, projects] = await Promise.all([
    env.DB.prepare("SELECT id,username,name,color,role,active,last_login_at,created_at FROM users ORDER BY active DESC,role,name COLLATE NOCASE").all<{id: number}>(),
    env.DB.prepare("SELECT user_id,project_id,access FROM project_members").all<{user_id: number; project_id: number; access: number}>(),
    env.DB.prepare("SELECT id,name,color,active FROM projects ORDER BY active DESC,name COLLATE NOCASE").all(),
  ]);
  return json({
    projects: projects.results,
    users: users.results.map(u => ({...u, projects: Object.fromEntries(members.results.filter(m => m.user_id === u.id).map(m => [m.project_id, m.access]))})),
  });
}

/** Gives a member access to a project (1 own box, 2 manager), or removes them from it (0). */
async function setProjectAccess(env: Env, userId: number, projectId: number, access: number) {
  if (access === ACCESS.none) await env.DB.prepare("DELETE FROM project_members WHERE project_id=? AND user_id=?").bind(projectId, userId).run();
  else await env.DB.prepare("INSERT INTO project_members(project_id,user_id,access) VALUES (?,?,?) ON CONFLICT(project_id,user_id) DO UPDATE SET access=excluded.access").bind(projectId, userId, access).run();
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
    const taken = await env.DB.prepare("SELECT id FROM users WHERE username=?").bind(fields.username).first<{id: number}>();
    if (taken && taken.id !== id) return fail("Cet identifiant est déjà utilisé.", 409);
    if (!target) {
      const problem = passwordProblem(body.password);
      if (problem) return fail(problem);
      const {hash, salt} = await passwordRecord(body.password as string);
      const created = await env.DB.prepare("INSERT INTO users(username,name,color,role,access,password_hash,password_salt,created_at,updated_at) VALUES (?,?,?,'member',0,?,?,?,?)")
        .bind(fields.username, fields.name, fields.color, hash, salt, now, now).run();
      const userId = created.meta.last_row_id;
      // The projects chosen in the creation form: {projectId: access}.
      if (body.projects && typeof body.projects === "object" && !Array.isArray(body.projects)) {
        for (const [key, access] of Object.entries(body.projects)) {
          const projectId = positiveId(key);
          if (projectId && validAccess(access) && await env.DB.prepare("SELECT id FROM projects WHERE id=?").bind(projectId).first()) await setProjectAccess(env, userId, projectId, access);
        }
      }
      return json({ok: true, id: userId});
    }
    await env.DB.prepare("UPDATE users SET username=?,name=?,color=?,updated_at=? WHERE id=?").bind(fields.username, fields.name, fields.color, now, target.id).run();
    return json({ok: true, id: target.id});
  }
  if (body.action === "access" && target) {
    const projectId = positiveId(body.projectId);
    if (target.role === "admin") return fail("L’administrateur a accès à tous les projets.");
    if (!projectId || !validAccess(body.access)) return fail("Données invalides.");
    if (!await env.DB.prepare("SELECT id FROM projects WHERE id=?").bind(projectId).first()) return fail("Projet introuvable.", 404);
    await setProjectAccess(env, target.id, projectId, body.access);
    return json({ok: true});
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

/* ---------- projects (administrator) ---------- */

/** Adds or renames a project, or archives it (its data stays; nobody can open it until it is reactivated). */
async function saveProject(request: Request, env: Env) {
  const body = await readJson(request);
  if (!body) return fail("Données invalides.");
  const id = positiveId(body.id);
  if (id && !await env.DB.prepare("SELECT id FROM projects WHERE id=?").bind(id).first()) return fail("Projet introuvable.", 404);
  if (body.action === "active" && id && typeof body.active === "boolean") {
    await env.DB.prepare("UPDATE projects SET active=? WHERE id=?").bind(body.active ? 1 : 0, id).run();
    return json({ok: true});
  }
  if (body.action !== "save") return fail("Action inconnue.");
  const parsed = parseProject(body);
  if ("error" in parsed) return fail(parsed.error);
  const taken = await env.DB.prepare("SELECT id FROM projects WHERE name=? COLLATE NOCASE").bind(parsed.name).first<{id: number}>();
  if (taken && taken.id !== id) return fail("Un projet porte déjà ce nom.", 409);
  if (id) {
    await env.DB.prepare("UPDATE projects SET name=?,color=? WHERE id=?").bind(parsed.name, parsed.color, id).run();
    return json({ok: true, id});
  }
  const created = await env.DB.prepare("INSERT INTO projects(name,color,created_at) VALUES (?,?,?)").bind(parsed.name, parsed.color, new Date().toISOString()).run();
  return json({ok: true, id: created.meta.last_row_id});
}

/* ---------- entries ---------- */

type EntryRow = {
  id: number; kind: string; date: string; amount: number; payment: string; label: string; project: string; note: string;
  receipt_id: string | null; receipt_name: string | null; created_at: string; category: string; user: string; box: string | null; quote_ref: string | null; client: string | null;
};

/** Key of a cash box in the balances: the owner's id, or 0 for the general box. */
const boxKey = (owner: number | null) => owner ?? 0;
type Balance = {balance: number; pendingOut: number; pendingIn: number};

/**
 * The balance of every cash box of a project: income minus expenses, plus confirmed transfers received, minus transfers sent.
 * A pending transfer has already left the sender's box and is shown apart on the receiver's side until confirmed.
 */
async function balances(env: Env, projectId: number) {
  const [entries, transfers] = await Promise.all([
    env.DB.prepare("SELECT COALESCE(box_user_id,0) AS box,SUM(CASE kind WHEN 'income' THEN amount ELSE -amount END) AS total FROM entries WHERE project_id=? AND deleted_at IS NULL GROUP BY 1").bind(projectId).all<{box: number; total: number}>(),
    env.DB.prepare("SELECT COALESCE(from_user_id,0) AS f,COALESCE(to_user_id,0) AS t,status,SUM(amount) AS total FROM transfers WHERE project_id=? AND status<>'refused' GROUP BY 1,2,3").bind(projectId).all<{f: number; t: number; status: string; total: number}>(),
  ]);
  const map = new Map<number, Balance>();
  const get = (key: number) => map.get(key) ?? map.set(key, {balance: 0, pendingOut: 0, pendingIn: 0}).get(key)!;
  for (const row of entries.results) get(row.box).balance += row.total;
  for (const row of transfers.results) {
    get(row.f).balance -= row.total;
    if (row.status === "confirmed") get(row.t).balance += row.total;
    else {
      get(row.f).pendingOut += row.total;
      get(row.t).pendingIn += row.total;
    }
  }
  return (key: number) => map.get(key) ?? {balance: 0, pendingOut: 0, pendingIn: 0};
}

type TransferRow = {
  id: number; from_user_id: number | null; to_user_id: number | null; amount: number; date: string; payment: string; note: string; status: string;
  created_at: string; decided_at: string | null; from_name: string | null; to_name: string | null; created_name: string; decided_name: string | null;
};

/** What the page needs for one project: the categories, recent site names, cash boxes and the latest entries the user may see. */
async function data(env: Env, ctx: Ctx) {
  const {user, projectId} = ctx, seesAll = ctx.access >= ACCESS.all;
  const [categories, sites, entries, transfers, balanceOf, members] = await Promise.all([
    env.DB.prepare("SELECT id,name,kind FROM categories WHERE active=1 ORDER BY kind,name COLLATE NOCASE").all<{id: number; name: string; kind: string}>(),
    env.DB.prepare("SELECT project FROM entries WHERE project_id=? AND project<>'' AND deleted_at IS NULL GROUP BY project ORDER BY MAX(id) DESC LIMIT 100").bind(projectId).all<{project: string}>(),
    env.DB.prepare(
      `SELECT e.id,e.kind,e.date,e.amount,e.payment,e.label,e.project,e.note,e.receipt_id,e.receipt_name,e.created_at,c.name AS category,u.name AS user,b.name AS box,q.reference AS quote_ref,k.name AS client
       FROM entries e JOIN categories c ON c.id=e.category_id JOIN users u ON u.id=e.user_id LEFT JOIN users b ON b.id=e.box_user_id
       LEFT JOIN quotes q ON q.id=e.quote_id LEFT JOIN clients k ON k.id=q.client_id
       WHERE e.project_id=? AND e.deleted_at IS NULL${seesAll ? "" : " AND (e.user_id=? OR e.box_user_id=?)"} ORDER BY e.date DESC,e.id DESC LIMIT ${RECENT}`,
    ).bind(projectId, ...(seesAll ? [] : [user.id, user.id])).all<EntryRow>(),
    env.DB.prepare(
      `SELECT t.id,t.from_user_id,t.to_user_id,t.amount,t.date,t.payment,t.note,t.status,t.created_at,t.decided_at,
        f.name AS from_name,o.name AS to_name,c.name AS created_name,d.name AS decided_name
       FROM transfers t JOIN users c ON c.id=t.created_by LEFT JOIN users f ON f.id=t.from_user_id LEFT JOIN users o ON o.id=t.to_user_id LEFT JOIN users d ON d.id=t.decided_by
       WHERE t.project_id=?${seesAll ? "" : " AND (t.from_user_id=? OR t.to_user_id=?)"} ORDER BY CASE t.status WHEN 'pending' THEN 0 ELSE 1 END,t.id DESC LIMIT ${RECENT}`,
    ).bind(projectId, ...(seesAll ? [] : [user.id, user.id])).all<TransferRow>(),
    balances(env, projectId),
    // inProject: the administrator, or a member the administrator put on this project.
    env.DB.prepare("SELECT u.id,u.name,u.color,u.active,(u.role='admin' OR m.user_id IS NOT NULL) AS inProject FROM users u LEFT JOIN project_members m ON m.user_id=u.id AND m.project_id=? ORDER BY u.name COLLATE NOCASE")
      .bind(projectId).all<{id: number; name: string; color: string; active: number; inProject: number}>(),
  ]);
  const boxes = {
    mine: balanceOf(boxKey(user.id)),
    general: seesAll ? balanceOf(0) : null,
    // Every box of the project, for the people who manage its general box; a box that still holds money stays listed
    // after its owner is disabled or taken off the project. canReceive: who may be handed cash.
    members: seesAll ? members.results.map(m => ({id: m.id, name: m.name, color: m.color, active: m.active, canReceive: !!(m.active && m.inProject), ...balanceOf(m.id)}))
      .filter(m => m.canReceive || m.balance || m.pendingIn || m.pendingOut) : [],
  };
  return json({
    me: {id: user.id, name: user.name, color: user.color, admin: user.role === "admin"}, projectId, seesAll, boxes,
    categories: categories.results, sites: sites.results.map(p => p.project), entries: entries.results,
    transfers: transfers.results.map(t => ({...t, canDecide: t.status === "pending" && canDecide(ctx, t)})),
  });
}

type StatementLine = {
  at: string; date: string; type: "entry" | "transfer"; id: number; label: string; detail: string; by: string;
  in: number; out: number; pending: boolean; balance: number;
};

/**
 * The statement of one cash box of the project (« general » or a member's id), oldest first: every entry and transfer,
 * money in, money out, what remains after each line and who recorded it. Managers read any box, members their own.
 * Like the balances, a transfer leaves the sender's box at once but enters the receiver's only once confirmed:
 * a transfer still waiting is listed without counting.
 */
async function statement(env: Env, ctx: Ctx, box: string | null) {
  const general = box === "general", owner = general ? null : positiveId(box);
  if (!general && !owner) return fail("Caisse invalide.");
  if (ctx.access < ACCESS.all && owner !== ctx.user.id) return fail("Vous ne pouvez voir que votre propre caisse.", 403);
  const boxSql = general ? "IS NULL" : "=?", boxArgs = general ? [] : [owner];
  const [owners, entries, transfers] = await Promise.all([
    general ? Promise.resolve(null) : env.DB.prepare("SELECT name FROM users WHERE id=?").bind(owner).first<{name: string}>(),
    env.DB.prepare(`SELECT e.id,e.kind,e.date,e.amount,e.label,e.project,e.payment,e.created_at,c.name AS category,u.name AS by_name,q.reference AS quote_ref
      FROM entries e JOIN categories c ON c.id=e.category_id JOIN users u ON u.id=e.user_id LEFT JOIN quotes q ON q.id=e.quote_id
      WHERE e.project_id=? AND e.deleted_at IS NULL AND e.box_user_id ${boxSql}`).bind(ctx.projectId, ...boxArgs)
      .all<{id: number; kind: string; date: string; amount: number; label: string; project: string; payment: string; created_at: string; category: string; by_name: string; quote_ref: string | null}>(),
    env.DB.prepare(`SELECT t.id,t.date,t.amount,t.payment,t.note,t.status,t.created_at,t.from_user_id,t.to_user_id,f.name AS from_name,o.name AS to_name,c.name AS by_name,d.name AS decided_name
      FROM transfers t JOIN users c ON c.id=t.created_by LEFT JOIN users f ON f.id=t.from_user_id LEFT JOIN users o ON o.id=t.to_user_id LEFT JOIN users d ON d.id=t.decided_by
      WHERE t.project_id=? AND t.status<>'refused' AND (t.from_user_id ${boxSql} OR t.to_user_id ${boxSql})`).bind(ctx.projectId, ...boxArgs, ...boxArgs)
      .all<{id: number; date: string; amount: number; payment: string; note: string; status: string; created_at: string; from_user_id: number | null; to_user_id: number | null; from_name: string | null; to_name: string | null; by_name: string; decided_name: string | null}>(),
  ]);
  if (!general && !owners) return fail("Caisse introuvable.", 404);
  const lines: Array<Omit<StatementLine, "balance">> = [];
  for (const e of entries.results) {
    const income = e.kind === "income";
    lines.push({
      at: e.created_at, date: e.date, type: "entry", id: e.id, label: e.label || e.category,
      detail: [e.label ? e.category : "", PAYMENTS[e.payment] ?? "", e.quote_ref ? "devis " + e.quote_ref : "", e.project].filter(Boolean).join(" · "),
      by: e.by_name, in: income ? e.amount : 0, out: income ? 0 : e.amount, pending: false,
    });
  }
  for (const t of transfers.results) {
    // The same transfer seen from this box: money leaving it, or money arriving in it.
    const leaving = general ? t.from_user_id === null : t.from_user_id === owner;
    const other = leaving ? (t.to_user_id === null ? "la caisse générale" : "la caisse de " + t.to_name) : (t.from_user_id === null ? "la caisse générale" : "la caisse de " + t.from_name);
    const pending = t.status === "pending";
    lines.push({
      at: t.created_at, date: t.date, type: "transfer", id: t.id, label: (leaving ? "Remis à " : "Reçu de ") + other,
      detail: [PAYMENTS[t.payment] ?? "", t.note, pending ? "en attente de confirmation" : t.decided_name ? "confirmé par " + t.decided_name : ""].filter(Boolean).join(" · "),
      by: t.by_name, in: leaving ? 0 : t.amount, out: leaving ? t.amount : 0, pending: pending && !leaving,
    });
  }
  // Same date and same instant (several saves within one millisecond): entries first, then by number.
  lines.sort((a, b) => a.date.localeCompare(b.date) || a.at.localeCompare(b.at) || a.type.localeCompare(b.type) || a.id - b.id);
  let balance = 0, totalIn = 0, totalOut = 0, pendingIn = 0;
  const rows: StatementLine[] = lines.map(line => {
    if (line.pending) pendingIn += line.in;
    else {
      balance += line.in - line.out;
      totalIn += line.in;
      totalOut += line.out;
    }
    return {...line, balance};
  });
  return json({box: general ? "general" : owner, name: general ? "Caisse générale" : "Caisse de " + owners!.name, totalIn, totalOut, balance, pendingIn, lines: rows});
}

/** The receiver decides on a pending transfer: the member who gets the money, or a manager of the project's general box. */
const canDecide = (ctx: Ctx, t: {to_user_id: number | null}) => t.to_user_id === null ? ctx.access >= ACCESS.all : t.to_user_id === ctx.user.id;

/** A deposit from the sender's own box to the general box, or (managers) cash handed from the general box to a member. */
async function addTransfer(request: Request, env: Env, ctx: Ctx) {
  const parsed = parseTransfer(await readJson(request));
  if ("error" in parsed) return fail(parsed.error);
  const t = parsed.transfer, user = ctx.user;
  if (!t.toGeneral) {
    if (ctx.access < ACCESS.all) return fail("Seuls les gestionnaires de la caisse générale peuvent remettre de l’argent.", 403);
    const receiver = await env.DB.prepare("SELECT u.id FROM users u LEFT JOIN project_members m ON m.user_id=u.id AND m.project_id=? WHERE u.id=? AND u.active=1 AND (u.role='admin' OR m.user_id IS NOT NULL)")
      .bind(ctx.projectId, t.userId).first();
    if (!receiver) return fail("Cette personne n’a pas de caisse active dans ce projet.");
  }
  const now = new Date().toISOString();
  const saved = await env.DB.prepare("INSERT INTO transfers(project_id,from_user_id,to_user_id,amount,date,payment,note,created_by,created_at) VALUES (?,?,?,?,?,?,?,?,?)")
    .bind(ctx.projectId, t.toGeneral ? user.id : null, t.toGeneral ? null : t.userId, t.amount, t.date, t.payment, t.note, user.id, now).run();
  return json({ok: true, id: saved.meta.last_row_id});
}

/** Confirms the money was received, or refuses the transfer (it then goes back to the sender's box). Decided once. */
async function decideTransfer(request: Request, env: Env, ctx: Ctx) {
  const body = await readJson(request);
  const id = positiveId(body?.id);
  if (!id || typeof body?.accept !== "boolean") return fail("Données invalides.");
  const transfer = await env.DB.prepare("SELECT to_user_id,status FROM transfers WHERE id=? AND project_id=?").bind(id, ctx.projectId).first<{to_user_id: number | null; status: string}>();
  if (!transfer) return fail("Mouvement introuvable.", 404);
  if (!canDecide(ctx, transfer)) return fail("Seul le destinataire peut confirmer ce mouvement.", 403);
  const decided = await env.DB.prepare("UPDATE transfers SET status=?,decided_by=?,decided_at=? WHERE id=? AND status='pending'")
    .bind(body.accept ? "confirmed" : "refused", ctx.user.id, new Date().toISOString(), id).run();
  if (!decided.meta.changes) return fail("Ce mouvement a déjà été traité. Rechargez la page.", 409);
  return json({ok: true});
}

/**
 * The administrator deletes an entry entered by mistake. It stays in the database, hidden (deleted_at, deleted_by):
 * it leaves the lists, its cash box and, for a customer payment, what the quote counts as paid.
 */
async function deleteEntry(request: Request, env: Env, ctx: Ctx) {
  if (ctx.user.role !== "admin") return fail("Seul l’administrateur peut supprimer une saisie.", 403);
  const id = positiveId((await readJson(request))?.id);
  if (!id) return fail("Données invalides.");
  const deleted = await env.DB.prepare("UPDATE entries SET deleted_at=?,deleted_by=? WHERE id=? AND project_id=? AND deleted_at IS NULL")
    .bind(new Date().toISOString(), ctx.user.id, id, ctx.projectId).run();
  if (!deleted.meta.changes) return fail("Cette saisie n’existe pas ou a déjà été supprimée. Rechargez la page.", 404);
  return json({ok: true});
}

/** Records one expense or income of the project, signed by the user who sends it, in their own cash box or (managers) the general box. */
async function addEntry(request: Request, env: Env, ctx: Ctx) {
  const parsed = parseEntry(await readJson(request));
  if ("error" in parsed) return fail(parsed.error);
  const entry = parsed.entry, user = ctx.user;
  const category = await env.DB.prepare("SELECT kind FROM categories WHERE id=? AND active=1").bind(entry.categoryId).first<{kind: string}>();
  if (!category) return fail("Cette catégorie n’existe plus. Rechargez la page.");
  if (category.kind !== entry.kind) return fail(entry.kind === "expense" ? "Choisissez une catégorie de dépense." : "Choisissez une catégorie de revenu.");
  if (entry.general && ctx.access < ACCESS.all) return fail("Seuls les gestionnaires peuvent utiliser la caisse générale.", 403);
  if (entry.quoteId) {
    // A customer payment: the quote must be open and the payment cannot exceed what is still owed.
    const quote = await quoteDue(env, entry.quoteId, ctx.projectId);
    if (!quote || quote.status !== "open") return fail("Ce devis n’existe pas ou a été annulé.");
    if (entry.amount > quote.due) return fail(`Le client ne doit plus que ${formatFcfa(quote.due)} sur ce devis.`);
  }
  if (entry.receiptId) {
    // The receipt must be a file this user uploaded.
    const object = await env.RECEIPTS.head(`receipts/${entry.receiptId}`);
    if (!object || object.customMetadata?.user !== String(user.id)) return fail("Reçu introuvable. Ajoutez la photo à nouveau.");
  }
  const now = new Date().toISOString();
  const saved = await env.DB.prepare(
    "INSERT INTO entries(project_id,kind,date,amount,category_id,project,payment,box_user_id,quote_id,label,note,receipt_id,receipt_name,user_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
  ).bind(ctx.projectId, entry.kind, entry.date, entry.amount, entry.categoryId, entry.project, entry.payment, entry.general ? null : user.id, entry.quoteId, entry.label, entry.note, entry.receiptId, entry.receiptName, user.id, now, now).run();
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

/** Shows a receipt to the user who uploaded it, the administrator, or a manager of the project of an entry it is attached to. */
async function readReceipt(env: Env, user: User, id: string) {
  if (!validUuid(id)) return fail("Introuvable.", 404);
  const object = await env.RECEIPTS.get(`receipts/${id}`);
  if (!object) return fail("Introuvable.", 404);
  const allowed = user.role === "admin" || object.customMetadata?.user === String(user.id) ||
    !!await env.DB.prepare("SELECT 1 FROM entries e JOIN project_members m ON m.project_id=e.project_id AND m.user_id=? AND m.access=2 WHERE e.receipt_id=?").bind(user.id, id).first();
  if (!allowed) return fail("Introuvable.", 404);
  const mime = object.httpMetadata?.contentType || "application/octet-stream";
  return new Response(object.body, {headers: {
    "content-type": mime,
    "cache-control": "private, max-age=3600",
    "x-content-type-options": "nosniff",
    "content-disposition": `inline; filename*=UTF-8''${encodeURIComponent(object.customMetadata?.name || "recu")}`,
    "content-security-policy": mime === "application/pdf" ? "default-src 'none'; object-src 'self'" : "sandbox; default-src 'none'; img-src 'self'",
  }});
}

/* ---------- customers and quotes ---------- */

const PAID = "SELECT COALESCE(SUM(amount),0) FROM entries WHERE quote_id=q.id AND kind='income' AND deleted_at IS NULL";

/** A quote of the project with what has been paid on it and what is still owed. */
async function quoteDue(env: Env, id: number, projectId: number) {
  const row = await env.DB.prepare(`SELECT q.amount,q.status,(${PAID}) AS paid FROM quotes q WHERE q.id=? AND q.project_id=?`).bind(id, projectId).first<{amount: number; status: string; paid: number}>();
  return row ? {...row, due: Math.max(0, row.amount - row.paid)} : null;
}

type QuoteRow = {id: number; client_id: number; reference: string; title: string; amount: number; date: string; due_date: string | null; status: string; paid: number; created_name: string};

/** Every customer of the project with their quotes, what was paid and what they still owe (cancelled quotes owe nothing). */
async function listClients(env: Env, ctx: Ctx) {
  const [clients, quotes] = await Promise.all([
    env.DB.prepare("SELECT c.id,c.name,c.phone,c.place,c.note,c.created_at,u.name AS created_name FROM clients c JOIN users u ON u.id=c.created_by WHERE c.project_id=? ORDER BY c.name COLLATE NOCASE")
      .bind(ctx.projectId).all<{id: number; name: string; phone: string; place: string; note: string; created_at: string; created_name: string}>(),
    env.DB.prepare(`SELECT q.id,q.client_id,q.reference,q.title,q.amount,q.date,q.due_date,q.status,(${PAID}) AS paid,u.name AS created_name
      FROM quotes q JOIN users u ON u.id=q.created_by WHERE q.project_id=? ORDER BY q.date DESC,q.id DESC`).bind(ctx.projectId).all<QuoteRow>(),
  ]);
  const byClient = new Map<number, Array<QuoteRow & {due: number}>>();
  for (const q of quotes.results) {
    const list = byClient.get(q.client_id) ?? byClient.set(q.client_id, []).get(q.client_id)!;
    list.push({...q, due: q.status === "open" ? Math.max(0, q.amount - q.paid) : 0});
  }
  return json({clients: clients.results.map(c => {
    const list = byClient.get(c.id) ?? [];
    return {...c, quotes: list, due: list.reduce((sum, q) => sum + q.due, 0), paid: list.reduce((sum, q) => sum + q.paid, 0)};
  })});
}

/** Adds a customer, or updates one (id). */
async function saveClient(request: Request, env: Env, ctx: Ctx) {
  const body = await readJson(request);
  const parsed = parseClient(body);
  if ("error" in parsed) return fail(parsed.error);
  const c = parsed.client, now = new Date().toISOString(), id = positiveId(body?.id);
  if (id) {
    const updated = await env.DB.prepare("UPDATE clients SET name=?,phone=?,place=?,note=?,updated_at=? WHERE id=? AND project_id=?").bind(c.name, c.phone, c.place, c.note, now, id, ctx.projectId).run();
    return updated.meta.changes ? json({ok: true, id}) : fail("Client introuvable.", 404);
  }
  const created = await env.DB.prepare("INSERT INTO clients(project_id,name,phone,place,note,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)")
    .bind(ctx.projectId, c.name, c.phone, c.place, c.note, ctx.user.id, now, now).run();
  return json({ok: true, id: created.meta.last_row_id});
}

/** Adds a quote to a customer; its amount is what the customer owes until payments are recorded against it. */
async function addQuote(request: Request, env: Env, ctx: Ctx) {
  const parsed = parseQuote(await readJson(request));
  if ("error" in parsed) return fail(parsed.error);
  const q = parsed.quote;
  if (!await env.DB.prepare("SELECT id FROM clients WHERE id=? AND project_id=?").bind(q.clientId, ctx.projectId).first()) return fail("Client introuvable.", 404);
  if (await env.DB.prepare("SELECT id FROM quotes WHERE project_id=? AND reference=? COLLATE NOCASE").bind(ctx.projectId, q.reference).first()) return fail("Ce numéro de devis existe déjà.", 409);
  const created = await env.DB.prepare("INSERT INTO quotes(project_id,client_id,reference,title,amount,date,due_date,created_by,created_at) VALUES (?,?,?,?,?,?,?,?,?)")
    .bind(ctx.projectId, q.clientId, q.reference, q.title, q.amount, q.date, q.dueDate, ctx.user.id, new Date().toISOString()).run();
  return json({ok: true, id: created.meta.last_row_id});
}

/** Cancels a quote the customer will not pay (managers only); payments already recorded stay. */
async function cancelQuote(request: Request, env: Env, ctx: Ctx) {
  if (ctx.access < ACCESS.all) return fail("Seuls les gestionnaires peuvent annuler un devis.", 403);
  const id = positiveId((await readJson(request))?.id);
  if (!id) return fail("Données invalides.");
  const done = await env.DB.prepare("UPDATE quotes SET status='cancelled' WHERE id=? AND project_id=? AND status='open'").bind(id, ctx.projectId).run();
  return done.meta.changes ? json({ok: true}) : fail("Devis introuvable ou déjà annulé.", 404);
}
