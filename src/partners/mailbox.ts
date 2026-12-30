// src/partners/mailbox.ts
// Entrada y salida del seguimiento de socios: el buzón hola@miwebdeboda.com por IMAP (leer
// respuestas), Resend para contestar (desde diego@mail.miwebdeboda.com con respuesta a hola@
// y copia oculta a hola@, para que el fundador lo tenga todo en su buzón) y Stripe para crear
// los códigos de las ofertas. Credenciales en ~/.socios/config.json (600), las pone
// `pnpm partners:connect`; nunca en el repositorio.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { IncomingMail } from "./followup";

export const SOCIOS_DIR = join(homedir(), ".socios");
export const CONFIG_FILE = join(SOCIOS_DIR, "config.json");
export const THREADS_FILE = join(SOCIOS_DIR, "hilos.json");

export interface SociosConfig {
  imap?: { host: string; port: number; user: string; pass: string };
  resendKey?: string;
  stripeKey?: string;
}

export function loadConfig(): SociosConfig {
  return existsSync(CONFIG_FILE) ? (JSON.parse(readFileSync(CONFIG_FILE, "utf8")) as SociosConfig) : {};
}

export const FROM = "Diego · miwebdeboda.com <diego@mail.miwebdeboda.com>";
export const INBOX_ADDRESS = "hola@miwebdeboda.com";

/** Correos recibidos en hola@ desde `since`, de remitentes de los dominios dados. */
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

export async function sendMail(
  key: string,
  m: { to: string; subject: string; text: string; inReplyTo?: string | null },
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const headers: Record<string, string> = {};
  if (m.inReplyTo) {
    headers["In-Reply-To"] = m.inReplyTo;
    headers["References"] = m.inReplyTo;
  }
  const res = await fetchImpl("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", "User-Agent": "miwebdeboda-socios" },
    body: JSON.stringify({ from: FROM, to: [m.to], bcc: [INBOX_ADDRESS], reply_to: INBOX_ADDRESS, subject: m.subject, text: m.text, headers }),
  });
  const body = (await res.json().catch(() => ({}))) as { id?: string; message?: string };
  if (!res.ok || !body.id) throw new Error(`Resend ${res.status}: ${body.message ?? "sin id"}`);
  return body.id;
}

/** Cupón + código promocional en Stripe (modo real). Devuelve el código. */
export async function createPromoCode(
  key: string,
  a: { code: string; percentOff: number; maxRedemptions: number | null; days: number; note: string },
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const post = async (path: string, params: Record<string, string>) => {
    const res = await fetchImpl(`https://api.stripe.com/v1/${path}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/x-www-form-urlencoded", "Stripe-Version": "2024-06-20" },
      body: new URLSearchParams(params).toString(),
    });
    const body = (await res.json()) as { id?: string; error?: { message?: string } };
    if (!res.ok || !body.id) throw new Error(`Stripe ${path}: ${body.error?.message ?? res.status}`);
    return body.id;
  };
  const expires = String(Math.floor(Date.now() / 1000) + a.days * 86_400);
  const limits: Record<string, string> = a.maxRedemptions ? { max_redemptions: String(a.maxRedemptions) } : {};
  const coupon = await post("coupons", { percent_off: String(a.percentOff), duration: "once", name: a.code.slice(0, 40), redeem_by: expires, "metadata[origen]": "socios", "metadata[nota]": a.note.slice(0, 200), ...limits });
  await post("promotion_codes", { coupon, code: a.code, expires_at: expires, "metadata[origen]": "socios", ...limits });
  return a.code;
}
