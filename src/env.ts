/** Bindings of the Worker, declared in wrangler.jsonc. */
export type Env = {
  DB: D1Database;
  RECEIPTS: R2Bucket;
  /** Secret code asked once, to create the administrator account on a fresh installation. */
  SETUP_CODE?: string;
};
