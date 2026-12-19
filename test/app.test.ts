import {test, beforeEach} from "node:test";
import assert from "node:assert/strict";
import {DatabaseSync} from "node:sqlite";
import {readFileSync} from "node:fs";
import type {Env} from "../src/env.ts";
import {call, cookieOf, createEnv} from "./helpers.ts";
import {parseAmount, parseEntry, validEntryDate} from "../src/rules.ts";

let env: Env, db: DatabaseSync, objects: Map<string, unknown>;
let admin: string;
const today = new Date().toISOString().slice(0, 10);
const PASSWORD = "panneaux-2026";

async function install() {
  const response = await call(env, "/api/setup", {body: {code: "code-installation-2026", name: "Rachade Issaka", username: "rachade", password: "solaire-togo-2026"}});
  assert.equal(response.status, 200, await response.clone().text());
  return cookieOf(response);
}
/** Creates a member with the given access to TES-HOME (project 1), or to other projects. */
async function addMember(username: string, access: number, projects: Record<number, number> = {1: access}) {
  const response = await call(env, "/api/users", {cookie: admin, body: {action: "save", name: "Membre " + username, username, password: PASSWORD, projects}});
  assert.equal(response.status, 200, await response.clone().text());
  return (await response.json() as {id: number}).id;
}
async function signIn(username: string, password = PASSWORD) {
  const response = await call(env, "/api/login", {body: {username, password}});
  assert.equal(response.status, 200, await response.clone().text());
  return cookieOf(response);
}
type Box = {balance: number; pendingOut: number; pendingIn: number};
type Data = {boxes: {mine: Box; general: Box | null; members: Array<Box & {id: number; name: string; canReceive: boolean}>}; transfers: Array<{id: number; status: string; canDecide: boolean; amount: number; from_name: string | null; to_name: string | null; decided_name: string | null}>; categories: Array<{id: number; name: string; kind: string}>; entries: Array<Record<string, unknown>>; sites: string[]; seesAll: boolean; me: {admin: boolean}; projectId: number};
const data = async (cookie: string, project = 1) => await (await call(env, "/api/data", {cookie, project})).json() as Data;
const category = async (cookie: string, name: string) => (await data(cookie)).categories.find(c => c.name === name)!.id;
const save = (cookie: string, body: Record<string, unknown>, project = 1) => call(env, "/api/entries", {cookie, body, project});
const setAccess = (id: number, projectId: number, access: number) => call(env, "/api/users", {cookie: admin, body: {action: "access", id, projectId, access}});
const errorOf = async (response: Response) => (await response.json() as {error: string}).error;

beforeEach(async () => {
  ({env, db, objects} = createEnv());
  admin = await install();
});

test("amounts, dates and entries are checked", () => {
  assert.equal(parseAmount("25 000"), 25000);
  assert.equal(parseAmount("1.250.000 FCFA"), 1250000);
  for (const bad of ["0", "-5", "12,5", "99999999999", "", "abc"]) assert.equal(parseAmount(bad), null, bad);
  assert.equal(validEntryDate("2026-02-30"), false);
  assert.equal(validEntryDate("2019-12-31"), false);
  assert.equal(validEntryDate(today), true);
  const ok = parseEntry({kind: "expense", date: today, amount: "15 000", categoryId: "3", payment: "flooz", label: " Carburant ", project: "  Chantier   Agoè "});
  assert.ok("entry" in ok);
  assert.deepEqual({...ok.entry}, {kind: "expense", date: today, amount: 15000, categoryId: 3, general: false, quoteId: null, project: "Chantier Agoè", payment: "flooz", label: "Carburant", note: "", receiptId: null, receiptName: null});
  assert.ok("error" in parseEntry({kind: "expense", date: today, amount: 100, categoryId: 1, payment: "toString"}));
  assert.ok("error" in parseEntry({kind: "don", date: today, amount: 100, categoryId: 1, payment: "cash"}));
});

test("installation needs the secret code and happens once", async () => {
  ({env, db} = createEnv());
  assert.equal(await (await call(env, "/")).text(), "PAGE:setup");
  const wrong = await call(env, "/api/setup", {body: {code: "mauvais-code-123", name: "Intrus", username: "intrus", password: "mot-de-passe-long"}});
  assert.equal(wrong.status, 403);
  const cookie = await install();
  assert.equal(await (await call(env, "/", {cookie})).text(), "PAGE:app");
  assert.equal(await (await call(env, "/")).text(), "PAGE:login");
  assert.equal((await call(env, "/api/setup", {body: {code: "code-installation-2026", name: "Deux", username: "deux", password: "mot-de-passe-long"}})).status, 409);
  const user = db.prepare("SELECT role,access FROM users").all();
  assert.deepEqual(user.map(u => ({...u})), [{role: "admin", access: 2}]);
  // Without the secret, nothing can be installed.
  ({env} = createEnv(""));
  assert.equal((await call(env, "/api/setup", {body: {code: "", name: "Intrus", username: "intrus", password: "mot-de-passe-long"}})).status, 503);
});

test("sign-in: wrong passwords, rate limit, logout", async () => {
  await addMember("komla", 1);
  assert.equal((await call(env, "/api/login", {body: {username: "komla", password: "faux-mot-de-passe"}})).status, 401);
  assert.equal((await call(env, "/api/login", {body: {username: "inconnu", password: PASSWORD}})).status, 401);
  const cookie = await signIn(" Komla ");
  assert.match(cookie, /^__Host-tes_finances=[a-f0-9]{64}$/);
  assert.equal((await call(env, "/api/data", {cookie})).status, 200);
  await call(env, "/api/logout", {cookie, body: {}});
  assert.equal((await call(env, "/api/data", {cookie})).status, 401);
  for (let i = 0; i < 10; i++) await call(env, "/api/login", {body: {username: "komla", password: "faux-mot-de-passe"}});
  assert.equal((await call(env, "/api/login", {body: {username: "komla", password: PASSWORD}})).status, 429);
});

test("writes from another site are refused", async () => {
  const response = await call(env, "/api/entries", {cookie: admin, body: {}, headers: {origin: "https://evil.example"}});
  assert.equal(response.status, 403);
});

test("members get nothing until the administrator gives them access", async () => {
  const id = await addMember("komla", 0);
  const cookie = await signIn("komla");
  assert.equal(await (await call(env, "/", {cookie})).text(), "PAGE:denied");
  assert.equal((await call(env, "/api/data", {cookie})).status, 403);
  assert.equal((await save(cookie, {kind: "expense", date: today, amount: 1000, categoryId: 1, payment: "cash"})).status, 403);
  assert.equal((await call(env, "/api/categories", {cookie, body: {name: "Divers", kind: "expense"}})).status, 403);
  // Only the administrator manages accounts.
  assert.equal((await call(env, "/api/users", {cookie})).status, 403);

  assert.equal((await setAccess(id, 1, 1)).status, 200);
  assert.equal(await (await call(env, "/", {cookie})).text(), "PAGE:app");
  assert.equal((await data(cookie)).me.admin, false);
  assert.equal((await data(admin)).me.admin, true);
});

test("the administrator manages accounts", async () => {
  const id = await addMember("komla", 1);
  assert.equal((await call(env, "/api/users", {cookie: admin, body: {action: "save", name: "Autre", username: "KOMLA", password: PASSWORD, access: 1}})).status, 409);
  assert.match(await errorOf(await call(env, "/api/users", {cookie: admin, body: {action: "save", name: "Autre", username: "a b", password: PASSWORD}})), /identifiant/);
  assert.match(await errorOf(await call(env, "/api/users", {cookie: admin, body: {action: "save", name: "Autre", username: "afi", password: "court"}})), /10 caractères/);
  const list = await (await call(env, "/api/users", {cookie: admin})).json() as {users: Array<Record<string, unknown>>};
  assert.equal(list.users.length, 2);
  assert.equal("password_hash" in list.users[0], false);

  // A new password and a disabled account close the member's sessions.
  let cookie = await signIn("komla");
  assert.equal((await call(env, "/api/users", {cookie: admin, body: {action: "password", id, password: "nouveau-mot-2026"}})).status, 200);
  assert.equal((await call(env, "/api/data", {cookie})).status, 401);
  cookie = await signIn("komla", "nouveau-mot-2026");
  assert.equal((await call(env, "/api/users", {cookie: admin, body: {action: "active", id, active: false}})).status, 200);
  assert.equal((await call(env, "/api/data", {cookie})).status, 401);
  assert.equal((await call(env, "/api/login", {body: {username: "komla", password: "nouveau-mot-2026"}})).status, 401);

  // The administrator keeps every project and cannot lock themselves out.
  const adminId = (db.prepare("SELECT id FROM users WHERE role='admin'").get() as {id: number}).id;
  assert.equal((await setAccess(adminId, 1, 0)).status, 400);
  assert.equal(((await (await call(env, "/api/projects", {cookie: admin})).json()) as {projects: unknown[]}).projects.length, 4);
  assert.equal((await call(env, "/api/users", {cookie: admin, body: {action: "active", id: adminId, active: false}})).status, 400);
});

test("entries: own view, full view, category kind, project suggestions", async () => {
  await addMember("komla", 1);
  await addMember("afi", 2);
  const komla = await signIn("komla"), afi = await signIn("afi");
  const material = await category(komla, "Matériel solaire"), sales = await category(komla, "Vente de packs");
  assert.equal((await save(komla, {kind: "expense", date: today, amount: "150 000", categoryId: material, payment: "cash", label: "Panneaux", project: "Chantier Agoè"})).status, 200);
  assert.match(await errorOf(await save(komla, {kind: "income", date: today, amount: 5000, categoryId: material, payment: "cash"})), /catégorie de revenu/);
  assert.equal((await save(afi, {kind: "income", date: today, amount: 900000, categoryId: sales, payment: "bank"})).status, 200);
  assert.equal((await save(afi, {kind: "income", date: today, amount: 900000, categoryId: 999, payment: "bank"})).status, 400);

  const own = await data(komla);
  assert.equal(own.seesAll, false);
  assert.deepEqual(own.entries.map(e => [e.amount, e.user, e.label, e.project]), [[150000, "Membre komla", "Panneaux", "Chantier Agoè"]]);
  assert.deepEqual(own.sites, ["Chantier Agoè"]);
  const all = await data(afi);
  assert.equal(all.seesAll, true);
  assert.equal(all.entries.length, 2);
});

test("members add categories without duplicates", async () => {
  await addMember("komla", 1);
  const cookie = await signIn("komla");
  const add = async (name: string, kind = "expense") => await (await call(env, "/api/categories", {cookie, body: {name, kind}})).json() as {category: {id: number; name: string}; error?: string};
  const first = await add("  Outillage ");
  assert.equal(first.category.name, "Outillage");
  assert.equal((await add("OUTILLAGE")).category.id, first.category.id);
  assert.notEqual((await add("Outillage", "income")).category.id, first.category.id);
  assert.match((await add("x")).error!, /2 caractères/);
  assert.ok((await data(cookie)).categories.some(c => c.name === "Outillage"));
});

test("receipts: photos or PDF, linked only by their uploader, shown only to allowed users", async () => {
  await addMember("komla", 1);
  await addMember("afi", 1);
  const komla = await signIn("komla"), afi = await signIn("afi");
  const upload = async (cookie: string, type: string, body = "abcd") => call(env, "/api/receipts", {cookie, raw: body, headers: {"content-type": type, "content-length": String(body.length), "x-file-name": "re%C3%A7u.jpg"}});
  assert.equal((await upload(komla, "video/mp4")).status, 415);
  const photo = (await (await upload(komla, "image/jpeg")).json() as {file: {id: string; name: string}}).file;
  assert.equal(photo.name, "reçu.jpg");
  const material = await category(komla, "Matériel solaire");
  const entry = (receiptId: string) => ({kind: "expense", date: today, amount: 2000, categoryId: material, payment: "cash", receiptId, receiptName: "reçu.jpg"});
  assert.equal((await save(afi, entry(photo.id))).status, 400);
  assert.equal((await save(komla, entry(crypto.randomUUID()))).status, 400);
  assert.equal((await save(komla, entry(photo.id))).status, 200);
  assert.equal((await data(komla)).entries[0].receipt_id, photo.id);
  const komlaView = await call(env, "/api/receipts/" + photo.id, {cookie: komla});
  assert.equal(komlaView.status, 200);
  assert.equal(await komlaView.text(), "abcd");
  assert.equal((await call(env, "/api/receipts/" + photo.id, {cookie: afi})).status, 404);
  assert.equal((await call(env, "/api/receipts/" + photo.id, {cookie: admin})).status, 200);
  assert.equal((await call(env, "/api/receipts/" + photo.id)).status, 401);
  assert.equal(objects.size, 1);
});

test("cash boxes: each member has one, deposits reach the general box once confirmed, all traceable", async () => {
  const komlaId = await addMember("komla", 1);
  await addMember("afi", 1);
  const komla = await signIn("komla"), afi = await signIn("afi");
  const sales = await category(komla, "Vente de packs"), transport = await category(komla, "Transport");
  // Komla collects 300 000 and spends 20 000: his box holds 280 000.
  await save(komla, {kind: "income", date: today, amount: 300000, categoryId: sales, payment: "cash"});
  await save(komla, {kind: "expense", date: today, amount: 20000, categoryId: transport, payment: "cash"});
  // A member cannot use the general box.
  assert.equal((await save(komla, {kind: "expense", date: today, amount: 1000, categoryId: transport, payment: "cash", box: "general"})).status, 403);
  let k = await data(komla);
  assert.deepEqual(k.boxes.mine, {balance: 280000, pendingOut: 0, pendingIn: 0});
  assert.equal(k.boxes.general, null);
  assert.deepEqual(k.boxes.members, []);

  // He deposits 250 000: it leaves his box at once and waits for a manager's confirmation.
  const transfer = (cookie: string, body: Record<string, unknown>) => call(env, "/api/transfers", {cookie, body: {date: today, payment: "cash", ...body}});
  assert.equal((await transfer(komla, {type: "deposit", amount: "250 000"})).status, 200);
  k = await data(komla);
  assert.deepEqual(k.boxes.mine, {balance: 30000, pendingOut: 250000, pendingIn: 0});
  assert.equal(k.transfers[0].canDecide, false);
  let a = await data(admin);
  assert.deepEqual(a.boxes.general, {balance: 0, pendingOut: 0, pendingIn: 250000});
  assert.deepEqual(a.boxes.members.map(m => [m.name, m.balance]), [["Membre afi", 0], ["Membre komla", 30000], ["Rachade Issaka", 0]]);
  const id = a.transfers[0].id;
  assert.equal(a.transfers[0].canDecide, true);
  // Another member cannot confirm it; the manager does, once.
  assert.equal((await call(env, "/api/transfers/decide", {cookie: afi, body: {id, accept: true}})).status, 403);
  assert.equal((await call(env, "/api/transfers/decide", {cookie: admin, body: {id, accept: true}})).status, 200);
  assert.equal((await call(env, "/api/transfers/decide", {cookie: admin, body: {id, accept: false}})).status, 409);
  a = await data(admin);
  assert.deepEqual(a.boxes.general, {balance: 250000, pendingOut: 0, pendingIn: 0});
  assert.deepEqual([a.transfers[0].status, a.transfers[0].from_name, a.transfers[0].to_name, a.transfers[0].decided_name], ["confirmed", "Membre komla", null, "Rachade Issaka"]);

  // The manager spends from the general box and hands 40 000 to Afi; only Afi can confirm, and a refusal returns the money.
  assert.equal((await save(admin, {kind: "expense", date: today, amount: 50000, categoryId: transport, payment: "cash", box: "general"})).status, 200);
  assert.equal((await transfer(komla, {type: "handout", amount: 1000, userId: komlaId})).status, 403);
  const afiId = (db.prepare("SELECT id FROM users WHERE username='afi'").get() as {id: number}).id;
  assert.equal((await transfer(admin, {type: "handout", amount: 40000, userId: afiId})).status, 200);
  const handout = (await data(afi)).transfers[0];
  assert.equal(handout.canDecide, true);
  assert.equal((await call(env, "/api/transfers/decide", {cookie: admin, body: {id: handout.id, accept: true}})).status, 403);
  assert.equal((await call(env, "/api/transfers/decide", {cookie: afi, body: {id: handout.id, accept: false}})).status, 200);
  assert.deepEqual((await data(admin)).boxes.general, {balance: 200000, pendingOut: 0, pendingIn: 0});
  assert.equal((await data(afi)).boxes.mine.balance, 0);
  // A member's list shows the entries and transfers of their own box only.
  assert.equal((await data(afi)).entries.length, 0);
  assert.equal((await data(afi)).transfers.length, 1);
});

test("customers: quotes, payments linked to a quote and what remains owed", async () => {
  await addMember("komla", 1);
  const komla = await signIn("komla");
  const client = await call(env, "/api/clients", {cookie: komla, body: {name: "  Famille   Mensah ", phone: "+228 90 00 00 00", place: "Agoè"}});
  assert.equal(client.status, 200);
  const clientId = (await client.json() as {id: number}).id;
  const quote = (body: Record<string, unknown>) => call(env, "/api/quotes", {cookie: komla, body: {clientId, date: today, ...body}});
  const q1 = (await (await quote({reference: "D-2026-014", title: "Kit solaire 3 kW", amount: "1 500 000"})).json() as {id: number}).id;
  assert.equal((await quote({reference: "d-2026-014", amount: 1000})).status, 409);
  assert.equal((await quote({reference: "D-2026-015", amount: 0})).status, 400);
  const q2 = (await (await quote({reference: "D-2026-015", amount: 200000})).json() as {id: number}).id;

  const sales = await category(komla, "Vente de packs");
  const pay = (amount: number, quoteId: number) => save(komla, {kind: "income", date: today, amount, categoryId: sales, payment: "flooz", quoteId});
  assert.equal((await pay(500000, q1)).status, 200);
  assert.match(await errorOf(await pay(1200000, q1)), /ne doit plus que 1 000 000 FCFA/);
  assert.equal((await pay(1000000, q1)).status, 200);
  // The payment also lands in Komla's cash box.
  assert.equal((await data(komla)).boxes.mine.balance, 1500000);
  assert.equal((await data(komla)).entries[0].quote_ref, "D-2026-014");

  type Clients = {clients: Array<{name: string; due: number; paid: number; quotes: Array<{reference: string; due: number; paid: number; status: string}>}>};
  let list = await (await call(env, "/api/clients", {cookie: komla})).json() as Clients;
  assert.equal(list.clients[0].name, "Famille Mensah");
  assert.equal(list.clients[0].due, 200000);
  assert.deepEqual(list.clients[0].quotes.map(q => [q.reference, q.paid, q.due]), [["D-2026-015", 0, 200000], ["D-2026-014", 1500000, 0]]);

  // Only a manager cancels a quote; a cancelled quote owes nothing and takes no payment.
  assert.equal((await call(env, "/api/quotes/cancel", {cookie: komla, body: {id: q2}})).status, 403);
  assert.equal((await call(env, "/api/quotes/cancel", {cookie: admin, body: {id: q2}})).status, 200);
  assert.equal((await pay(1000, q2)).status, 400);
  list = await (await call(env, "/api/clients", {cookie: admin})).json() as Clients;
  assert.equal(list.clients[0].due, 0);
  // Members without access see no customers.
  await addMember("afi", 0);
  assert.equal((await call(env, "/api/clients", {cookie: await signIn("afi")})).status, 403);
});

test("projects: each one has its own entries, boxes, customers and quotes; members only open the projects given to them", async () => {
  type Projects = {projects: Array<{id: number; name: string; access: number}>};
  const zedeka = (db.prepare("SELECT id FROM projects WHERE name='Zedeka'").get() as {id: number}).id;
  // Komla keeps his own box in TES-HOME and manages Zedeka; Afi only works on TES-HOME.
  const komlaId = await addMember("komla", 1, {1: 1, [zedeka]: 2});
  await addMember("afi", 1);
  const komla = await signIn("komla"), afi = await signIn("afi");
  const list = await (await call(env, "/api/projects", {cookie: komla})).json() as Projects;
  assert.deepEqual(list.projects.map(p => [p.name, p.access]), [["TES-HOME", 1], ["Zedeka", 2]]);

  const sales = await category(komla, "Vente de packs");
  assert.equal((await save(komla, {kind: "income", date: today, amount: 100000, categoryId: sales, payment: "cash", project: "Station Lomé"}, zedeka)).status, 200);
  assert.equal((await save(komla, {kind: "income", date: today, amount: 7000, categoryId: sales, payment: "cash"})).status, 200);
  // A manager in Zedeka is not a manager in TES-HOME.
  assert.equal((await save(komla, {kind: "income", date: today, amount: 1, categoryId: sales, payment: "cash", box: "general"})).status, 403);
  assert.equal((await save(komla, {kind: "income", date: today, amount: 1, categoryId: sales, payment: "cash", box: "general"}, zedeka)).status, 200);

  const z = await data(komla, zedeka), t = await data(komla);
  assert.equal(z.seesAll, true);
  assert.equal(t.seesAll, false);
  assert.deepEqual(z.entries.map(e => e.amount), [1, 100000]);
  assert.deepEqual(t.entries.map(e => e.amount), [7000]);
  assert.equal(z.boxes.mine.balance, 100000);
  assert.equal(t.boxes.mine.balance, 7000);
  assert.deepEqual(z.sites, ["Station Lomé"]);
  assert.deepEqual(t.sites, []);
  // In Zedeka, the boxes that can receive cash are Komla's and the administrator's: Afi is not on the project.
  assert.deepEqual(z.boxes.members.filter(m => m.canReceive).map(m => m.name), ["Membre komla", "Rachade Issaka"]);
  const afiId = (db.prepare("SELECT id FROM users WHERE username='afi'").get() as {id: number}).id;
  assert.equal((await call(env, "/api/transfers", {cookie: komla, project: zedeka, body: {type: "handout", amount: 1000, userId: afiId, date: today, payment: "cash"}})).status, 400);

  // Afi cannot open Zedeka, nor send anything to it.
  assert.equal((await call(env, "/api/data", {cookie: afi, project: zedeka})).status, 403);
  assert.equal((await save(afi, {kind: "income", date: today, amount: 1, categoryId: sales, payment: "cash"}, zedeka)).status, 403);
  assert.equal((await call(env, "/api/data", {cookie: afi, project: 999})).status, 403);
  assert.equal((await call(env, "/api/data", {cookie: afi, headers: {"x-project": ""}})).status, 403);

  // Customers and quote numbers are per project: the same number can exist in two projects, but a quote is paid in its own project.
  const client = async (project: number) => (await (await call(env, "/api/clients", {cookie: komla, project, body: {name: "Client " + project}})).json() as {id: number}).id;
  const cz = await client(zedeka), ct = await client(1);
  const quote = async (clientId: number, project: number) => call(env, "/api/quotes", {cookie: komla, project, body: {clientId, reference: "D-001", amount: 50000, date: today}});
  assert.equal((await quote(cz, zedeka)).status, 200);
  assert.equal((await quote(ct, 1)).status, 200);
  assert.equal((await quote(ct, zedeka)).status, 404);
  const zq = db.prepare("SELECT id FROM quotes WHERE client_id=?").get(cz) as {id: number};
  assert.equal((await save(komla, {kind: "income", date: today, amount: 1000, categoryId: sales, payment: "cash", quoteId: zq.id})).status, 400);
  type Clients = {clients: Array<{name: string}>};
  assert.deepEqual((await (await call(env, "/api/clients", {cookie: komla, project: zedeka})).json() as Clients).clients.map(c => c.name), [`Client ${zedeka}`]);
  assert.deepEqual((await (await call(env, "/api/clients", {cookie: afi})).json() as Clients).clients.map(c => c.name), ["Client 1"]);

  // Taking Komla off Zedeka closes it to him; his entries stay in the project.
  assert.equal((await setAccess(komlaId, zedeka, 0)).status, 200);
  assert.equal((await call(env, "/api/data", {cookie: komla, project: zedeka})).status, 403);
  assert.equal((await data(admin, zedeka)).entries.length, 2);
});

test("the administrator adds, renames and archives projects", async () => {
  const project = (body: Record<string, unknown>, cookie = admin) => call(env, "/api/projects", {cookie, body});
  const created = await project({action: "save", name: "  Solaire   Kara ", color: "#3b82f6"});
  assert.equal(created.status, 200);
  const id = (await created.json() as {id: number}).id;
  assert.equal((await project({action: "save", name: "zedeka"})).status, 409);
  assert.match(await errorOf(await project({action: "save", name: "x"})), /2 caractères/);
  assert.equal((await project({action: "save", id, name: "Solaire Kara Nord"})).status, 200);
  const users = await (await call(env, "/api/users", {cookie: admin})).json() as {projects: Array<{id: number; name: string; active: number}>};
  assert.ok(users.projects.some(p => p.id === id && p.name === "Solaire Kara Nord"));

  const komlaId = await addMember("komla", 1, {[id]: 1});
  const komla = await signIn("komla");
  assert.equal((await project({action: "save", name: "Pirate"}, komla)).status, 403);
  assert.equal((await data(komla, id)).projectId, id);
  // An archived project can no longer be opened; a member with no other project is shown the « no access » page.
  assert.equal((await project({action: "active", id, active: false})).status, 200);
  assert.equal((await call(env, "/api/data", {cookie: komla, project: id})).status, 403);
  assert.equal(await (await call(env, "/", {cookie: komla})).text(), "PAGE:denied");
  assert.equal((await project({action: "active", id, active: true})).status, 200);
  assert.equal(await (await call(env, "/", {cookie: komla})).text(), "PAGE:app");
  assert.ok(komlaId);
});

test("existing data and access move to TES-HOME when projects arrive", () => {
  // A database as it was before projects: one member with access, one entry and one quote.
  const old = new DatabaseSync(":memory:");
  const migration = (name: string) => readFileSync(new URL("../migrations/" + name, import.meta.url), "utf8");
  old.exec(migration("0001_init.sql"));
  const now = "2026-12-03T10:00:00.000Z";
  old.exec(`INSERT INTO users(username,name,role,access,password_hash,password_salt,created_at,updated_at) VALUES
    ('rachade','Rachade','admin',2,'h','s','${now}','${now}'),('komla','Komla','member',1,'h','s','${now}','${now}'),('afi','Afi','member',0,'h','s','${now}','${now}');
    INSERT INTO entries(kind,date,amount,category_id,payment,user_id,box_user_id,created_at,updated_at) VALUES ('expense','2026-12-03',5000,1,'cash',2,2,'${now}','${now}');
    INSERT INTO clients(name,created_by,created_at,updated_at) VALUES ('Famille Mensah',2,'${now}','${now}');
    INSERT INTO quotes(client_id,reference,amount,date,created_by,created_at) VALUES (1,'D-001',1000,'2026-12-03',2,'${now}');`);
  old.exec(migration("0002_projects.sql"));
  assert.deepEqual(old.prepare("SELECT name FROM projects ORDER BY id").all().map(r => r.name), ["TES-HOME", "Zedeka", "GreenInvert", "Point de recharge"]);
  assert.deepEqual(old.prepare("SELECT project_id,user_id,access FROM project_members").all().map(r => ({...r})), [{project_id: 1, user_id: 2, access: 1}]);
  for (const table of ["entries", "clients", "quotes"]) assert.equal((old.prepare(`SELECT project_id FROM ${table}`).get() as {project_id: number}).project_id, 1, table);
});

test("box statement: money in, money out, what remains after each line, and who recorded it", async () => {
  const komlaId = await addMember("komla", 1);
  const afiId = await addMember("afi", 1);
  const komla = await signIn("komla"), afi = await signIn("afi");
  const sales = await category(komla, "Vente de packs"), transport = await category(komla, "Transport");
  await save(komla, {kind: "income", date: today, amount: 300000, categoryId: sales, payment: "cash", label: "Kit Mensah"});
  await save(komla, {kind: "expense", date: today, amount: 20000, categoryId: transport, payment: "cash"});
  await call(env, "/api/transfers", {cookie: komla, body: {type: "deposit", amount: 250000, date: today, payment: "cash"}});
  type Statement = {name: string; totalIn: number; totalOut: number; balance: number; pendingIn: number; lines: Array<{label: string; in: number; out: number; balance: number; by: string; pending: boolean}>};
  const read = async (cookie: string, box: string | number) => call(env, "/api/statement?box=" + box, {cookie});

  const mine = await (await read(komla, komlaId)).json() as Statement;
  assert.equal(mine.name, "Caisse de Membre komla");
  assert.deepEqual(mine.lines.map(l => [l.label, l.in, l.out, l.balance, l.by]), [
    ["Kit Mensah", 300000, 0, 300000, "Membre komla"],
    ["Transport", 0, 20000, 280000, "Membre komla"],
    ["Remis à la caisse générale", 0, 250000, 30000, "Membre komla"],
  ]);
  assert.deepEqual([mine.totalIn, mine.totalOut, mine.balance], [300000, 270000, 30000]);

  // A member reads only their own box; the administrator reads any.
  assert.equal((await read(komla, "general")).status, 403);
  assert.equal((await read(afi, komlaId)).status, 403);
  assert.equal((await read(afi, afiId)).status, 200);
  assert.equal((await read(admin, 999)).status, 404);
  assert.equal((await read(admin, "x")).status, 400);

  // The deposit waits on the general box side until it is confirmed.
  let general = await (await read(admin, "general")).json() as Statement;
  assert.deepEqual([general.balance, general.pendingIn, general.lines[0].pending], [0, 250000, true]);
  const id = (await data(admin)).transfers[0].id;
  await call(env, "/api/transfers/decide", {cookie: admin, body: {id, accept: true}});
  general = await (await read(admin, "general")).json() as Statement;
  assert.deepEqual(general.lines.map(l => [l.label, l.in, l.balance, l.by]), [["Reçu de la caisse de Membre komla", 250000, 250000, "Membre komla"]]);
  // Each project has its own statement.
  assert.equal((await (await call(env, "/api/statement?box=general", {cookie: admin, project: 2})).json() as Statement).lines.length, 0);
});

test("the administrator deletes an entry: it leaves the lists, the cash box and the quote, and is kept with who deleted it", async () => {
  const komlaId = await addMember("komla", 2);
  const komla = await signIn("komla");
  const transport = await category(komla, "Transport"), sales = await category(komla, "Vente de packs");
  await save(komla, {kind: "expense", date: today, amount: 20000, categoryId: transport, payment: "cash", label: "Carburant"});
  const client = await (await call(env, "/api/clients", {cookie: komla, body: {name: "Cliente Paristone"}})).json() as {id: number};
  const quote = await (await call(env, "/api/quotes", {cookie: komla, body: {clientId: client.id, reference: "D-1", subject: "6kva", amount: 500000, date: today}})).json() as {id: number};
  assert.ok(quote.id, JSON.stringify(quote));
  await save(komla, {kind: "income", date: today, amount: 150000, categoryId: sales, payment: "cash", label: "Acompte", quoteId: quote.id});
  const [payment, fuel] = (await data(admin)).entries as Array<{id: number}>;
  const del = (cookie: string, id: unknown, project = 1) => call(env, "/api/entries/delete", {cookie, body: {id}, project});

  // Only the administrator, and only in the entry's project.
  assert.equal((await del(komla, fuel.id)).status, 403);
  assert.equal((await del(admin, fuel.id, 2)).status, 404);
  assert.equal((await del(admin, "x")).status, 400);
  assert.equal((await data(komla)).boxes.mine.balance, 130000);

  assert.equal((await del(admin, fuel.id)).status, 200);
  assert.equal((await del(admin, fuel.id)).status, 404);
  const after = await data(admin);
  assert.deepEqual(after.entries.map(e => e.id), [payment.id]);
  assert.equal(after.boxes.members.find(m => m.id === komlaId)!.balance, 150000);
  const statement = await (await call(env, "/api/statement?box=" + komlaId, {cookie: admin})).json() as {lines: Array<{id: number}>};
  assert.deepEqual(statement.lines.map(l => l.id), [payment.id]);
  const row = db.prepare("SELECT deleted_at IS NOT NULL AS gone,deleted_by FROM entries WHERE id=?").get(fuel.id) as {gone: number; deleted_by: number};
  assert.deepEqual({...row}, {gone: 1, deleted_by: 1});

  // A deleted customer payment is owed again.
  assert.equal((await del(admin, payment.id)).status, 200);
  const clients = await (await call(env, "/api/clients", {cookie: admin})).json() as {clients: Array<{quotes: Array<{due: number}>}>};
  assert.equal(clients.clients[0].quotes[0].due, 500000);
});
