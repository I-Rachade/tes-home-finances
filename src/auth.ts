// Accounts and sessions: username + password (PBKDF2), a random session token in an HttpOnly cookie.
// The cookie is always Secure (required by the __Host- prefix); browsers accept it on http://localhost for local tests.
import type {Env} from "./env.ts";

const COOKIE = "__Host-tes_finances";
const SESSION_MS = 30 * 24 * 60 * 60 * 1000;
// Cloudflare Workers cap PBKDF2 at 100 000 iterations.
const PBKDF2_ITERATIONS = 100_000;
/** Failed sign-ins allowed per network address in LOGIN_WINDOW_MS. */
const LOGIN_LIMIT = 10;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;

const encoder = new TextEncoder();
const hex = (data: Uint8Array) => Array.from(data, byte => byte.toString(16).padStart(2, "0")).join("");
const randomHex = (bytes: number) => hex(crypto.getRandomValues(new Uint8Array(bytes)));
export const digest = async (value: string) => hex(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value))));

export type User = {id: number; username: string; name: string; color: string; role: "admin" | "member"; access: number};

export async function hashPassword(password: string, salt: string) {
  const key = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({name: "PBKDF2", hash: "SHA-256", salt: encoder.encode(salt), iterations: PBKDF2_ITERATIONS}, key, 256);
  return hex(new Uint8Array(bits));
}

/** A new salt and the matching hash, ready to store. */
export async function passwordRecord(password: string) {
  const salt = randomHex(16);
  return {salt, hash: await hashPassword(password, salt)};
}

/** Compares two strings in constant time. */
export function sameText(a: string, b: string) {
  const x = encoder.encode(a), y = encoder.encode(b);
  let difference = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) difference |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return difference === 0;
}

function cookieToken(request: Request) {
  const token = request.headers.get("cookie")?.split(";").map(part => part.trim()).find(part => part.startsWith(COOKIE + "="))?.slice(COOKIE.length + 1);
  return token && /^[a-f0-9]{64}$/.test(token) ? token : null;
}


/** The signed-in, still active user of a request, or null. */
export async function currentUser(env: Env, request: Request): Promise<User | null> {
  const token = cookieToken(request);
  if (!token) return null;
  return await env.DB.prepare(
    "SELECT u.id,u.username,u.name,u.color,u.role,u.access FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires_at>? AND u.active=1",
  ).bind(await digest(token), Date.now()).first<User>();
}

/** Opens a session for a user and returns the cookie header. */
export async function openSession(env: Env, request: Request, userId: number) {
  const token = randomHex(32), now = Date.now();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM sessions WHERE expires_at<?").bind(now),
    env.DB.prepare("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES (?,?,?)").bind(await digest(token), userId, now + SESSION_MS),
    env.DB.prepare("UPDATE users SET last_login_at=? WHERE id=?").bind(new Date(now).toISOString(), userId),
  ]);
  return `${COOKIE}=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${SESSION_MS / 1000}; Secure`;
}

/** Counts a sign-in attempt for this network address; false once the limit is reached. */
export async function allowAttempt(env: Env, request: Request) {
  const key = await digest("login:" + (request.headers.get("cf-connecting-ip") || "unknown")), now = Date.now();
  const row = await env.DB.prepare("SELECT count,reset_at FROM login_limits WHERE key=?").bind(key).first<{count: number; reset_at: number}>();
  return !row || row.reset_at < now || row.count < LOGIN_LIMIT;
}
export async function recordFailure(env: Env, request: Request) {
  const key = await digest("login:" + (request.headers.get("cf-connecting-ip") || "unknown")), now = Date.now();
  await env.DB.prepare(
    "INSERT INTO login_limits(key,count,reset_at) VALUES (?,1,?) ON CONFLICT(key) DO UPDATE SET count=CASE WHEN reset_at<? THEN 1 ELSE count+1 END, reset_at=CASE WHEN reset_at<? THEN excluded.reset_at ELSE reset_at END",
  ).bind(key, now + LOGIN_WINDOW_MS, now, now).run();
}

/** A session cookie for a correct username/password pair of an active account, "limited" after too many failures, or null. */
export async function login(env: Env, request: Request, username: string, password: string): Promise<string | "limited" | null> {
  if (!await allowAttempt(env, request)) return "limited";
  const account = await env.DB.prepare("SELECT id,password_hash,password_salt,active FROM users WHERE username=?")
    .bind(username).first<{id: number; password_hash: string; password_salt: string; active: number}>();
  // Hash even for unknown usernames so response times do not reveal which accounts exist.
  const candidate = await hashPassword(password.slice(0, 256), account?.password_salt ?? "unknown-account");
  if (!account || !account.active || !sameText(candidate, account.password_hash)) {
    await recordFailure(env, request);
    return null;
  }
  return openSession(env, request, account.id);
}

/** Deletes the current session and returns a cookie header that clears it in the browser. */
export async function logout(env: Env, request: Request) {
  const token = cookieToken(request);
  if (token) await env.DB.prepare("DELETE FROM sessions WHERE token_hash=?").bind(await digest(token)).run();
  return `${COOKIE}=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0; Secure`;
}

/** Signs a user out on every device, e.g. after a new password or when the account is disabled. */
export async function endSessions(env: Env, userId: number) {
  await env.DB.prepare("DELETE FROM sessions WHERE user_id=?").bind(userId).run();
}
