"use strict";

// Reddit posts are read from the page Reddit serves to other websites, so a
// post's video downloads without a Reddit sign-in.

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const path = require("node:path");
const { Readable } = require("node:stream");
const test = require("node:test");

const { createRedditPosts, readEmbedPage, readRedditLink } = require("../backend/services/reddit-post");

const quiet = { info() {}, warn() {}, error() {} };
const escape = (text) => text.replace(/&/g, "&amp;").replace(/"/g, "&quot;");

function embedPage({ id = "1yrshi1", url = "https://v.redd.it/m76t4x0r1b9i1", type = "video", title = "A card &amp; a pen: 100%", author = "Some-One_1", poster = "https://external-preview.redd.it/a.png?format=pjpg&auto=webp&s=1%2F2" } = {}) {
  const data = JSON.stringify({ post: { id: `t3_${id}`, url, created_timestamp: Date.UTC(2026, 11, 24, 5), type }, subreddit: { name: "x" } });
  return `<html><shreddit-screenview-data data="${escape(data)}"></shreddit-screenview-data>
    <a href="https://www.reddit.com/user/${author}">u/${author}</a>
    ${title ? `<h1 class="big">${title}</h1>` : ""}
    <shreddit-player src="x" poster="${escape(poster)}"></shreddit-player></html>`;
}

// Stands in for https.get: answers by address and remembers what was asked.
function site(answers) {
  const asked = [];
  const get = (address, _options, respond) => {
    const request = new EventEmitter();
    request.destroy = () => {};
    asked.push(String(address));
    let answer = answers[String(address)];
    if (Array.isArray(answer)) answer = answer.shift();
    setImmediate(() => {
      if (!answer) return request.emit("error", new Error("offline"));
      const response = Readable.from([Buffer.from(answer.body || "")]);
      response.statusCode = answer.status || 200;
      response.headers = { "content-type": answer.type || "text/html", ...(answer.location ? { location: answer.location } : {}) };
      return respond(response);
    });
    return request;
  };
  const lookup = (_host, _options, done) => done(null, [{ address: "93.184.216.34", family: 4 }]);
  return { asked, posts: (more = {}) => createRedditPosts({ get, lookup, logger: quiet, ...more }) };
}

const POST = "https://www.reddit.com/r/oddlysatisfying/comments/1yrshi1/creating_a_card/";
const EMBED = "https://embed.reddit.com/r/oddlysatisfying/comments/1yrshi1/";
const VIDEO = "https://v.redd.it/m76t4x0r1b9i1/DASHPlaylist.mpd";

test("every form of a post link names the same post", () => {
  for (const link of [
    POST,
    "https://old.reddit.com/r/oddlysatisfying/comments/1yrshi1",
    "http://reddit.com/r/oddlysatisfying/comments/1yrshi1/creating_a_card/?utm_source=share&utm_medium=web3x",
    "https://new.reddit.com/r/oddlysatisfying/comments/1YRSHI1/creating_a_card/nkt4abc/",
  ]) {
    assert.deepEqual(readRedditLink(link), { post: "1yrshi1", community: "oddlysatisfying" }, link);
  }
  for (const link of [
    "https://redd.it/1yrshi1",
    "https://www.reddit.com/comments/1yrshi1",
    "https://www.reddit.com/gallery/1yrshi1",
    "https://www.reddit.com/user/someone/comments/1yrshi1/a_title/",
  ]) {
    assert.deepEqual(readRedditLink(link), { post: "1yrshi1", community: "" }, link);
  }
  assert.deepEqual(readRedditLink("https://v.redd.it/m76t4x0r1b9i1"), { video: "m76t4x0r1b9i1" });
  assert.deepEqual(readRedditLink("https://www.reddit.com/video/m76t4x0r1b9i1"), { video: "m76t4x0r1b9i1" });
  assert.deepEqual(readRedditLink("https://www.reddit.com/r/cats/s/mqNof1kbPG?x=1"), { share: "https://www.reddit.com/r/cats/s/mqNof1kbPG" });
});

test("other links are left alone", () => {
  for (const link of [
    "https://www.reddit.com/", "https://www.reddit.com/r/cats/", "https://www.reddit.com/user/someone/submitted/",
    "https://www.reddit.com/r/cats/search?q=/comments/1yrshi1/", "https://notreddit.com/r/cats/comments/1yrshi1/",
    "https://reddit.com.example.org/r/cats/comments/1yrshi1/", "https://user:pw@www.reddit.com/r/cats/comments/1yrshi1/",
    "https://www.reddit.com:8443/r/cats/comments/1yrshi1/", "ftp://www.reddit.com/r/cats/comments/1yrshi1/",
    VIDEO, "https://i.redd.it/abcdefgh1.jpeg", "https://youtu.be/dQw4w9WgXcQ", "dQw4w9WgXcQ", "", null, undefined, 42,
  ]) {
    assert.equal(readRedditLink(link), null, String(link));
  }
});

test("the page must show the post that was asked for", () => {
  assert.equal(readEmbedPage(embedPage(), "1yrshi1").address, VIDEO);
  assert.equal(readEmbedPage(embedPage(), "1zzzzzz"), null);
  assert.equal(readEmbedPage("<h1>Page not found</h1>", "1yrshi1"), null);
  assert.equal(readEmbedPage('<shreddit-screenview-data data="{broken">', "1yrshi1"), null);
  assert.equal(readEmbedPage(embedPage({ url: POST, type: "multi_media" }), "1yrshi1"), null);
});

test("yt-dlp gets the video's own address, with the post's name, account and date", async () => {
  const { asked, posts } = site({ [EMBED]: { body: embedPage() } });
  const reddit = posts();
  const args = await reddit.forYtDlp(["--no-playlist", "-o", "C:\\x\\a.%(ext)s", POST, "--embed-metadata"]);
  assert.deepEqual(args, [
    "--no-playlist", "-o", "C:\\x\\a.%(ext)s", VIDEO,
    "--replace-in-metadata", "title", "(?s)^.*$", "A card & a pen: 100%",
    "--parse-metadata", "u/Some-One_1:%(uploader)s",
    "--parse-metadata", "20261224:%(upload_date)s",
    "--parse-metadata", "https\\://external-preview.redd.it/a.png?format=pjpg&auto=webp&s=1%%2F2:%(thumbnail)s",
    "--parse-metadata", "https\\://www.reddit.com/r/oddlysatisfying/comments/1yrshi1/creating_a_card/:%(webpage_url)s",
    "--embed-metadata",
  ]);
  // Reading the details and downloading are two runs; the post is read once.
  await reddit.forYtDlp([POST]);
  assert.deepEqual(asked, [EMBED]);
});

test("a share link from the phone app leads to its post", async () => {
  const share = "https://www.reddit.com/r/cats/s/mqNof1kbPG";
  const { asked, posts } = site({ [share]: { status: 301, location: `${POST}?share_id=abc` }, [EMBED]: { body: embedPage() } });
  assert.equal((await posts().find(share)).address, VIDEO);
  assert.deepEqual(asked, [share, EMBED]);
});

test("a share link that leads away from Reddit is not followed", async () => {
  const share = "https://www.reddit.com/r/cats/s/mqNof1kbPG";
  const { asked, posts } = site({ [share]: { status: 301, location: "http://127.0.0.1/comments/1yrshi1/" } });
  assert.deepEqual(await posts().forYtDlp([share]), [share]);
  assert.deepEqual(asked, [share]);
});

test("a video's bare address needs no page at all", async () => {
  const { asked, posts } = site({});
  const args = await posts().forYtDlp(["https://v.redd.it/m76t4x0r1b9i1"]);
  assert.equal(args[0], VIDEO);
  assert.equal(args[4], "Reddit video");
  assert.deepEqual(asked, []);
});

test("a title missing from the page comes from Reddit's description of the post", async () => {
  const about = `https://www.reddit.com/oembed?url=${encodeURIComponent("https://www.reddit.com/r/oddlysatisfying/comments/1yrshi1/")}`;
  const { posts } = site({
    [EMBED]: { body: embedPage({ title: "", type: "link" }) },
    [about]: { type: "application/json", body: JSON.stringify({ title: "Named \\ here", author_name: "x y" }) },
  });
  const args = await posts().forYtDlp([POST]);
  assert.equal(args[4], "Named \\\\ here");
});

test("a title that starts with a link is not taken for the video's address", async () => {
  const title = "https://example.com needs a fix";
  const { posts } = site({ [EMBED]: { body: embedPage({ title }) } });
  const args = await posts().forYtDlp(["--no-playlist", POST]);
  assert.equal(args.find((arg) => /^https?:\/\//i.test(arg)), VIDEO);
  assert.ok(args.includes(title));
});

test("a post Reddit does not show goes to yt-dlp unchanged, and is asked for again later", async () => {
  let time = 0;
  const { asked, posts } = site({ [EMBED]: [undefined, undefined, { body: embedPage() }] });
  const reddit = posts({ now: () => time });
  const args = ["--no-playlist", POST];
  assert.equal(await reddit.forYtDlp(args), args);
  assert.equal(await reddit.forYtDlp(args), args);
  assert.equal(asked.length, 2);
  time = 60_000;
  assert.equal((await reddit.forYtDlp(args))[1], VIDEO);
});

test("a post that only points to another site is read there", async () => {
  const video = "https://www.youtube.com/watch?v=dQw4w9WgXcQ";
  const { posts } = site({ [EMBED]: { body: embedPage({ url: video, type: "link" }) } });
  assert.equal(await posts().followLink(POST), video);
  for (const local of ["http://example.com/v", "https://127.0.0.1/v", "https://router.lan/v", "https://i.redd.it/abcdefgh1.gif"]) {
    const { posts: other } = site({ [EMBED]: { body: embedPage({ url: local, type: "link" }) } });
    assert.equal(await other().followLink(POST), POST, local);
  }
  assert.equal(await posts().followLink("https://vimeo.com/1"), "https://vimeo.com/1");
  assert.equal(await posts().followLink(undefined), undefined);
});

test("a post is not followed to a name that leads into the local network", async () => {
  const { posts } = site({ [EMBED]: { body: embedPage({ url: "https://example.com/v", type: "link" }) } });
  const names = [];
  const lookup = (host, _options, done) => {
    names.push(host);
    done(Object.assign(new Error("Not a public address"), { code: "ENOTPUBLIC" }));
  };
  assert.equal(await posts({ lookup }).followLink(POST), POST);
  assert.deepEqual(names, ["example.com"]);
  // A name that never answers does not hold the download up.
  assert.equal(await posts({ lookup() {}, timeoutMs: 20 }).followLink(POST), POST);
});

test("a photo post says there is no video, instead of asking for a sign-in", async () => {
  for (const type of ["image", "gallery"]) {
    const { posts } = site({ [EMBED]: { body: embedPage({ url: "https://i.redd.it/abcdefgh1.jpeg", type }) } });
    await assert.rejects(posts().forYtDlp([POST]), (error) => {
      assert.match(error.message, /no video in this Reddit post/);
      assert.equal(error.classification.retryable, false);
      assert.equal(error.classification.userMessage, error.message);
      return true;
    });
  }
});

test("both the download and every yt-dlp run go through it", () => {
  const server = fs.readFileSync(path.join(__dirname, "..", "server.js"), "utf8");
  assert.match(server, /const videoUrl = await redditPosts\.followLink\(postAddress\(requestedUrl\)\);/);
  assert.match(server, /baseArgs = await redditPosts\.forYtDlp\(baseArgs\);/);
});
