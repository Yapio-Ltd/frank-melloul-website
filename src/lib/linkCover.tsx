import React from "react";
import { ImageResponse } from "next/og";
import { join } from "node:path";
import sharp from "sharp";

/** A suggestion, never a publisher-supplied title. Ignore parameters, IDs and opaque paths. */
export function suggestLinkTitle(page: URL) {
  const host = page.hostname.replace(/^www\./, "");
  const last = page.pathname.split("/").filter(Boolean).pop();
  if (!last) return host;
  let slug: string;
  try {
    slug = decodeURIComponent(last);
  } catch {
    return host;
  }
  const cleaned = slug
    .replace(/\.(?:s?html?|aspx?|php|pdf)$/i, "")
    .replace(/(?:^|[-_])[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i, "")
    .replace(/[-_](?:[a-z0-9]{16,}|\d{5,})$/i, "")
    .replace(/^\d{5,}[-_]/, "")
    .replace(/[-_+]+/g, " ")
    .trim();
  if (!cleaned.includes(" ") || /[\x00-\x1f<>/?#@=]|[a-z0-9]{20}/i.test(cleaned)) return host;
  return cleaned.slice(0, 180).replace(/(?:^| )\S/g, (word) => word.toUpperCase());
}

/** Only the public hostname is printed, so signed paths and query strings never appear on the card. */
export async function linkCover(page: URL) {
  const host = page.hostname.replace(/^www\./, "");
  const logo = await sharp(join(process.cwd(), "public/only_gold_logo.webp"))
    .trim().resize(340).png().toBuffer();
  const size = Math.max(30, Math.min(86, Math.floor(1150 / host.length)));
  const cover = new ImageResponse(
    <div style={{
      width: "100%", height: "100%", display: "flex", alignItems: "center",
      justifyContent: "center", flexDirection: "column",
      background: "linear-gradient(145deg, #1c2437, #090d1b 75%)",
      color: "#f9f5ed",
    }}>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img width={288} src={"data:image/png;base64," + logo.toString("base64")} alt="" />
      <div style={{ width: 98, height: 3, margin: "48px 0", background: "#cbad68" }} />
      <div style={{ display: "flex", fontSize: size, maxWidth: 1080, wordBreak: "break-all", textAlign: "center" }}>
        {host}
      </div>
    </div>,
    { width: 1280, height: 720 }
  );
  return cover.arrayBuffer();
}
