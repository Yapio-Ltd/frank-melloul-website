/**
 * Start Next with NEXT_PUBLIC_SUPABASE_URL=https://media-test.supabase.co
 * and NEXT_PUBLIC_SUPABASE_PUBLISHABLE_DEFAULT_KEY=test-only, then run
 * MEDIA_TEST_URL=http://127.0.0.1:3129 node scripts/test-media-admin.mjs [--live]
 * Only --live lets the local preview route contact CNEWS, ARTE and Le Point.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import puppeteer from "puppeteer";
import sharp from "sharp";

const base = new URL(process.env.MEDIA_TEST_URL ?? "http://127.0.0.1:3129");
assert.ok(["localhost", "127.0.0.1"].includes(base.hostname), "Serveur local requis");
const live = process.argv.includes("--live");
const blocked = "https://example.invalid/blocked";
const lePoint = {
  url: "https://www.lepoint.fr/monde/frank-melloul-le-7-octobre-na-pas-tue-les-accords-dabraham-au-contraire-ZKQDWBO2IJHL5GHOP4OR5VLCPU/",
  title: "Frank Melloul",
  generated: true,
};
const sources = [
  {
    url: "https://www.cnews.fr/emission/2026-12-16/frank-melloul-lheure-des-livres-emission-du-15122026-1973080",
    title: "Frank Melloul : L'Heure des Livres",
  },
  {
    url: "https://www.arte.tv/fr/videos/136555-000-A/israel-concurrencer-la-route-de-la-soie/?utm_source=ios&utm_medium=share&utm_campaign=136555-000-A",
    title: "Israël : concurrencer la route de la soie",
  },
  lePoint,
];
const image = await readFile(new URL("../public/logo-gold.webp", import.meta.url));
const replacement = await sharp(image).resize(1280, 720).png().toBuffer();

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
      const { title, description, suggested } = await request.json();
      if (sessionStorage.getItem("translateOffline")) return new Response(null, { status: 502 });
      const display = suggested ? title + " (corrigé)" : title;
      return Response.json({
        titleFr: display, titleEn: "EN " + display, titleAr: "عربي " + display,
        descriptionFr: description, descriptionEn: description && "EN " + description,
        descriptionAr: description && "عربي " + description,
      });
    }
    if (pathname === "/api/upload-media") {
      const data = await request.formData();
      const file = data.get("file");
      const bitmap = await createImageBitmap(file);
      bitmap.close();
      const uploads = JSON.parse(sessionStorage.getItem("uploads") || "[]");
      uploads.push({ name: file.name, type: file.type });
      sessionStorage.setItem("uploads", JSON.stringify(uploads));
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
async function add(table, frenchOnly = false) {
  const label = table === "videos" ? "+ Ajouter une vidéo" : "+ Ajouter un article";
  const button = await page.waitForFunction(text =>
    [...document.querySelectorAll("button")].find(b => b.textContent.trim() === text), {}, label);
  await button.evaluate(b => b.click());
  await page.waitForSelector(link);
  if (frenchOnly) {
    await page.$$eval("form input[type=checkbox]", boxes => boxes.slice(1, 3).forEach(b => b.click()));
  }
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
  assert.equal(new URL(response.url()).searchParams.get("fallback"), "1");
  assert.equal(response.status(), expectedStatus, response.ok() ? response.url() : await response.text());
  await page.waitForSelector(link + " + button:enabled");
  return response.headers();
}

function stored(key) {
  return page.evaluate(k => JSON.parse(sessionStorage.getItem(k) || "[]"), key);
}

async function save(table, confirmNoImage = false) {
  await page.$eval("form button[type=submit]", button => button.click());
  if (confirmNoImage) {
    await page.waitForSelector("[role=dialog] #confirm-no-image-title");
    await page.$eval("[role=dialog] button:last-child", button => button.click());
  }
  await page.waitForSelector(link, { hidden: true });
  return (await stored(table)).at(-1);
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
      if (!live && source.generated) return request.respond({
        contentType: "image/png", body: replacement,
        headers: {
          "X-OG-Title": encodeURIComponent("Frank Melloul le 7 octobre"),
          "X-OG-Title-Source": "url", "X-OG-Image-Source": "generated",
        },
      });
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
    for (const { url, title, generated } of sources) {
      await add(table);
      if (generated && !live) {
        // A new link must not retain the previous publisher's title, image or description.
        await paste(link, sources[1].url);
        await requestPreview(200);
        await page.waitForSelector("form img[src^='blob:']");
        assert.ok((await page.$eval(titleInput, el => el.value)).includes("Israël"));
      }
      await paste(link, url.replace("https://www.", "https\\://www\\."));
      assert.equal(await page.$eval(link, el => el.value), url);
      const headers = await requestPreview(200);
      const preview = await page.waitForSelector("form img[src^='blob:']");
      const size = await preview.evaluate(async img => {
        await img.decode();
        return [img.naturalWidth, img.naturalHeight];
      });
      if (generated) {
        assert.equal(headers["x-og-title-source"], "url");
        assert.equal(headers["x-og-image-source"], "generated");
        assert.deepEqual(size, [1280, 720]);
        assert.equal(await preview.evaluate(img => img.alt), "Visuel de remplacement");
      }
      const row = await save(table);
      assert.equal(row.external_url, url);
      assert.equal(row.is_published, true);
      assert.ok(row.title.replace(/’/g, "'").startsWith(title), row.title);
      if (generated) {
        assert.doesNotMatch(row.title, /ZKQDWBO2IJHL5GHOP4OR5VLCPU/i);
        assert.equal((await stored("uploads")).at(-1).type, "image/png");
      }
      assert.equal(row.title_en, "EN " + row.title);
      assert.equal(row.title_ar, "عربي " + row.title);
      assert.equal(video ? row.thumbnail_path : row.image_path,
        (video ? "thumbnails/" : "articles/") + row.id + "/test.webp");
      if (video) {
        if (!generated) assert.ok(row.description);
        else assert.equal(row.description, null);
        assert.equal(row.description_en, generated ? null : "EN " + row.description);
        assert.equal(row.description_ar, generated ? null : "عربي " + row.description);
        assert.equal(row.video_path, "");
      }
      console.log("✓", table, row.title);
    }
  }

  // Refresh an existing article. A generated image must not replace the saved one.
  const initial = (await stored("articles")).at(-1);
  const uploads = await stored("uploads");
  const edit = await page.waitForFunction(title =>
    [...document.querySelectorAll("button")].find(b => b.ariaLabel === "Éditer " + title), {}, initial.title);
  await edit.evaluate(button => button.click());
  await page.waitForSelector(link);
  await requestPreview(200);
  await paste("form input[type=number]", "7");
  const edited = await save("articles");
  assert.equal(edited.sort_order, 7);
  assert.equal(edited.external_url, lePoint.url);
  assert.equal(edited.image_path, initial.image_path);
  assert.deepEqual(await stored("uploads"), uploads);
  console.log("✓ Édition sans remplacement de l’image enregistrée");

  await add("articles", true);
  await paste(link, lePoint.url);
  await requestPreview(200);
  const french = await save("articles");
  assert.ok(french.title.endsWith(" (corrigé)"));
  assert.equal(french.title_en, null);
  assert.equal(french.title_ar, null);
  assert.equal(french.external_url, lePoint.url);
  console.log("✓ Titre suggéré corrigé pour une publication en français uniquement");

  if (!live) {
    await page.evaluate(() => sessionStorage.setItem("translateOffline", "true"));
    await add("videos", true);
    await paste(link, lePoint.url);
    await requestPreview(200);
    const raw = await save("videos");
    assert.equal(raw.title, "Frank Melloul le 7 octobre");
    assert.ok(raw.thumbnail_path);
    await page.evaluate(() => sessionStorage.removeItem("translateOffline"));
    console.log("✓ Titre modifiable et photo conservés sans service de traduction");
  }

  // Neither a generated preview nor a failed import should erase a manual correction.
  await add("videos", true);
  await paste(link, lePoint.url);
  await paste(titleInput, "Titre manuel");
  await (await page.$("input[accept='image/*']")).uploadFile("public/logo-gold.webp");
  await requestPreview(200);
  assert.equal(await page.$eval(titleInput, el => el.value), "Titre manuel");
  await paste(link, blocked);
  await requestPreview(502);
  const manual = await save("videos");
  assert.equal(manual.external_url, blocked);
  assert.equal(manual.title, "Titre manuel");
  assert.ok(manual.thumbnail_path);
  assert.equal((await stored("uploads")).at(-1).name, "logo-gold.webp");
  console.log("✓ Titre et photo manuels conservés après remplacement ou échec");

  await add("videos", true);
  await paste(titleInput, "Vidéo locale");
  await page.$eval("form button[type=submit]", button => button.click());
  await page.waitForFunction(() => document.body.innerText.includes("Une vidéo et une photo sont requises"));
  await page.$eval("form button[type=submit]", button => button.click());
  await page.waitForFunction(() => document.body.innerText.includes("vidéo et une photo sont requises"));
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
  console.log("✓ Vidéo locale et photo manuelle");

  for (const table of ["videos", "articles"]) {
    const video = table === "videos";
    await add(table);
    await paste(link, blocked);
    await paste(titleInput, "Sans image " + table);
    await paste(video ? "input[placeholder='Video title']" : "input[placeholder='Article title']", "No image " + table);
    await paste("form input[dir=rtl]", "بدون صورة " + table);
    await requestPreview(502);
    await page.waitForFunction(() => document.body.innerText.includes("Aperçu indisponible"));
    const row = await save(table, !video);
    assert.equal(row.title, "Sans image " + table);
    assert.equal(row.external_url, blocked);
    assert.equal(row.is_published, true);
    assert.equal(video ? row.thumbnail_path : row.image_path, "");
    console.log("✓", table, "publiés sans image après échec complet de l’aperçu");
  }

  // Inspect the actual cards and capture both <a target="_blank"> and window.open.
  const rows = [...await stored("articles"), ...await stored("videos")];
  for (const [prefix, field] of [["/fr", "title"], ["", "title_en"], ["/ar", "title_ar"]]) {
    const expected = rows.filter(row => row[field]);
    await page.goto(base.origin + prefix + "/communication");
    await page.waitForSelector("main section article button img");
    const cards = await page.$$eval("main article", async articles => {
      let destination;
      window.open = url => { destination = url; };
      document.addEventListener("click", event => {
        const anchor = event.target.closest("a");
        if (anchor) {
          event.preventDefault();
          destination = anchor.href;
        }
      }, true);
      const results = [];
      for (const article of articles) {
        const img = article.querySelector("img");
        img.loading = "eager";
        await img.decode();
        destination = null;
        if (img.alt !== "Vidéo locale") img.click();
        results.push({
          title: article.querySelector("h3").textContent,
          path: new URL(img.src).pathname,
          destination,
        });
      }
      return results;
    });
    assert.deepEqual(cards, expected.map(row => {
      const path = row.image_path ?? row.thumbnail_path;
      return {
        title: row[field],
        path: path ? "/storage/v1/object/public/media/" + path : "/logo-gold.webp",
        destination: row.external_url,
      };
    }));
    console.log("✓", prefix + "/communication", cards.length, "cartes, titres, images et clics");
  }
} catch (error) {
  console.error(await page.$$eval("[data-sonner-toast]", messages => messages.map(m => m.textContent)));
  throw error;
} finally {
  await browser.close();
}
