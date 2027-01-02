// LINE公式アカウント「ABBY」からの送信口（2027-01-02 アビー）。
// 仕組み：Tadashiさんが OK した文面を、アビーが tad@seven-bros.com から abby@seven-bros.com へ
//   件名「[LINE送信] <送り先ID>」、本文＝送る文面 のメールで送る。
//   このルートを Vercel Cron が1分ごとに呼び、tad@ の「送信済み」フォルダ（＝本人のアカウントから
//   本当に送られたメールだけが入る場所）から未処理のものを探して LINE に送り、
//   送ったメールは「LINE送信済み」フォルダへ移す（二重送信を防ぐ）。
// 必要な環境変数（既存）：LINE_CHANNEL_ACCESS_TOKEN, ZOHO_SMTP_USER, ZOHO_SMTP_PASS
// 任意：CRON_SECRET（設定すると Vercel Cron 以外からの呼び出しを断る）
import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";
import nodemailer from "nodemailer";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const PREFIX = "[LINE送信]";
const DONE_FOLDER = "LINE送信済み";
const SENT_CANDIDATES = ["Sent", "送信済み", "Sent Items"];
const MAX_AGE_MS = 24 * 60 * 60 * 1000; // 1日より古いものは送らない

function authorized(req: Request): boolean {
  const s = (process.env.CRON_SECRET || "").trim();
  if (!s) return true;
  return req.headers.get("authorization") === `Bearer ${s}`;
}

async function pushLine(to: string, text: string): Promise<{ ok: boolean; status: number; body: string }> {
  const token = (process.env.LINE_CHANNEL_ACCESS_TOKEN || "").trim();
  const messages = [];
  for (let i = 0; i < text.length && messages.length < 5; i += 4900) {
    messages.push({ type: "text", text: text.slice(i, i + 4900) });
  }
  const r = await fetch("https://api.line.me/v2/bot/message/push", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ to, messages }),
  });
  return { ok: r.ok, status: r.status, body: (await r.text()).slice(0, 300) };
}

export async function GET(request: Request) {
  if (!authorized(request)) return new Response("unauthorized", { status: 401 });
  const user = (process.env.ZOHO_SMTP_USER || "").trim();
  const pass = (process.env.ZOHO_SMTP_PASS || "").trim();
  if (!user || !pass) return Response.json({ ok: false, error: "mail settings missing" }, { status: 500 });

  const client = new ImapFlow({ host: "imappro.zoho.com", port: 993, secure: true, auth: { user, pass }, logger: false });
  const results: { to: string; ok: boolean; status?: number; note?: string }[] = [];
  try {
    await client.connect();
    const boxes = await client.list();
    const sent =
      boxes.find((b) => b.specialUse === "\\Sent")?.path ||
      boxes.find((b) => SENT_CANDIDATES.includes(b.name))?.path ||
      "Sent";
    if (!boxes.some((b) => b.path === DONE_FOLDER)) {
      try { await client.mailboxCreate(DONE_FOLDER); } catch { /* 既にある */ }
    }
    const lock = await client.getMailboxLock(sent);
    try {
      const since = new Date(Date.now() - MAX_AGE_MS);
      // 件名の日本語を IMAP 検索に頼らず、直近1日分の件名をこちらで確かめる
      const uids = (await client.search({ since }, { uid: true })) || [];
      for (const uid of uids) {
        const head = await client.fetchOne(String(uid), { envelope: true }, { uid: true });
        if (!head || !(head.envelope?.subject || "").trim().startsWith(PREFIX)) continue;
        const msg = await client.fetchOne(String(uid), { source: true, envelope: true }, { uid: true });
        if (!msg || !msg.source) continue;
        const mail = await simpleParser(msg.source);
        const subject = (mail.subject || "").trim();
        if (!subject.startsWith(PREFIX)) continue;
        const to = subject.slice(PREFIX.length).trim().split(/\s+/)[0] || "";
        const sentAt = mail.date ? mail.date.getTime() : 0;
        if (!/^[CUR][0-9a-f]{32}$/.test(to)) {
          results.push({ to, ok: false, note: "送り先IDの形が違う" });
          await client.messageMove(String(uid), DONE_FOLDER, { uid: true });
          continue;
        }
        if (sentAt && Date.now() - sentAt > MAX_AGE_MS) continue;
        const text = (mail.text || "").replace(/\r\n/g, "\n").replace(/\n+$/, "").trim();
        if (!text) {
          results.push({ to, ok: false, note: "本文が空" });
          await client.messageMove(String(uid), DONE_FOLDER, { uid: true });
          continue;
        }
        // 先に移してから送る（途中で落ちても二重送信しない）
        await client.messageMove(String(uid), DONE_FOLDER, { uid: true });
        const r = await pushLine(to, text);
        results.push({ to, ok: r.ok, status: r.status, note: r.ok ? undefined : r.body });
        // 記録：送った内容（または失敗）を abby@ にメール（件名が [LINE] で始まるので「LINE記録」フォルダに入る）
        try {
          const mailer = nodemailer.createTransport({ host: "smtppro.zoho.com", port: 465, secure: true, auth: { user, pass } });
          await mailer.sendMail({
            from: `"ABBY LINE" <${user}>`,
            to: process.env.ABBY_MAIL_TO || "abby@seven-bros.com",
            subject: r.ok ? `[LINE] 送信しました → ${to}: ${text.replace(/\s+/g, " ").slice(0, 30)}` : `[LINE] 送信できませんでした → ${to}`,
            text: (r.ok ? "LINE に送りました。\n" : `LINE に送れませんでした（${r.status}）\n${r.body}\n`) + `送り先ID：${to}\n\n${text}\n`,
          });
        } catch { /* 記録に失敗しても送信は済んでいる */ }
      }
    } finally {
      lock.release();
    }
    await client.logout();
  } catch (e: any) {
    try { await client.logout(); } catch {}
    return Response.json({ ok: false, error: String(e?.message || e), results }, { status: 500 });
  }
  return Response.json({ ok: true, sent: results.filter((r) => r.ok).length, results });
}
