import { describe, it } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { BETA_LINKS } from "../ovis-site/assets/beta.js";
import { INSTALLERS } from "../ovis-site/assets/platform.js";
import { fail, files, read, repo } from "./source-scan.ts";

const ORIGIN = "https://ovis.sh";
const PAGES = files("ovis-site/**/*.html");
const HOME = "ovis-site/index.html";
const PLAY = "https://play.google.com/store/apps/details?id=sh.ovis.app";
const APP_STORE = "https://apps.apple.com/app/id6824664162";
const LEFT_OUT: Record<string, string> = {};
const UNSTATED = ["aggregateRating", "review", "reviewRating", "softwareVersion", "datePublished", "dateModified", "dateCreated", "releaseNotes", "downloadUrl", "installUrl", "fileSize"];
const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

const decode = (s: string) => s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (_, e: string) => e[0] !== "#" ? NAMED[e.toLowerCase()]! : String.fromCodePoint(e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : Number(e.slice(1))));
const norm = (s: string) => s.replace(/\s+/g, " ").trim();
const visible = (s: string) => norm(decode(s.replace(/<[^>]+>/g, "")));
const headOf = (file: string) => read(file).split("</head>")[0]!;
const attrs = (tag: string): Record<string, string> => Object.fromEntries([...tag.matchAll(/([\w:-]+)="([^"]*)"/g)].map(([, k, v]) => [k!.toLowerCase(), decode(v!)]));
const tags = (file: string, name: "link" | "meta") => [...headOf(file).matchAll(new RegExp(`<${name}\\b[^>]*>`, "gi"))].map(([tag]) => attrs(tag));
const meta = (file: string, key: string) => tags(file, "meta").find((t) => t["name"] === key || t["property"] === key)?.["content"];
const title = (file: string) => visible(/<title>([\s\S]*?)<\/title>/.exec(headOf(file))?.[1] ?? "");
const noindex = (file: string) => /noindex/.test(meta(file, "robots") ?? "");
const urlOf = (file: string) => `${ORIGIN}/${file.replace(/^ovis-site\//, "").replace(/(^|\/)index\.html$/, "$1")}`;
const fileOf = (url: string) => url.startsWith(`${ORIGIN}/`) ? `ovis-site/${((p) => p === "" || p.endsWith("/") ? `${p}index.html` : p)(new URL(url).pathname.slice(1))}` : undefined;
const indexable = PAGES.filter((file) => !noindex(file));
const hreflangs = (file: string) => tags(file, "link").filter((t) => t["rel"] === "alternate" && t["hreflang"]).map((t) => `${t["hreflang"]} ${t["href"]}`).sort();
const redirectRules = read("ovis-site/_redirects").split("\n").filter((l) => l.trim() && !l.startsWith("#")).map((l) => l.trim().split(/\s+/));

describe("ovis.sh pages", () => {
  it("finds the indexable home page and keeps 404.html out of search", () => {
    fail(PAGES.includes(HOME) ? [] : [HOME], "These tests read the home page at this path; point HOME in scripts/ovis-site.test.ts at where it is now:");
    fail(indexable.includes(HOME) ? [] : [HOME], 'The home page must stay in search: take <meta name="robots" content="noindex"> out of its <head>:');
    fail(noindex("ovis-site/404.html") ? [] : ["ovis-site/404.html"], 'Keep <meta name="robots" content="noindex"> in the <head> of 404.html: it answers for every missing address.');
  });

  it("each name one absolute https://ovis.sh canonical, their own address when indexable", () => {
    const offenders = PAGES.filter((f) => f !== "ovis-site/404.html").flatMap((file) => {
      const canonicals = tags(file, "link").filter((t) => t["rel"] === "canonical").map((t) => t["href"] ?? "");
      if (canonicals.length !== 1 || !canonicals[0]!.startsWith(`${ORIGIN}/`)) return [`${file}: has ${JSON.stringify(canonicals)}`];
      return !noindex(file) && canonicals[0] !== urlOf(file) ? [`${file}: names ${canonicals[0]}, not ${urlOf(file)}`] : [];
    });
    fail(offenders, `Give each page exactly one <link rel="canonical" href="…"> in <head>, an absolute ${ORIGIN}/ address; an indexable page names its own address (privacy/index.html is ${ORIGIN}/privacy/).`);
  });

  it("give each language pair the same hreflang group, pointing at existing indexable pages", () => {
    const offenders = PAGES.flatMap((file) => {
      const group = hreflangs(file);
      if (!group.length) return [];
      const problems: string[] = [];
      if (!group.some((e) => e.endsWith(` ${urlOf(file)}`))) problems.push(`${file}: its group does not name the page itself (${urlOf(file)})`);
      if (!group.some((e) => e.startsWith("x-default "))) problems.push(`${file}: its group has no x-default`);
      for (const entry of group) {
        const target = fileOf(entry.split(" ")[1]!);
        if (!target || !existsSync(join(repo, target))) problems.push(`${file}: ${entry} is not a page in ovis-site/`);
        else if (noindex(target)) problems.push(`${file}: ${entry} points at a noindex page`);
        else if (JSON.stringify(hreflangs(target)) !== JSON.stringify(group)) problems.push(`${file}: ${target} has ${JSON.stringify(hreflangs(target))}, not ${JSON.stringify(group)}`);
      }
      return problems;
    });
    fail(offenders, 'Every page of a language group carries the same <link rel="alternate" hreflang="…" href="…"> set, itself included, plus x-default, each href an indexable page in ovis-site/. Change all the pages of the group together.');
  });

  it("keep titles to 60 characters and descriptions to 160, the same in their og: and twitter: copies", () => {
    const offenders = indexable.flatMap((file) => {
      const problems: string[] = [];
      const text = title(file), desc = meta(file, "description") ?? "";
      if (!text || [...text].length > 60) problems.push(`${file}: <title> is ${[...text].length} characters: ${text}`);
      if (!desc || [...desc].length > 160) problems.push(`${file}: meta description is ${[...desc].length} characters: ${desc}`);
      for (const [key, want] of [["og:title", text], ["twitter:title", text], ["og:description", desc], ["twitter:description", desc]] as const) {
        const got = meta(file, key);
        if (got !== undefined && got !== want) problems.push(`${file}: ${key} is "${got}", not "${want}"`);
      }
      return problems;
    });
    fail(offenders, "Search results cut a title after about 60 characters and a description after about 160: shorten them, and copy the same text into og:title / twitter:title and og:description / twitter:description.");
  });
});

describe("ovis.sh beta page", () => {
  const BETA_PAGES = ["ovis-site/beta/index.html", "ovis-site/zh/beta/index.html", "ovis-site/ja/beta/index.html", "ovis-site/ko/beta/index.html"];
  const SHAPES: Record<string, RegExp> = { testflight: /^https:\/\/testflight\.apple\.com\/join\/[A-Za-z0-9]+$/ };
  const links = BETA_LINKS as Record<string, string>;

  it("validates BETA_LINKS shapes, hidden beta markup, store links, section anchors and desktop beta DMG", () => {
    fail(Object.entries(links).filter(([k, l]) => !SHAPES[k] || (l && !SHAPES[k].test(l))).map(([k, l]) => `${k}: ${JSON.stringify(l)}`),
      'Set each link in BETA_LINKS (ovis-site/assets/beta.js) to the address its comment names, or to "" to keep its section hidden; a new key needs its shape in SHAPES in scripts/ovis-site.test.ts:');
    fail(BETA_PAGES.flatMap((file) => {
      const page = read(file);
      if (!page.includes('<script src="/assets/beta.js"></script>')) return [`${file}: does not load /assets/beta.js`];
      return Object.keys(links).flatMap((key) => {
        const line = new RegExp(`<(section|p)(?: [\\w-]+="[^"]*")* data-beta="${key}" hidden>(.*?)</\\1>`).exec(page);
        return [!line && `${file}: no <section> or <p> with data-beta="${key}" hidden`, line && !line[2]!.includes(`<a data-beta-link="${key}">`) && `${file}: its data-beta="${key}" element holds no <a data-beta-link="${key}">`].filter((p): p is string => !!p);
      });
    }), 'Each beta page loads /assets/beta.js and, for every key of BETA_LINKS, ships a <section> or <p> with data-beta="<key>" hidden holding an <a data-beta-link="<key>"> with no href; beta.js shows it once the link is set:');

    const rows = read(HOME).split('<div class="dl-row"').slice(1).map((r) => r.split("</div>")[0]!);
    const platform = read("ovis-site/assets/platform.js");
    const storeLinks = [["ios", APP_STORE], ["android", PLAY]] as const;
    fail([
      ...(rows.length === 2 ? [] : [`${HOME} has ${rows.length} download rows (<div class="dl-row">), not the hero's and the closing one`]),
      ...rows.flatMap((row, i) => storeLinks.filter(([, href]) => !row.includes(`<a class="dl-icon" href="${href}"`)).map(([, href]) => `${HOME} download row ${i + 1}: no <a class="dl-icon" href="${href}">`)),
      ...storeLinks.filter(([key, href]) => !platform.split("\n").some((l) => l.startsWith(`    ${key}: {`) && l.includes(`href: "${href}"`))).map(([key, href]) => `ovis-site/assets/platform.js: BUTTONS.${key} has no href: "${href}"`),
    ], `The iPhone app is on the App Store and the Android app is on Google Play: the App Store icons in both download rows of the home page link to ${APP_STORE} and the Google Play icons to ${PLAY}, and so do the iPhone and Android buttons in assets/platform.js:`);

    const ids = [...new Set([...`${read(HOME)}\n${platform}`.matchAll(/["']\/beta\/#([\w-]+)["']/g)].map(([, id]) => id!))];
    fail(BETA_PAGES.flatMap((file) => ids.filter((id) => !read(file).includes(` id="${id}"`)).map((id) => `${file}: no id="${id}"`)),
      `${HOME} and ovis-site/assets/platform.js link to these sections of the beta page: give each beta page an element with that id, or change the links:`);

    const beta = "https://github.com/devswha/ovis/releases/download/desktop-beta/Ovis-mac-arm64.dmg";
    fail(BETA_PAGES.filter((file) => !read(file).includes(`<a href="${beta}">`) || read(file).includes("https://ovis.sh/Ovis.dmg")),
      `The beta pages' Mac tile downloads the desktop app's beta (${beta}, the Mac build .github/workflows/beta.yml publishes), not the older Ovis.dmg:`);
  });
});

describe("ovis-site/sitemap.xml", () => {
  const sitemap = read("ovis-site/sitemap.xml");
  const urls = [...sitemap.matchAll(/<url>([\s\S]*?)<\/url>/g)].map(([, body]) => ({
    loc: /<loc>([^<]*)<\/loc>/.exec(body!)?.[1] ?? "",
    alternates: [...body!.matchAll(/<xhtml:link\b[^>]*>/g)].map(([t]) => attrs(t)).map((t) => `${t["hreflang"]} ${t["href"]}`).sort(),
  }));

  it("lists exactly the indexable pages and repeats each page's hreflang group", () => {
    const listed = urls.map((u) => u.loc).sort(), want = indexable.map(urlOf).sort();
    fail([...want.filter((u) => !listed.includes(u)).map((u) => `missing ${u}`), ...listed.filter((u) => !want.includes(u)).map((u) => `not an indexable page: ${u}`)],
      'ovis-site/sitemap.xml lists every HTML page without <meta name="robots" content="noindex"> (so not 404.html or the ko/index.html stub), each once, at its address (privacy/index.html is https://ovis.sh/privacy/).');
    fail(urls.some((u) => u.alternates.length) && !sitemap.includes('xmlns:xhtml="http://www.w3.org/1999/xhtml"') ? ["ovis-site/sitemap.xml"] : [],
      'A sitemap with <xhtml:link> entries declares their namespace: add xmlns:xhtml="http://www.w3.org/1999/xhtml" to its <urlset>:');
    fail(urls.flatMap(({ loc, alternates }) => {
      const file = fileOf(loc);
      const wantAlts = file && existsSync(join(repo, file)) ? hreflangs(file) : [];
      return JSON.stringify(alternates) === JSON.stringify(wantAlts) ? [] : [`${loc}: has ${JSON.stringify(alternates)}, the page has ${JSON.stringify(wantAlts)}`];
    }), 'Give each <url> in ovis-site/sitemap.xml one <xhtml:link rel="alternate" hreflang="…" href="…"/> per hreflang link of its page, and none for a page without them.');
  });
});

describe("ovis.sh structured data and translations", () => {
  const blocks = (file: string) => [...read(file).matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map(([, b]) => b!);
  const graph = (): Record<string, any>[] => blocks(HOME).flatMap((b) => JSON.parse(b)["@graph"] ?? []);
  const node = (type: string) => graph().find((e) => e["@type"] === type);

  it("parses JSON-LD on every page and validates @graph nodes, links and SoftwareApplication metadata", () => {
    fail(PAGES.flatMap((file) => blocks(file).flatMap((body, i) => {
      if (body.includes("</")) return [`${file}: JSON-LD block ${i + 1} holds "</"`];
      try { JSON.parse(body); return []; } catch (e) { return [`${file}: JSON-LD block ${i + 1}: ${(e as Error).message}`]; }
    })), 'Each <script type="application/ld+json"> holds valid JSON, with any "<" written as \\u003c.');
    fail(blocks(HOME).length === 1 ? [] : [`${HOME} has ${blocks(HOME).length}`], 'Keep exactly one <script type="application/ld+json"> in the home page, holding the whole @graph:');

    const types = graph().map((e) => e["@type"]);
    fail(["WebSite", "Person", "SoftwareApplication", "FAQPage"].filter((t) => !types.includes(t)), `Keep these nodes in the @graph of the JSON-LD in ${HOME}:`);
    const ids = new Set(graph().map((e) => e["@id"]));
    const refs: string[] = [], unstated: string[] = [], oldRepo: string[] = [];
    const walk = (value: unknown, path: string): void => {
      if (Array.isArray(value)) value.forEach((item, i) => walk(item, `${path}[${i}]`));
      else if (value && typeof value === "object") {
        const entries = Object.entries(value);
        if (entries.length === 1 && entries[0]![0] === "@id" && !ids.has(entries[0]![1])) refs.push(`${path}: ${entries[0]![1]}`);
        for (const [k, v] of entries) { if (UNSTATED.includes(k)) unstated.push(`${path}.${k}`); walk(v, `${path}.${k}`); }
      } else if (typeof value === "string" && value.includes("github.com/devswha/herdr-web-ui")) oldRepo.push(`${path}: ${value}`);
    };
    walk(graph(), "@graph");
    fail(refs, 'Each {"@id": …} reference names a node of the same @graph:');
    fail(unstated, "Leave out ratings, reviews, versions, dates and download links: the repo states none of them, and a stale one is worse than none. Remove:");
    fail(oldRepo, "Use https://github.com/devswha/ovis for the repository:");
    fail(([node("WebSite")?.["alternateName"] ?? []].flat() as string[]).filter((n) => /herdr[ -]web[ -]ui/i.test(n)),
      'Google may show the WebSite node\'s alternateName as the site\'s name in results: keep the old name off it ("ovis.sh" is the fallback). The old name belongs only on the SoftwareApplication node. Remove:');
    const app = node("SoftwareApplication")!, license = "https://github.com/devswha/ovis/blob/main/LICENSE";
    fail([
      app["offers"]?.["price"] !== "0" && `offers is ${JSON.stringify(app["offers"])}`,
      app["isAccessibleForFree"] !== true && `isAccessibleForFree is ${JSON.stringify(app["isAccessibleForFree"])}`,
      app["license"] !== license && `license is ${JSON.stringify(app["license"])}`,
      !existsSync(join(repo, "LICENSE")) && "the repository has no LICENSE file",
    ].filter((p): p is string => !!p), `The SoftwareApplication node says Ovis is free under the repository's license: keep "offers": {"@type": "Offer", "price": "0", …}, "isAccessibleForFree": true and "license": "${license}", with LICENSE in the repository:`);
    const image = app["image"], imageFile = typeof image === "string" ? fileOf(image) : undefined;
    fail(imageFile && existsSync(join(repo, imageFile)) ? [] : [`image is ${JSON.stringify(image)}`], `The SoftwareApplication image must be an absolute ${ORIGIN}/ address of a file in ovis-site/:`);
  });

  it("repeats the visible FAQ word for word", () => {
    const shape = /^<details class="faq-item"[^>]*>\s*<summary>\s*<span>([\s\S]*?)<\/span>[\s\S]*?<\/summary>\s*<div class="faq-answer">([\s\S]*?)<\/div>\s*<\/details>$/;
    const parsed = read(HOME).split('<details class="faq-item"').slice(1).map((r) => `<details class="faq-item"${r.split("</details>")[0]}</details>`).map((block, index) => ({ block, index, match: shape.exec(block) }));
    fail(parsed.filter(({ match }) => !match).map(({ block, index }) => `FAQ item ${index + 1}: ${visible(block).slice(0, 80)}`), `Keep each FAQ item in ${HOME} in this shape so the FAQPage check can read it: <details class="faq-item"><summary><span>question</span>…</summary><div class="faq-answer">answer</div></details>. These did not parse:`);
    const items = parsed.map(({ match }) => ({ name: visible(match![1]!), text: visible(match![2]!) }));
    const shown = new Map(items.map((i) => [i.name, i.text]));
    const marked = (node("FAQPage")?.["mainEntity"] ?? []) as Record<string, any>[], names = marked.map((q) => q["name"]);
    fail(marked.flatMap((q) => {
      const want = shown.get(q["name"]);
      if (want === undefined) return [`"${q["name"]}" is not a question on the page`];
      return q["acceptedAnswer"]?.["text"] === want ? [] : [`"${q["name"]}": the page answers "${want}"`];
    }), `Copy each FAQ answer into the FAQPage of the JSON-LD in ${HOME} as the page shows it (tags stripped, entities decoded, whitespace collapsed):`);
    fail(items.filter((i) => !names.includes(i.name) && !(i.name in LEFT_OUT)).map((i) => i.name), `Add these FAQ items to the FAQPage of the JSON-LD in ${HOME}, or, to leave one out on purpose, to LEFT_OUT in scripts/ovis-site.test.ts with the reason:`);
    fail(Object.keys(LEFT_OUT).filter((name) => !shown.has(name) || names.includes(name)), "Remove these from LEFT_OUT in scripts/ovis-site.test.ts: the page no longer asks them, or the FAQPage has them now:");
  });

  it("keeps #i18n-data on one line with escaped < and translates title and description", () => {
    const raw = /<script type="application\/json" id="i18n-data">([\s\S]*?)<\/script>/.exec(read(HOME))?.[1] ?? "";
    fail(raw ? [] : [HOME], 'The page script reads its translations from <script type="application/json" id="i18n-data">; keep that tag in the home page:');
    fail([raw.includes("\n") && "it spans several lines", raw.includes("<") && 'it holds a raw "<"'].filter((p): p is string => !!p), `Keep the #i18n-data JSON in ${HOME} on one line and write each "<" as \\u003c, as the rest of it does:`);
    const dict = JSON.parse(raw) as Record<string, Record<string, string>>;
    fail([title(HOME), meta(HOME, "description") ?? ""].flatMap((en) => ["zh", "ja", "ko"].flatMap((lang) => {
      const tr = dict[norm(en)]?.[lang];
      return tr && tr !== en ? [] : [`${lang} for "${norm(en)}"`];
    })), `The page script swaps document.title and the meta description through #i18n-data, keyed by their English text with whitespace collapsed. In ${HOME}, give each of these an entry with a real translation (replace the entry of the old English text):`);
  });
});

describe("ovis-site/llms.txt, _redirects, download links and _headers", () => {
  it("validates llms.txt format, links and required herdr version", () => {
    const llms = read("ovis-site/llms.txt");
    fail([!llms.startsWith("# Ovis\n\n> ") && 'it does not open with "# Ovis", a blank line and a "> " summary', !llms.includes("\n## Docs\n") && 'it has no "## Docs" section'].filter((p): p is string => !!p),
      'ovis-site/llms.txt follows llmstxt.org: "# Ovis" on the first line, a blank line, the one-paragraph summary as a "> " blockquote, then the details and a "## Docs" list of links:');
    const links = [...llms.matchAll(/\]\((https?:\/\/[^)\s]+)\)|(?<!\w)(https?:\/\/[^\s)`>]+[^\s)`>.,;:])/g)].map(([, md, bare]) => md ?? bare!);
    fail(links.length > 5 ? [] : [`${links.length} links found`], "This test found almost no links in ovis-site/llms.txt: keep the docs as [name](https://…) Markdown links, or update the link pattern in this test:");
    const routed = existsSync(join(repo, "ovis-site/_worker.js")) ? (JSON.parse(read("ovis-site/_routes.json")) as { include: string[] }).include : [];
    const routes = [...redirectRules.map(([from]) => from!), ...routed];
    const served = (url: string) => existsSync(join(repo, fileOf(url)!)) || routes.some((from) => from.endsWith("/*") ? new URL(url).pathname.startsWith(from.slice(0, -1)) : from === new URL(url).pathname || `${from}/` === new URL(url).pathname);
    fail(links.flatMap((url) => {
      if (url.startsWith(`${ORIGIN}/`) || url === ORIGIN) return served(url) ? [] : [`${url}: no file in ovis-site/, no rule in ovis-site/_redirects and no route in ovis-site/_routes.json`];
      const blob = /^https:\/\/github\.com\/devswha\/ovis\/blob\/main\/(.+)$/.exec(url);
      if (blob) return existsSync(join(repo, blob[1]!.split("#")[0]!)) ? [] : [`${url}: no ${blob[1]} in the repository`];
      return url.includes("devswha/herdr-web-ui") ? [`${url}: the repository is https://github.com/devswha/ovis now`] : [];
    }), "Fix these links in ovis-site/llms.txt: an ovis.sh link names a file in ovis-site/ or a path ovis-site/_redirects hands on, a repository link names a file on main.");
    const required = /^min_herdr_version = "([^"]+)"/m.exec(read("herdr-plugin.toml"))?.[1];
    fail(required ? [] : ["herdr-plugin.toml"], 'This test reads the herdr version Ovis needs from a min_herdr_version = "…" line in herdr-plugin.toml; point it at where that version is now:');
    fail(llms.includes(`herdr](https://github.com/herdrdev/herdr) ${required} or newer`) ? [] : [`herdr ${required}`],
      'ovis-site/llms.txt says which herdr Ovis needs: make it read "[herdr](https://github.com/herdrdev/herdr) <min_herdr_version> or newer", with the version from herdr-plugin.toml:');
  });

  it("checks _redirects targets and desktop download links against release workflows", () => {
    const ids = new Set([...read(HOME).matchAll(/\bid="([^"]+)"/g)].map(([, id]) => id!));
    fail(redirectRules.flatMap(([from, to]) => {
      const blob = /^https:\/\/github\.com\/devswha\/ovis\/blob\/main\/([^#]+)/.exec(to ?? "");
      if (blob) return existsSync(join(repo, blob[1]!)) ? [] : [`${from} -> ${to}: no ${blob[1]} in the repository`];
      const section = /^\/#(.+)$/.exec(to ?? "");
      return section && !ids.has(section[1]!) ? [`${from} -> ${to}: no id="${section[1]}" in ${HOME}`] : [];
    }), "Fix these rules in ovis-site/_redirects: a rule that hands a path to the repository names a file on main, and one to the home page names a section it has.");

    const checked = /for name in (latest-linux\.yml [\s\S]*?); do/.exec(read(".github/workflows/desktop.yml"))?.[1] ?? "";
    const desktop = checked.replace(/\\\n/g, " ").split(/\s+/).filter((n) => /^Ovis-[\w-]+\.(dmg|exe|deb|AppImage)$/.test(n));
    fail(desktop.length ? [] : [".github/workflows/desktop.yml"], "The test reads the desktop app's file names from the `for name in latest-linux.yml …` loop in .github/workflows/desktop.yml; keep that loop, or point the test at where the names went:");
    const released = new Set([...desktop, ...["mac-dmg.yml", "windows-app.yml"].flatMap((f) => [...read(`.github/workflows/${f}`).matchAll(/\bOvis\.(?:dmg|exe)\b/g)].map(([n]) => n))]);
    const ruleMap = new Map(redirectRules as [string, string][]);
    const linked = new Map<string, string>();
    for (const file of [...PAGES, "ovis-site/assets/platform.js", "README.md", "README.ko.md", "README.ja.md", "README.zh-CN.md"]) {
      for (const [, name] of read(file).matchAll(/https:\/\/ovis\.sh\/(Ovis[\w.${}-]*\.(?:dmg|exe|deb|AppImage))\b/g)) linked.set(name!, file);
    }
    const expanded = [...linked.keys()].flatMap((n) => n.includes("${") ? ["x64", "arm64"].map((cpu) => n.replace(/\$\{\w+\}/, cpu)) : [n]);
    fail(expanded.flatMap((n) => [
      ...(released.has(n) ? [] : [`${n} (${linked.get(n) ?? "platform.js"}): no release attaches it; .github/workflows/desktop.yml checks for ${desktop.join(", ")}`]),
      ...(ruleMap.get(`/${n}`) === `https://github.com/devswha/ovis/releases/latest/download/${n}` ? [] : [`${n}: no rule /${n} -> releases/latest/download/${n} in ovis-site/_redirects`]),
    ]), "Download links must name a file the release uploads, under the same name, through ovis-site/_redirects:");
    fail([...new Set(expanded.filter((n) => desktop.includes(n)))].filter((n) => !(INSTALLERS as string[]).includes(n)), "INSTALLERS in ovis-site/assets/platform.js lists every desktop installer the site links, so the version line never names a release missing one. Add:");
    fail((INSTALLERS as string[]).filter((n) => !desktop.includes(n)), "INSTALLERS in ovis-site/assets/platform.js names only files .github/workflows/desktop.yml attaches. Remove:");
    fail(desktop.filter((n) => !ruleMap.has(`/${n}`)).map((n) => `${n}: no rule in ovis-site/_redirects`), "Give each desktop installer the release uploads an ovis.sh address in ovis-site/_redirects:");
  });

  it("keeps pages.dev copies and README.md out of search without putting noindex on ovis.sh pages", () => {
    const noindexRules = read("ovis-site/_headers").split(/\n(?=\S)/).map((b) => b.split("\n").filter((l) => l.trim() && !l.startsWith("#"))).filter((l) => l.length)
      .filter(([, ...h]) => h.some((l) => /^x-robots-tag:.*noindex/i.test(l.trim()))).map(([url]) => url!.trim());
    const matches = (pattern: string, url: string) => {
      const abs = /^https:\/\/([^/]+)(\/.*)$/.exec(pattern);
      const [host, path] = abs ? [abs[1]!, abs[2]!] : [null, pattern];
      const target = new URL(url);
      const re = (part: string, stop: string) => new RegExp(`^${part.split(/(\*|:[A-Za-z]\w*)/).map((p) => p === "*" ? ".*" : p.startsWith(":") ? `[^${stop}]+` : p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("")}$`);
      return (host === null || re(host, "./").test(target.host)) && re(path, "/").test(target.pathname);
    };
    fail(["https://:project.pages.dev/*", "https://:version.:project.pages.dev/*", "/README.md"].filter((u) => !noindexRules.includes(u)), 'Keep these rules in ovis-site/_headers, each with an indented "X-Robots-Tag: noindex" line under it:');
    fail([["https://:project.pages.dev/*", "https://ovis.pages.dev/privacy/"], ["https://:version.:project.pages.dev/*", "https://feat-x.ovis.pages.dev/"]].filter(([p, u]) => !matches(p!, u!)).map(([p, u]) => `${p} does not match ${u}`),
      "matches() in scripts/ovis-site.test.ts no longer follows Cloudflare's _headers matching, so the noindex checks cannot be trusted; fix it:");
    fail(noindexRules.flatMap((p) => indexable.map(urlOf).filter((u) => matches(p, u)).map((u) => `${p} matches ${u}`)),
      "A noindex rule in ovis-site/_headers would take these ovis.sh pages out of search: narrow the rule to the pages.dev hosts or to files that are not pages.");
  });
});
