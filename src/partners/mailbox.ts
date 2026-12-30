// src/partners/mailbox.ts
// Lectura del buzón hola@miwebdeboda.com por IMAP para el seguimiento de socios. Solo lee: no
// envía ni marca nada. La contraseña está en ~/.socios/config.json (600), la pone el
// fundador con `pnpm partners:connect`; nunca en el repositorio.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { IncomingMail } from "./followup";

export const SOCIOS_DIR = join(homedir(), ".socios");
export const CONFIG_FILE = join(SOCIOS_DIR, "config.json");
export const THREADS_FILE = join(SOCIOS_DIR, "hilos.json");

export interface SociosConfig {
  imap?: { host: string; port: number; user: string; pass: string };
}

export function loadConfig(): SociosConfig {
  if (!existsSync(CONFIG_FILE)) return {};
  const raw = JSON.parse(readFileSync(CONFIG_FILE, "utf8")) as SociosConfig;
  return { imap: raw.imap };
}

/** Correos recibidos en hola@ desde `since`, de remitentes de los dominios dados. Solo lectura. */
export async function fetchMail(cfg: NonNullable<SociosConfig["imap"]>, since: Date, domains: string[]): Promise<IncomingMail[]> {
  const { ImapFlow } = await import("imapflow");
  const { simpleParser } = await import("mailparser");
  const client = new ImapFlow({ host: cfg.host, port: cfg.port, secure: true, auth: { user: cfg.user, pass: cfg.pass }, logger: false });
  const out: IncomingMail[] = [];
  await client.connect();
  try {
    const lock = await client.getMailboxLock("INBOX", { readOnly: true });
    try {
      const seen = new Set<number>();
      for (const d of domains) {
        const uids = ((await client.search({ from: d, since }, { uid: true })) || []) as number[];
        for (const uid of uids.slice(-50)) {
          if (seen.has(uid)) continue;
          seen.add(uid);
          const msg = await client.fetchOne(String(uid), { source: true }, { uid: true });
          if (!msg || !msg.source) continue;
          const p = await simpleParser(msg.source);
          out.push({
            messageId: p.messageId ?? null,
            inReplyTo: typeof p.inReplyTo === "string" ? p.inReplyTo : null,
            from: p.from?.value?.[0]?.address ?? p.from?.text ?? "",
            subject: p.subject ?? "",
            text: stripQuoted(p.text ?? ""),
            date: (p.date ?? new Date()).toISOString(),
          });
        }
      }
    } finally {
      lock.release();
    }
  } finally {
    await client.logout().catch(() => {});
  }
  return out.sort((a, b) => a.date.localeCompare(b.date));
}

/** Quita el texto citado del correo anterior («El … escribió:» y líneas con «>»). */
export function stripQuoted(text: string): string {
  const cut = text.search(/\n(El .{5,120} escribió:|On .{5,120} wrote:|-{2,} ?(Mensaje original|Original Message))/i);
  const body = cut > 0 ? text.slice(0, cut) : text;
  return body
    .split("\n")
    .filter((l) => !l.startsWith(">"))
    .join("\n")
    .trim()
    .slice(0, 8000);
}
