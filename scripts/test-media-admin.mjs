/**
 * Start Next with NEXT_PUBLIC_SUPABASE_URL=https://media-test.supabase.co
 * and NEXT_PUBLIC_SUPABASE_PUBLISHABLE_DEFAULT_KEY=test-only, then run
 * MEDIA_TEST_URL=http://127.0.0.1:3129 node scripts/test-media-admin.mjs [--live]
 * Only --live lets the local preview route contact CNEWS and ARTE.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import puppeteer from "puppeteer";

const base = new URL(process.env.MEDIA_TEST_URL ?? "http://127.0.0.1:3129");
assert.ok(["localhost", "127.0.0.1"].includes(base.hostname), "Serveur local requis");
const live = process.argv.includes("--live");
const sources = [
  {
    url: "https://www.cnews.fr/emission/2026-12-16/frank-melloul-lheure-des-livres-emission-du-15122026-1973080",
    title: "Frank Melloul : L'Heure des Livres",
  },
  {
    url: "https://www.arte.tv/fr/videos/136555-000-A/israel-concurrencer-la-route-de-la-soie/?utm_source=ios&utm_medium=share&utm_campaign=136555-000-A",
    title: "Israël : concurrencer la route de la soie",
  },
];
const image = await readFile(new URL("../public/logo-gold.webp", import.meta.url));

// Run inside the isolated browser context, before Next initializes Supabase.
function mockBackend() {
  localStorage.setItem("cookie-consent-v1", "rejected");
  localStorage.setItem("sb-media-test-auth-token", JSON.stringify({
    access_token: "test-only", refresh_token: "test-only",
    expires_at: Math.floor(Date.now() / 1000) + 3600, user: { id: "local-test" },
  }));
  const original = window.fetch;
  window.fetch = async (input, init) => {
    const request = new Request(input, init);
    const { origin, pathname, searchParams } = new URL(request.url);
    if (pathname === "/api/translate-og") {
      const { title, description } = await request.json();
      return Response.json({
        titleFr: title, titleEn: "EN " + title, titleAr: "عربي " + title,
        descriptionFr: description, descriptionEn: "EN " + description,
        descriptionAr: "عربي " + description,
      });
    }
    if (pathname === "/api/upload-media") {
      const data = await request.formData();
      const file = data.get("file");
      const bitmap = await createImageBitmap(file);
      bitmap.close();
      return Response.json({ path: data.get("folder") + "/" + data.get("entityId") + "/test.webp" });
    }
    if (origin !== "https://media-test.supabase.co") return original(request);
    if (pathname.startsWith("/storage/v1/object/media/videos/")) {
      return Response.json({ Key: pathname });
    }
    const table = pathname.match(/^\/rest\/v1\/(videos|articles)$/)?.[1];
    if (!table) throw new Error("Unexpected Supabase call " + pathname);
    const rows = JSON.parse(sessionStorage.getItem(table) || "[]");
    const id = searchParams.get("id");
    if (request.method === "GET") {
      if (searchParams.has("slug")) return Response.json([]);
      return Response.json(id ? rows.filter(row => "eq." + row.id === id) : rows);
    }
    if (request.method === "POST") rows.push(await request.json());
    else if (request.method === "PATCH") {
      Object.assign(rows.find(row => "eq." + row.id === id), await request.json());
    } else throw new Error("Unexpected Supabase method " + request.method);
    sessionStorage.setItem(table, JSON.stringify(rows));
    return new Response(null, { status: 204 });
  };
}

const browser = await puppeteer.launch();
const page = await browser.newPage();
const link = "form input[type=url]";
const titleInput = "form input:not([type])";
async function add(table) {
  const label = table === "videos" ? "+ Ajouter une vidéo" : "+ Ajouter un article";
  const button = await page.waitForFunction(text =>
    [...document.querySelectorAll("button")].find(b => b.textContent.trim() === text), {}, label);
  await button.evaluate(b => b.click());
  await page.waitForSelector(link);
}

async function paste(selector, text) {
  await page.$eval(selector, el => el.select());
  await page.keyboard.sendCharacter(text);
}

async function requestPreview(expectedStatus) {
  const [response] = await Promise.all([
    page.waitForResponse(res => new URL(res.url()).pathname === "/api/fetch-og-image"),
    page.$eval(link + " + button", button => button.click()),
  ]);
  assert.equal(response.status(), expectedStatus, response.ok() ? response.url() : await response.text());
  await page.waitForSelector(link + " + button:enabled");
}

async function startManual(table) {
  await add(table);
  await page.$$eval("form input[type=checkbox]", boxes => boxes.slice(1, 3).forEach(b => b.click()));
  await paste(link, "https://example.invalid/blocked");
  await paste(titleInput, "Titre manuel");
  await requestPreview(502);
  await page.waitForFunction(() => document.body.innerText.includes("Page inaccessible"));
  assert.equal(await page.$eval(titleInput, el => el.value), "Titre manuel");
  await page.$eval("form button[type=submit]", button => button.click());
}

async function save(table) {
  await page.$eval("form button[type=submit]", button => button.click());
  await page.waitForSelector(link, { hidden: true });
  return page.evaluate(key => JSON.parse(sessionStorage.getItem(key)).at(-1), table);
}

try {
  await page.evaluateOnNewDocument(mockBackend);
  await page.setRequestInterception(true);
  page.on("request", request => {
    const { origin, pathname, searchParams } = new URL(request.url());
    if (request.method() !== "GET") return request.abort();
    if (pathname.startsWith("/storage/v1/object/public/media/")) {
      return request.respond({ contentType: "image/webp", body: image });
    }
    if (origin !== base.origin) return request.abort();
    if (pathname === "/api/fetch-og-image") {
      const source = sources.find(item => item.url === searchParams.get("url"));
      if (!source) return request.respond({ status: 502, body: '{"error":"Page inaccessible"}' });
      if (!live) return request.respond({
        contentType: "image/webp", body: image,
        headers: { "X-OG-Title": encodeURIComponent(source.title), "X-OG-Description": "Test" },
      });
    }
    return request.continue();
  });
  await page.goto(base.origin + "/admin");
  for (const table of ["videos", "articles"]) {
    const video = table === "videos";
    for (const { url, title } of sources) {
      await add(table);
      await paste(link, url.replace("https://www.", "https\\://www\\."));
      assert.equal(await page.$eval(link, el => el.value), url);
      await requestPreview(200);
      await page.waitForFunction(selector => document.querySelector(selector).value, {}, titleInput);
      await page.$eval("form img[alt='Aperçu OG']", img => img.decode());
      const row = await save(table);
      assert.equal(row.external_url, url);
      assert.equal(row.is_published, true);
      assert.ok(row.title.replace(/’/g, "'").startsWith(title), row.title);
      assert.equal(row.title_en, "EN " + row.title);
      assert.equal(row.title_ar, "عربي " + row.title);
      assert.equal(video ? row.thumbnail_path : row.image_path,
        (video ? "thumbnails/" : "articles/") + row.id + "/test.webp");
      if (video) {
        assert.ok(row.description);
        assert.equal(row.description_en, "EN " + row.description);
        assert.equal(row.description_ar, "عربي " + row.description);
        assert.equal(row.video_path, "");
      }
      console.log("✓", table, row.title);
    }
  }

  // Reopen the last article and save without replacing its image.
  await page.waitForSelector("button[aria-label^='Éditer Israël']");
  await page.$eval("button[aria-label^='Éditer Israël']", button => button.click());
  await page.waitForSelector(link);
  await paste("form input[type=number]", "7");
  const edited = await save("articles");
  assert.equal(edited.sort_order, 7);
  assert.equal(edited.external_url, sources[1].url);
  assert.ok(edited.image_path);
  console.log("✓ Édition de l’article");

  // A failed import must keep the manual title and leave the form usable.
  await startManual("videos");
  await page.waitForFunction(() => document.body.innerText.includes("ajoutez une photo manuellement"));
  await (await page.$("input[accept='image/*']")).uploadFile("public/logo-gold.webp");
  await requestPreview(502);
  const manual = await save("videos");
  assert.equal(manual.external_url, "https://example.invalid/blocked");
  assert.equal(manual.title, "Titre manuel");
  assert.ok(manual.thumbnail_path);
  console.log("✓ Saisie et photo manuelles conservées après un échec");

  await add("videos");
  await page.$$eval("form input[type=checkbox]", boxes => boxes.slice(1, 3).forEach(b => b.click()));
  await paste(titleInput, "Vidéo locale");
  await (await page.$("input[accept='image/*']")).uploadFile("public/logo-gold.webp");
  await page.$eval("input[accept='video/*']", input => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(["test"], "test.mp4", { type: "video/mp4" }));
    input.files = transfer.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
  const local = await save("videos");
  assert.equal(local.external_url, null);
  assert.equal(local.title_en, null);
  assert.equal(local.title_ar, null);
  assert.match(local.video_path, /-test\.mp4$/);
  assert.ok(local.thumbnail_path);
  console.log("✓ Miniature requise, vidéo locale et photo manuelle");

  await startManual("articles");
  await page.waitForSelector("[role=dialog] #confirm-no-image-title");
  console.log("✓ Confirmation de l’article sans image");

  // Capture both <a target="_blank"> and window.open without opening any external sites.
  await page.goto(base.origin + "/fr/communication");
  await page.waitForSelector("main section article button img");
  const destinations = await page.evaluate(() => {
    const clicks = [];
    window.open = url => clicks.push(url);
    document.addEventListener("click", event => {
      const anchor = event.target.closest("a");
      if (anchor) {
        event.preventDefault();
        clicks.push(anchor.href);
      }
    }, true);
    for (const card of document.querySelectorAll("main article")) {
      const img = card.querySelector("img");
      if (!["Vidéo locale", "Titre manuel"].includes(img.alt)) img.click();
    }
    return clicks;
  });
  const urls = sources.map(s => s.url);
  assert.deepEqual(destinations, [...urls, ...urls]);
  console.log("✓ Clics publics CNEWS et ARTE pour les deux types de contenu");
} catch (error) {
  console.error(await page.$$eval("[data-sonner-toast]", messages => messages.map(m => m.textContent)));
  throw error;
} finally {
  await browser.close();
}
