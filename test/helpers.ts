// A D1 database on node:sqlite with the real migrations, an in-memory R2 bucket, and request helpers.
import {DatabaseSync, type SQLInputValue} from "node:sqlite";
import {readdirSync, readFileSync} from "node:fs";
import type {Env} from "../src/env.ts";
import {handle, type Pages} from "../src/handle.ts";

class Statement {
  db: DatabaseSync;
  sql: string;
  params: SQLInputValue[];
  constructor(db: DatabaseSync, sql: string, params: SQLInputValue[] = []) {
    this.db = db;
    this.sql = sql;
    this.params = params;
  }
  bind(...params: SQLInputValue[]) {
    return new Statement(this.db, this.sql, params);
  }
  async first<T>() {
    return (this.db.prepare(this.sql).get(...this.params) as T | undefined) ?? null;
  }
  async all<T>() {
    return {results: this.db.prepare(this.sql).all(...this.params) as T[], success: true};
  }
  async run() {
    const result = this.db.prepare(this.sql).run(...this.params);
    return {success: true, meta: {changes: Number(result.changes), last_row_id: Number(result.lastInsertRowid)}};
  }
}

export function createEnv(setupCode = "code-installation-2026") {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys=ON");
  const dir = new URL("../migrations/", import.meta.url);
  for (const file of readdirSync(dir).filter(name => name.endsWith(".sql")).sort()) db.exec(readFileSync(new URL(file, dir), "utf8"));
  const objects = new Map<string, {body: Uint8Array; httpMetadata?: {contentType?: string}; customMetadata?: Record<string, string>}>();
  const d1 = {
    prepare: (sql: string) => new Statement(db, sql),
    async batch(statements: Statement[]) {
      db.exec("BEGIN");
      try {
        const results = [];
        for (const statement of statements) results.push(await statement.run());
        db.exec("COMMIT");
        return results;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  };
  const bucket = {
    async put(key: string, value: ReadableStream, options: {httpMetadata?: {contentType?: string}; customMetadata?: Record<string, string>}) {
      objects.set(key, {body: new Uint8Array(await new Response(value).arrayBuffer()), ...options});
    },
    async head(key: string) {
      const object = objects.get(key);
      return object ? {size: object.body.byteLength, httpMetadata: object.httpMetadata, customMetadata: object.customMetadata} : null;
    },
    async get(key: string) {
      const object = objects.get(key);
      return object ? {...object, body: object.body} : null;
    },
  };
  const env = {DB: d1, RECEIPTS: bucket, SETUP_CODE: setupCode} as unknown as Env;
  return {env, db, objects};
}

export const ORIGIN = "https://finances.tes-home.com";
export const PAGES: Pages = {app: "PAGE:app", login: "PAGE:login", setup: "PAGE:setup", denied: "PAGE:denied"};

/** Sends a request to the app the way a browser on the site would. */
/** project: the project chosen in the page, sent as X-Project (1 is TES-HOME, the first project of the migrations). */
export function call(env: Env, path: string, init: {method?: string; body?: unknown; cookie?: string; headers?: Record<string, string>; raw?: BodyInit; project?: number} = {}) {
  const headers: Record<string, string> = {"x-project": String(init.project ?? 1), ...init.headers};
  if (init.cookie) headers.cookie = init.cookie;
  const method = init.method ?? (init.body !== undefined || init.raw !== undefined ? "POST" : "GET");
  if (method !== "GET") headers.origin ??= ORIGIN;
  let body: BodyInit | undefined = init.raw;
  if (init.body !== undefined) {
    body = JSON.stringify(init.body);
    headers["content-type"] = "application/json";
  }
  return handle(new Request(ORIGIN + path, {method, headers, body}), env, PAGES);
}

export function cookieOf(response: Response) {
  const pair = response.headers.get("set-cookie")?.split(";")[0];
  if (!pair) throw new Error("No cookie");
  return pair;
}
