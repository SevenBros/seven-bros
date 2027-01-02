// LINE公式アカウント「ABBY」の Webhook 受け口。
// 受け取ったメッセージを abby@seven-bros.com にメールで届ける。
// 必要な環境変数（Vercel に Tadashiさんが登録）:
//   LINE_CHANNEL_SECRET, LINE_CHANNEL_ACCESS_TOKEN, ZOHO_SMTP_USER, ZOHO_SMTP_PASS
import crypto from "crypto";
import nodemailer from "nodemailer";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const MAIL_TO = process.env.ABBY_MAIL_TO || "abby@seven-bros.com";
const MAX_ATTACH = 15 * 1024 * 1024;

type LineEvent = {
  type: string;
  timestamp: number;
  source: { type: string; userId?: string; groupId?: string; roomId?: string };
  message?: {
    id: string;
    type: string;
    text?: string;
    fileName?: string;
    packageId?: string;
    stickerId?: string;
    title?: string;
    address?: string;
    latitude?: number;
    longitude?: number;
  };
};

function validSignature(body: string, signature: string | null): boolean {
  const secret = (process.env.LINE_CHANNEL_SECRET || "").trim();
  if (!secret || !signature) return false;
  const expected = crypto.createHmac("sha256", secret).update(body).digest();
  let given: Buffer;
  try {
    given = Buffer.from(signature, "base64");
  } catch {
    return false;
  }
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

async function lineGet(path: string): Promise<any | null> {
  const token = (process.env.LINE_CHANNEL_ACCESS_TOKEN || "").trim();
  if (!token) return null;
  try {
    const r = await fetch(`https://api.line.me${path}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    return r.ok ? await r.json() : null;
  } catch {
    return null;
  }
}

async function lineContent(messageId: string): Promise<{ data: Buffer; type: string } | null> {
  const token = (process.env.LINE_CHANNEL_ACCESS_TOKEN || "").trim();
  if (!token) return null;
  try {
    const r = await fetch(`https://api-data.line.me/v2/bot/message/${messageId}/content`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!r.ok) return null;
    const data = Buffer.from(await r.arrayBuffer());
    if (data.length > MAX_ATTACH) return null;
    return { data, type: r.headers.get("content-type") || "application/octet-stream" };
  } catch {
    return null;
  }
}

async function names(src: LineEvent["source"]) {
  let chat = "個別トーク";
  let sender = src.userId || "不明";
  if (src.type === "group" && src.groupId) {
    const g = await lineGet(`/v2/bot/group/${src.groupId}/summary`);
    chat = g?.groupName ? `グループ「${g.groupName}」` : "グループ";
    if (src.userId) {
      const m = await lineGet(`/v2/bot/group/${src.groupId}/member/${src.userId}`);
      if (m?.displayName) sender = m.displayName;
    }
  } else if (src.type === "room" && src.roomId) {
    chat = "複数人トーク";
    if (src.userId) {
      const m = await lineGet(`/v2/bot/room/${src.roomId}/member/${src.userId}`);
      if (m?.displayName) sender = m.displayName;
    }
  } else if (src.userId) {
    const p = await lineGet(`/v2/bot/profile/${src.userId}`);
    if (p?.displayName) sender = p.displayName;
  }
  return { chat, sender };
}

function extFor(type: string, msgType: string): string {
  if (type.includes("jpeg")) return "jpg";
  if (type.includes("png")) return "png";
  if (type.includes("gif")) return "gif";
  if (type.includes("mp4")) return "mp4";
  if (type.includes("m4a") || type.includes("aac")) return "m4a";
  return msgType === "image" ? "jpg" : "bin";
}

async function handle(ev: LineEvent, mailer: nodemailer.Transporter) {
  const { chat, sender } = await names(ev.source);
  const when = new Date(ev.timestamp).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" });
  const attachments: { filename: string; content: Buffer; contentType: string }[] = [];
  let summary = "";
  let body = "";

  if (ev.type === "message" && ev.message) {
    const m = ev.message;
    switch (m.type) {
      case "text":
        summary = m.text || "";
        body = m.text || "";
        break;
      case "image":
      case "video":
      case "audio":
      case "file": {
        const label = { image: "写真", video: "動画", audio: "音声", file: "ファイル" }[m.type];
        summary = `[${label}]${m.fileName ? " " + m.fileName : ""}`;
        const c = await lineContent(m.id);
        if (c) {
          attachments.push({
            filename: m.fileName || `${m.type}_${m.id}.${extFor(c.type, m.type)}`,
            content: c.data,
            contentType: c.type,
          });
          body = `${summary}（添付しています）`;
        } else {
          body = `${summary}（大きすぎるか、取得できなかったため添付なし）`;
        }
        break;
      }
      case "sticker":
        summary = "[スタンプ]";
        body = "[スタンプ]";
        break;
      case "location":
        summary = `[位置情報] ${m.title || m.address || ""}`;
        body = `${summary}\n${m.address || ""}\nhttps://maps.google.com/?q=${m.latitude},${m.longitude}`;
        break;
      default:
        summary = `[${m.type}]`;
        body = summary;
    }
  } else if (ev.type === "join") {
    summary = "ABBY がトークに参加しました";
    body = summary;
  } else if (ev.type === "leave") {
    summary = "ABBY がトークから外れました";
    body = summary;
  } else if (ev.type === "follow") {
    summary = "友だち追加されました";
    body = summary;
  } else if (ev.type === "unfollow") {
    summary = "ブロックされました";
    body = summary;
  } else if (ev.type === "memberJoined" || ev.type === "memberLeft") {
    summary = ev.type === "memberJoined" ? "メンバーが参加しました" : "メンバーが退出しました";
    body = summary;
  } else {
    return; // その他のイベントは記録しない
  }

  const short = summary.replace(/\s+/g, " ").slice(0, 40);
  await mailer.sendMail({
    from: `"ABBY LINE" <${process.env.ZOHO_SMTP_USER}>`,
    to: MAIL_TO,
    subject: `[LINE] ${chat} / ${sender}: ${short}`,
    text: `トーク：${chat}\n送信者：${sender}\n日時：${when}\n\n${body}\n\n――\n返信先ID：${ev.source.groupId || ev.source.roomId || ev.source.userId || "不明"}\n`,
    attachments,
  });
}

export async function GET() {
  // 設定の確認用（中身は出さず、入っているかと文字数だけ）
  const len = (v?: string) => (v ? v.trim().length : 0);
  const secret = (process.env.LINE_CHANNEL_SECRET || "").trim();
  return Response.json({
    ok: true,
    service: "ABBY LINE webhook",
    check: {
      secret: len(process.env.LINE_CHANNEL_SECRET),
      secretLooksRight: /^[0-9a-f]{32}$/.test(secret),
      token: len(process.env.LINE_CHANNEL_ACCESS_TOKEN),
      smtpUser: len(process.env.ZOHO_SMTP_USER),
      smtpPass: len(process.env.ZOHO_SMTP_PASS),
    },
  });
}

export async function POST(request: Request) {
  const raw = await request.text();
  if (!validSignature(raw, request.headers.get("x-line-signature"))) {
    return new Response("invalid signature", { status: 401 });
  }
  let events: LineEvent[] = [];
  try {
    events = JSON.parse(raw).events || [];
  } catch {
    return new Response("bad request", { status: 400 });
  }
  if (events.length === 0) return Response.json({ ok: true }); // LINE の「検証」用

  const mailer = nodemailer.createTransport({
    host: "smtppro.zoho.com",
    port: 465,
    secure: true,
    auth: { user: (process.env.ZOHO_SMTP_USER || "").trim(), pass: (process.env.ZOHO_SMTP_PASS || "").trim() },
  });
  for (const ev of events) {
    try {
      await handle(ev, mailer);
    } catch (e) {
      console.error("ABBY webhook error", e);
    }
  }
  return Response.json({ ok: true });
}
