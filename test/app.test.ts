import {test, beforeEach} from "node:test";
import assert from "node:assert/strict";
import type {DatabaseSync} from "node:sqlite";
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
async function addMember(username: string, access: number) {
  const response = await call(env, "/api/users", {cookie: admin, body: {action: "save", name: "Membre " + username, username, password: PASSWORD, access}});
  assert.equal(response.status, 200, await response.clone().text());
  return (await response.json() as {id: number}).id;
}
async function signIn(username: string, password = PASSWORD) {
  const response = await call(env, "/api/login", {body: {username, password}});
  assert.equal(response.status, 200, await response.clone().text());
  return cookieOf(response);
}
type Box = {balance: number; pendingOut: number; pendingIn: number};
type Data = {boxes: {mine: Box; general: Box | null; members: Array<Box & {id: number; name: string}>}; transfers: Array<{id: number; status: string; canDecide: boolean; amount: number; from_name: string | null; to_name: string | null; decided_name: string | null}>; categories: Array<{id: number; name: string; kind: string}>; entries: Array<Record<string, unknown>>; projects: string[]; seesAll: boolean; me: {admin: boolean}};
const data = async (cookie: string) => await (await call(env, "/api/data", {cookie})).json() as Data;
const category = async (cookie: string, name: string) => (await data(cookie)).categories.find(c => c.name === name)!.id;
const save = (cookie: string, body: Record<string, unknown>) => call(env, "/api/entries", {cookie, body});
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

  assert.equal((await call(env, "/api/users", {cookie: admin, body: {action: "save", id, name: "Membre komla", username: "komla", access: 1}})).status, 200);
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

  // The administrator keeps full access and cannot lock themselves out.
  const adminId = (db.prepare("SELECT id FROM users WHERE role='admin'").get() as {id: number}).id;
  await call(env, "/api/users", {cookie: admin, body: {action: "save", id: adminId, name: "Rachade Issaka", username: "rachade", access: 0}});
  assert.equal((db.prepare("SELECT access FROM users WHERE id=?").get(adminId) as {access: number}).access, 2);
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
  assert.deepEqual(own.projects, ["Chantier Agoè"]);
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
