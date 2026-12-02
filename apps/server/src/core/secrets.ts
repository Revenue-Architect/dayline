import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { Tx, Db } from "../db/pool.js";
import { newId } from "./ids.js";

/** Envelope-encrypted secrets (spec §2, architecture §8). AES-256-GCM; key from DAYLINE_MASTER_KEY. */
export class SecretBox {
  private key: Buffer;
  constructor(masterKeyB64: string, readonly keyVersion = 1) {
    this.key = Buffer.from(masterKeyB64, "base64");
    if (this.key.length !== 32) throw new Error("DAYLINE_MASTER_KEY must decode to 32 bytes");
  }
  seal(plain: string): { ciphertext: Buffer; nonce: Buffer } {
    const nonce = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", this.key, nonce);
    const ct = Buffer.concat([c.update(plain, "utf8"), c.final(), c.getAuthTag()]);
    return { ciphertext: ct, nonce };
  }
  open(ciphertext: Buffer, nonce: Buffer): string {
    const tag = ciphertext.subarray(ciphertext.length - 16);
    const body = ciphertext.subarray(0, ciphertext.length - 16);
    const d = createDecipheriv("aes-256-gcm", this.key, nonce);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(body), d.final()]).toString("utf8");
  }
  async put(q: Tx | Db, workspaceId: string, kind: string, value: unknown): Promise<string> {
    const id = newId("sec");
    const { ciphertext, nonce } = this.seal(JSON.stringify(value));
    await q.query("insert into secrets(workspace_id,id,kind,ciphertext,nonce,key_version) values ($1,$2,$3,$4,$5,$6)", [workspaceId, id, kind, ciphertext, nonce, this.keyVersion]);
    return id;
  }
  /** Re-encrypt an existing secret in place (a rotated runtime credential keeps its row and references). */
  async replace(q: Tx | Db, workspaceId: string, id: string, value: unknown): Promise<void> {
    const { ciphertext, nonce } = this.seal(JSON.stringify(value));
    const r = await q.query("update secrets set ciphertext=$3, nonce=$4, key_version=$5 where workspace_id=$1 and id=$2", [workspaceId, id, ciphertext, nonce, this.keyVersion]);
    if (!r.rowCount) throw new Error("secret not found");
  }
  async get<T>(q: Tx | Db, workspaceId: string, id: string): Promise<T> {
    const r = await q.query<{ ciphertext: Buffer; nonce: Buffer }>("select ciphertext, nonce from secrets where workspace_id=$1 and id=$2", [workspaceId, id]);
    const row = r.rows[0];
    if (!row) throw new Error("secret not found");
    return JSON.parse(this.open(row.ciphertext, row.nonce)) as T;
  }
}
