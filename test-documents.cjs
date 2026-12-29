const assert = require("node:assert/strict");
const { Module } = require("@nestjs/common");
const { NestFactory } = require("@nestjs/core");
const { PrismaService } = require("./dist/prisma/prisma.service");
const { DocumentsController } = require("./dist/modules/admin/documents");
module.exports = async function (db, admin, staff, id, other, hr) {
  process.env.HR_DOCUMENT_KEY = require("crypto")
    .randomBytes(32)
    .toString("hex");
  class TestModule {}
  Module({
    controllers: [DocumentsController],
    providers: [{ provide: PrismaService, useValue: db }],
  })(TestModule);
  const app = await NestFactory.create(TestModule, {
    logger: false,
    abortOnError: false,
  });
  try {
    await app.listen(0, "127.0.0.1");
    const base = (await app.getUrl()) + "/admin/documents/";
    const send = (cookie, path, body) =>
      fetch(base + path, {
        headers: {
          origin: process.env.ADMIN_ORIGIN || "http://localhost:3000",
          cookie,
          ...(body && !(body instanceof FormData)
            ? { "content-type": "application/json" }
            : {}),
        },
        method: body ? "POST" : "GET",
        body: body instanceof FormData ? body : JSON.stringify(body),
      });
    assert.equal((await send(hr, other)).status, 403);
    assert.equal((await send(hr, id)).status, 200);
    const path = id + "/Joining%20form";
    const review = (stage, version, note) =>
      send(hr, path, { stage, version, note });
    const bytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    );
    function upload(version, data = bytes, cookie = staff) {
      const form = new FormData();
      form.set("file", new Blob([data], { type: "image/png" }), "form.png");
      form.set("version", String(version));
      return send(cookie, path + "/upload", form);
    }
    assert.equal((await send(staff, other)).status, 403);
    assert.equal(
      (await send(staff, path, { stage: "Requested", version: 0 })).status,
      403,
    );
    assert.equal((await review("Requested", 0)).status, 201);
    assert.equal((await upload(1, bytes, admin)).status, 403);
    assert.equal((await upload(1, Buffer.from("text"))).status, 400);
    assert.equal((await upload(1, Buffer.alloc(2097153))).status, 413);
    assert.equal((await upload(1)).status, 201);
    const [row] =
      await db.$queryRaw`SELECT content FROM staff_documents WHERE employee=${id}`;
    assert(!Buffer.from(row.content).includes(bytes));
    const download = await send(admin, path + "/download");
    assert.equal(download.status, 200);
    assert.deepEqual(Buffer.from(await download.arrayBuffer()), bytes);
    assert.equal((await review("Resubmit", 2)).status, 400);
    assert.equal((await review("Resubmit", 2, "Please sign")).status, 201);
    assert.equal((await upload(3)).status, 201);
    assert.equal((await review("Approved", 2)).status, 409);
    assert.equal((await review("Approved", 4)).status, 201);
    assert.equal(
      (await (await send(staff, id)).json()).rows[0].stage,
      "Approved",
    );
    console.log("Document HTTP checks passed");
  } finally {
    await app.close();
  }
};
