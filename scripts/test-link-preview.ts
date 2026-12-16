import assert from "node:assert/strict";
import { before, test } from "node:test";
import { NextRequest } from "next/server";
import sharp from "sharp";
import { GET } from "../src/app/api/fetch-og-image/route";
import { isValidExternalUrl, normalizeExternalUrl } from "../src/lib/externalUrl";

const cnews = "https://www.cnews.fr/emission/2026-12-16/frank-melloul-lheure-des-livres-emission-du-15122026-1973080";
const arte = "https://www.arte.tv/fr/videos/136555-000-A/israel-concurrencer-la-route-de-la-soie/?utm_source=ios&utm_medium=share&utm_campaign=136555-000-A";
const escaped = (url: string) => url.replace("https://www.", "https\\://www\\.");
const html = (body: string) => new Response(body, { headers: { "Content-Type": "text/html" } });
const forbidden = () => new Response(null, { status: 403 });

let jpeg: ArrayBuffer;
before(async () => {
  jpeg = new Uint8Array(await sharp({
    create: { width: 320, height: 180, channels: 3, background: "#234" },
  }).jpeg().toBuffer()).buffer;
});
const image = (bytes = jpeg) =>
  new Response(bytes, { headers: { "Content-Type": "image/jpeg" } });

// Check unexpected requests outside GET, which can catch and mask fetch errors.
async function preview(url: string, respond: (url: URL, headers: Headers) => Response | undefined) {
  const originalFetch = globalThis.fetch;
  const unexpected: string[] = [];
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const response = respond(new URL(request.url), request.headers);
    if (response) return response;
    unexpected.push(request.url);
    return forbidden();
  };
  try {
    const endpoint = new URL("https://site.example/api/fetch-og-image");
    endpoint.searchParams.set("url", url);
    const result = await GET(new NextRequest(endpoint));
    assert.deepEqual(unexpected, []);
    return result;
  } finally {
    globalThis.fetch = originalFetch;
  }
}

async function expectPreview(result: Response, title: string, description = "") {
  assert.equal(result.status, 200);
  assert.match(result.headers.get("Content-Type") ?? "", /^image\/(jpeg|png|webp|gif)$/);
  assert.equal(decodeURIComponent(result.headers.get("X-OG-Title") ?? ""), title);
  assert.equal(decodeURIComponent(result.headers.get("X-OG-Description") ?? ""), description);
  const { info } = await sharp(await result.arrayBuffer()).raw().toBuffer({ resolveWithObject: true });
  assert.equal(info.width, 320);
  assert.equal(info.height, 180);
}

test("Liens copiés depuis un message et protocoles refusés", async () => {
  for (const url of [cnews, arte]) {
    assert.equal(normalizeExternalUrl(escaped(url)), url);
    assert.equal(normalizeExternalUrl(url), url);
    assert.ok(isValidExternalUrl(url));
  }
  for (const url of ["lien invalide", "ftp://example.org/video"]) {
    assert.equal(isValidExternalUrl(url), false);
    assert.equal((await preview(url, () => undefined)).status, 400);
  }
});

test("ARTE garde les UTM, décode les entités et conserve les guillemets", async () => {
  const result = await preview(escaped(arte), ({ href }) => {
    if (href === arte) return html(`
      <meta property="og:title" content="Isra&euml;l : l'avenir de la &quot;route de la soie&quot;">
      <meta content='L&#39;&eacute;mission "Le Dessous des Cartes" &amp; ses invit&eacute;s' property='og:description'>
      <meta content="https://api-cdn.arte.tv/image.jpg?w=1200&amp;h=630" property="og:image">`);
    if (href === "https://api-cdn.arte.tv/image.jpg?w=1200&h=630") return image();
  });
  await expectPreview(result, `Israël : l'avenir de la "route de la soie"`,
    `L'émission "Le Dessous des Cartes" & ses invités`);
});

const video = {
  id: "x123abc",
  "owner.id": "x24vth",
  "owner.verified": true,
  title: "Frank Melloul : L'Heure des Livres (Émission du 15/12/2026)",
  description: "Frank Melloul présente son livre.",
  thumbnail_720_url: "https://s2.dmcdn.net/v/ABC123/x720",
};

test("CNEWS utilise les métadonnées de la page en priorité", async () => {
  const result = await preview(cnews, ({ href }) => {
    if (href === cnews) return html('<title>Émission</title><meta property="og:image" content="/cover.jpg">');
    if (href === "https://www.cnews.fr/cover.jpg") return image();
  });
  await expectPreview(result, "Émission");
});

async function cnewsPreview(list: (typeof video)[], expectImage: boolean, hasMore = false) {
  let blocked = false;
  let query: URLSearchParams | undefined;
  const result = await preview(escaped(cnews), ({ href, origin, pathname, searchParams }) => {
    if (href === cnews) {
      blocked = true;
      return forbidden();
    }
    if (origin === "https://api.dailymotion.com" && pathname === "/user/x24vth/videos") {
      query = searchParams;
      return Response.json({ list, has_more: hasMore, total: list.length, page: 1, limit: 50 });
    }
    if (expectImage && href === video.thumbnail_720_url) return image();
  });
  assert.ok(blocked);
  assert.equal(query?.get("search"), "frank melloul lheure des livres emission du 15122026");
  const fields = query?.get("fields")?.split(",");
  for (const field of Object.keys(video).filter((key) => key !== "id")) {
    assert.ok(fields?.includes(field), field);
  }
  return result;
}

test("CNEWS 403 retrouve l'émission du 15, publiée le 16, sur le compte officiel", async () => {
  await expectPreview(await cnewsPreview([video], true), video.title, video.description);
});

test("CNEWS refuse un résultat incomplet", async () => {
  assert.equal((await cnewsPreview([video], false, true)).status, 502);
});

for (const [reason, list] of Object.entries({
  "date de publication au lieu de la diffusion": [{ ...video, title: video.title.replace("15/", "16/") }],
  "autre invité": [{ ...video, title: video.title.replace("Frank Melloul", "Jean Dupont") }],
  "autre propriétaire": [{ ...video, "owner.id": "xother" }],
  "compte non vérifié": [{ ...video, "owner.verified": false }],
  "miniature hors CDN Dailymotion": [{ ...video, thumbnail_720_url: "https://s2.dmcdn.net.example.com/x720" }],
  "deux vidéos distinctes": [video, { ...video, id: "x456def" }],
})) {
  test(`CNEWS refuse une correspondance incertaine — ${reason}`, async () => {
    const result = await cnewsPreview(list, false);
    assert.equal(result.status, 502);
    assert.ok((await result.json()).error);
  });
}

test("Un autre domaine ne déclenche pas le repli CNEWS", async () => {
  const other = cnews.replace("cnews.fr", "cnews.fr.example.com");
  const result = await preview(other, ({ href }) => href === other ? forbidden() : undefined);
  assert.equal(result.status, 502);
});

test("YouTube utilise toujours oEmbed en priorité", async () => {
  const page = "https://youtu.be/abc12345678";
  const thumbnail = "https://i.ytimg.com/vi/abc12345678/hqdefault.jpg";
  const result = await preview(page, ({ href, origin, pathname, searchParams }) => {
    if (origin === "https://www.youtube.com" && pathname === "/oembed" && searchParams.get("url") === page) {
      return Response.json({ title: "Entretien", thumbnail_url: thumbnail });
    }
    if (href === thumbnail) return image();
  });
  await expectPreview(result, "Entretien");
});

test("Presse : deuxième profil après 403, métadonnées Twitter et URL relative", async () => {
  const agents = new Set<string | null>();
  const result = await preview("https://presse.example/livres/article", ({ href }, headers) => {
    if (href === "https://presse.example/livres/article") {
      agents.add(headers.get("user-agent"));
      if (agents.size === 1) return forbidden();
      return html('<meta name="twitter:title" content="Article"><meta name="twitter:image" content="photo.jpg">');
    }
    if (href === "https://presse.example/livres/photo.jpg") return image();
  });
  assert.equal(agents.size, 2);
  await expectPreview(result, "Article");
});

for (const type of ["HTML", "JPEG corrompu"]) {
  test(`Une réponse 200 en ${type} ne devient pas une miniature`, async () => {
    let fetched = false;
    const result = await preview(arte, ({ href }) => {
      if (href === arte) return html('<meta property="og:image" content="/photo.jpg">');
      if (href === "https://www.arte.tv/photo.jpg") {
        fetched = true;
        // Keep a valid JPEG header so checking the format alone is insufficient.
        return type === "HTML" ? html("<title>Erreur</title>") : image(jpeg.slice(0, -64));
      }
    });
    assert.ok(fetched);
    assert.equal(result.status, 502);
    assert.ok((await result.json()).error);
  });
}
