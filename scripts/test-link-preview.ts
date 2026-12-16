import assert from "node:assert/strict";
import { before, test } from "node:test";
import { NextRequest } from "next/server";
import sharp from "sharp";
import { GET } from "../src/app/api/fetch-og-image/route";
import { isValidExternalUrl, normalizeExternalUrl } from "../src/lib/externalUrl";
import { readPagePreview } from "../src/lib/linkPreview";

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
async function preview(
  url: string,
  respond: (url: URL, headers: Headers) => Response | undefined,
  fallback = false
) {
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
    if (fallback) endpoint.searchParams.set("fallback", "1");
    const result = await GET(new NextRequest(endpoint));
    assert.deepEqual(unexpected, []);
    return result;
  } finally {
    globalThis.fetch = originalFetch;
  }
}

async function expectPreview(result: Response, title: string, description = "", generated = false) {
  assert.equal(result.status, 200);
  assert.match(result.headers.get("Content-Type") ?? "", /^image\/(jpeg|png|webp|gif)$/);
  assert.equal(result.headers.get("X-OG-Image-Source"), generated ? "generated" : "publisher");
  assert.equal(decodeURIComponent(result.headers.get("X-OG-Title") ?? ""), title);
  assert.equal(decodeURIComponent(result.headers.get("X-OG-Description") ?? ""), description);
  const bytes = Buffer.from(await result.arrayBuffer());
  const { info } = await sharp(bytes).raw().toBuffer({ resolveWithObject: true });
  assert.equal(info.width, generated ? 1280 : 320);
  assert.equal(info.height, generated ? 720 : 180);
  return bytes;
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

const jsonLd = (data: unknown) =>
  `<script type="application/ld+json; charset=utf-8">${JSON.stringify(data)}</script>`;

test("Les images sont dédupliquées dans l'ordre Open Graph, Twitter, image_src, JSON-LD", () => {
  const result = readPagePreview(`
    <title>Page</title>
    <link rel="icon" href="/logo.png">
    <link rel="IMAGE_SRC" href="/link.jpg">
    <meta name="twitter:image:src" content="/twitter.jpg">
    <meta name="twitter:image" content="/og.jpg">
    <meta name="twitter:title" content="Titre secondaire">
    <meta property="og:title" content="Titre principal">
    <meta property="og:image" content=" /og.jpg ">
    <meta property="og:image:url" content="/og.jpg">
    <meta property="og:image:secure_url" content="https://presse.example/secure.jpg">
    <meta property="og:image" content="/bis.jpg">
    ${jsonLd({ "@type": "Article", image: ["/og.jpg", { url: "/ld.jpg" }], description: "Résumé" })}`);
  assert.deepEqual(result, {
    title: "Titre principal", description: "Résumé", image: "/og.jpg",
    images: ["/og.jpg", "https://presse.example/secure.jpg", "/bis.jpg", "/twitter.jpg", "/link.jpg", "/ld.jpg"],
  });
});

test("Presse : un premier fichier invalide laisse la place au deuxième candidat", async () => {
  const requests: string[] = [];
  const result = await preview("https://www.lepoint.fr/livres/entretien", ({ pathname }) => {
    if (pathname === "/livres/entretien") return html(`
      <meta property="og:title" content="L'entretien">
      <meta property="og:image" content="/invalide.jpg">
      <meta property="og:image" content="/invalide.jpg">
      <meta name="twitter:image" content="photo.jpg">`);
    requests.push(pathname);
    if (pathname === "/invalide.jpg") return html("<title>Erreur</title>");
    if (pathname === "/livres/photo.jpg") return image();
  });
  await expectPreview(result, "L'entretien");
  assert.deepEqual(requests, ["/invalide.jpg", "/livres/photo.jpg"]);
});

test("JSON-LD : suivre l'article et l'image du graphe de la page, sans logo ni suggestion", () => {
  const result = readPagePreview(`
    <link rel="canonical" href="https://presse.example/article">
    <title>Nom du journal</title>
    <script type="application/ld+json">{invalide</script>
    ${jsonLd({ "@graph": [
      { "@type": "Organization", logo: "/logo.png", image: "/marque.jpg" },
      { "@type": "NewsArticle", headline: "Autre sujet", image: "/autre.jpg" },
      { "@type": "WebPage", url: "https://presse.example/article", mainEntity: { "@id": "#article" },
        primaryImageOfPage: { "@id": "#photo" }, description: "Le résumé" },
      { "@type": ["Thing", "https://schema.org/NewsArticle"], "@id": "#article",
        headline: "L'article", publisher: { logo: "/logo.png" }, image: { "@id": "#photo" } },
      { "@type": "ImageObject", "@id": "#photo", contentUrl: "/photo.jpg" },
    ] })}`, "https://presse.example/amp/article");
  assert.deepEqual(result, {
    title: "L'article", description: "Le résumé", image: "/photo.jpg", images: ["/photo.jpg"],
  });
});

test("JSON-LD : conserver seulement la vidéo de la page malgré les paramètres de partage", async () => {
  const page = "https://presse.example/video";
  const result = await preview(page + "?utm_source=ios&utm_medium=share", ({ pathname }) => {
    if (pathname === "/video") return html(jsonLd([
      { "@type": "Article", url: page + "/autre", image: "/hors-sujet.jpg" },
      { "@type": "VideoObject", mainEntityOfPage: { "@id": page }, name: "Émission",
        description: "En studio", thumbnailUrl: ["/video.jpg"] },
    ]));
    if (pathname === "/video.jpg") return image();
  });
  await expectPreview(result, "Émission", "En studio");
});

test("Ni les scripts applicatifs ni des articles ambigus ne fournissent de miniature", () => {
  const result = readPagePreview(`
    <title>Journal &amp; culture</title>
    <script type="application/json">{"@type":"Article","image":"/app.jpg"}</script>
    ${jsonLd([
      { "@type": "WebSite", image: "/logo.jpg" },
      { "@type": "Article", headline: "Article 1", image: "/1.jpg" },
      { "@type": "Article", headline: "Article 2", image: "/2.jpg" },
    ])}`);
  assert.deepEqual(result, { title: "Journal & culture", description: "", image: "", images: [] });
});

test("Une page de vérification ne fournit ni titre ni miniature", () => {
  for (const challenge of [
    "<title>Just a moment...</title>",
    "<title>Access denied</title>",
    '<title>lepoint.fr</title><p id="cmsg">Please enable JS and disable any ad blocker</p>',
  ]) {
    const result = readPagePreview(challenge + '<meta property="og:image" content="/block.jpg">');
    assert.deepEqual(result, { title: "", description: "", image: "", images: [] });
  }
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

test("Le Point : le repli après 403 est explicite et la couverture ne contient que le domaine", async () => {
  const page = "https://www.lepoint.fr/monde/frank-melloul-le-7-octobre-na-pas-tue-les-accords-dabraham-au-contraire-ZKQDWBO2IJHL5GHOP4OR5VLCPU/";
  const blocked = ({ href }: URL) => href === page ? forbidden() : undefined;
  assert.equal((await preview(page, blocked)).status, 502);
  const result = await preview(page, blocked, true);
  assert.equal(result.headers.get("X-OG-Title-Source"), "url");
  assert.equal(result.headers.get("Content-Type"), "image/png");
  const cover = await expectPreview(result,
    "Frank Melloul Le 7 Octobre Na Pas Tue Les Accords Dabraham Au Contraire", "", true);

  const opaque = "https://www.lepoint.fr/partage/65607685-6ea5-4344-8ac0-f772dfb757ca?utm_source=ios&token=secret";
  let attempts = 0;
  const offline = await preview(opaque, ({ href }) => {
    if (href !== opaque) return undefined;
    attempts++;
    throw new TypeError("Network unavailable");
  }, true);
  assert.ok(attempts > 0);
  assert.equal(offline.headers.get("X-OG-Title-Source"), "url");
  const otherCover = await expectPreview(offline, "lepoint.fr", "", true);
  assert.ok(cover.equals(otherCover), "Le chemin et les paramètres ne doivent pas modifier la couverture");
});

test("Article sans image : conserver le titre et la description de l'éditeur", async () => {
  const page = "https://presse.example/culture/mon-article";
  const result = await preview(page, ({ href }) => {
    if (href === page) return html(`
      <meta property="og:title" content="L'entretien du jour">
      <meta name="description" content="Livres &amp; débats">`);
  }, true);
  assert.equal(result.headers.get("X-OG-Title-Source"), "publisher");
  await expectPreview(result, "L'entretien du jour", "Livres & débats", true);
});

test("Vidéo : conserver le titre oEmbed malgré une miniature inaccessible", async () => {
  const page = "https://youtu.be/abc12345678";
  const thumbnail = "https://i.ytimg.com/vi/abc12345678/hqdefault.jpg";
  const result = await preview(page, ({ href, origin, pathname }) => {
    if (origin === "https://www.youtube.com" && pathname === "/oembed") {
      return Response.json({ title: "Le débat", thumbnail_url: thumbnail });
    }
    if (href === page || href === thumbnail) return forbidden();
  }, true);
  assert.equal(result.headers.get("X-OG-Title-Source"), "publisher");
  await expectPreview(result, "Le débat", "", true);
});

test("Le repli refuse toujours les entrées invalides avant toute requête", async () => {
  for (const url of ["", "lien invalide", "ftp://example.org/", "https://user:secret@example.org/"]) {
    const result = await preview(url, () => undefined, true);
    assert.equal(result.status, 400);
    assert.ok((await result.json()).error);
  }
});

test("Image directe : conserver le JPEG original et signaler le titre suggéré", async () => {
  const page = "https://cdn.example/photo.jpg?utm_campaign=promo";
  const result = await preview(page, ({ href }) => href === page ? image() : undefined, true);
  assert.equal(result.headers.get("X-OG-Title-Source"), "url");
  assert.equal(result.headers.get("Content-Type"), "image/jpeg");
  const bytes = await expectPreview(result, "cdn.example");
  assert.ok(bytes.equals(Buffer.from(jpeg)));
});

test("Une miniature AVIF de l'éditeur est convertie en WebP compatible avec l'envoi", async () => {
  const avif = new Uint8Array(await sharp(jpeg).avif({ effort: 0 }).toBuffer());
  const result = await preview("https://presse.example/article", ({ pathname }) => {
    if (pathname === "/article") return html('<title>Actualités</title><link rel="image_src" href="/photo.avif">');
    if (pathname === "/photo.avif") return new Response(avif, { headers: { "Content-Type": "image/avif" } });
  }, true);
  assert.equal(result.headers.get("X-OG-Title-Source"), "publisher");
  assert.equal(result.headers.get("Content-Type"), "image/webp");
  const bytes = await expectPreview(result, "Actualités");
  assert.equal((await sharp(bytes).metadata()).format, "webp");
});
