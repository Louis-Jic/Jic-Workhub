import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const pages = ["dashboard", "attendance", "leave", "overtime", "calendar", "profile"];
const adminPages = ["index", "employees", "attendance", "leave", "overtime", "settings"];

test("六個員工頁面各有專屬的正方形 PNG 分頁圖示", () => {
  const iconPaths = new Set();

  for (const page of pages) {
    const html = fs.readFileSync(new URL(`../${page}.html`, import.meta.url), "utf8");
    const iconPath = `assets/favicons/${page}.png`;
    const links = html.match(/<link\b[^>]*\brel="icon"[^>]*>/g) ?? [];

    assert.equal(links.length, 1, `${page}.html 應只有一個分頁圖示`);
    assert.match(links[0], /\btype="image\/png"/);
    assert.ok(links[0].includes(`href="${iconPath}"`));
    assert.ok(!iconPaths.has(iconPath), `${page}.html 的分頁圖示不可與其他頁面共用`);
    iconPaths.add(iconPath);

    const png = fs.readFileSync(new URL(`../${iconPath}`, import.meta.url));
    assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
    assert.equal(png.readUInt32BE(16), 128, `${iconPath} 寬度應為 128px`);
    assert.equal(png.readUInt32BE(20), 128, `${iconPath} 高度應為 128px`);
  }

  assert.equal(iconPaths.size, pages.length);
});

test("登入頁使用 JIC 圖片作為分頁圖示", () => {
  const html = fs.readFileSync(new URL("../login.html", import.meta.url), "utf8");
  const links = html.match(/<link\b[^>]*\brel="icon"[^>]*>/g) ?? [];

  assert.equal(links.length, 1);
  assert.match(links[0], /\btype="image\/png"/);
  assert.ok(links[0].includes('href="assets/favicons/login.png"'));

  const png = fs.readFileSync(new URL("../assets/favicons/login.png", import.meta.url));
  assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  assert.ok(png.readUInt32BE(16) > 0);
  assert.ok(png.readUInt32BE(20) > 0);
});

test("六個管理頁面共用 JIC 分頁圖示", () => {
  for (const page of adminPages) {
    const html = fs.readFileSync(new URL(`../admin/${page}.html`, import.meta.url), "utf8");
    const links = html.match(/<link\b[^>]*\brel="icon"[^>]*>/g) ?? [];

    assert.equal(links.length, 1, `admin/${page}.html 應只有一個分頁圖示`);
    assert.match(links[0], /\btype="image\/png"/);
    assert.ok(links[0].includes('href="../assets/favicons/login.png"'));
  }
});

test("所有頁面提供同一個正方形、不透明的 JIC iPhone 主畫面圖示", () => {
  const entries = [
    ...["index", "login", ...pages].map((page) => `${page}.html`),
    ...[...adminPages, "leave-print", "overtime-print"].map((page) => `admin/${page}.html`)
  ];
  for (const entry of entries) {
    const html = fs.readFileSync(new URL(`../${entry}`, import.meta.url), "utf8");
    const links = html.match(/<link\b[^>]*\brel="apple-touch-icon"[^>]*>/g) ?? [];
    assert.equal(links.length, 1, `${entry} 應指定一個主畫面圖示`);
    assert.match(links[0], /\bsizes="180x180"/);
    const prefix = entry.startsWith("admin/") ? "../" : "";
    assert.ok(links[0].includes(`href="${prefix}assets/touch-icons/jic-180.png"`), `${entry} 應使用正確的相對路徑`);
  }
  const png = fs.readFileSync(new URL("../assets/touch-icons/jic-180.png", import.meta.url));
  assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  assert.equal(png.readUInt32BE(16), 180);
  assert.equal(png.readUInt32BE(20), 180);
  assert.equal(png[25], 2, "主畫面圖示應為不透明 RGB PNG");
});
