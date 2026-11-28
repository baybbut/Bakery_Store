import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createApp, encode } from "../server/app.js";
import { createStaff } from "../server/admin.js";
import { openDatabase, dumpSql, PRODUCTS, itemsOf } from "../server/db.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
async function fixture(t) {
  const db = openDatabase(":memory:"),
    mail = [];
  const server = createApp({ db, mailSink: (m) => mail.push(m) }).listen(
    0,
    "127.0.0.1",
  );
  await new Promise((r) => server.once("listening", r));
  t.after(
    () =>
      new Promise((r) =>
        server.close(() => {
          db.close();
          r();
        }),
      ),
  );
  const base = "http://127.0.0.1:" + server.address().port;
  function client() {
    let cookie = "";
    return Object.assign(async (path, method = "GET", body) => {
      const res = await fetch(base + "/api" + path, {
        method,
        headers: { "Content-Type": "application/json", Cookie: cookie },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "manual",
      });
      if (res.headers.get("set-cookie"))
        cookie = res.headers.get("set-cookie").split(";")[0];
      const data = await res
        .json()
        .catch(() => ({ location: res.headers.get("location") }));
      return { status: res.status, ...data };
    }, { base, cookie: () => cookie });
  }
  return { db, mail, client };
}
const account = {
  name: "Khách Rookie",
  email: "hello@example.com",
  phone: "0901234567",
  password: "Rookie123!",
  confirm: "Rookie123!",
};
const shipping = {
  name: "Khách Rookie",
  phone: "0901234567",
  address: "123 Nguyễn Trãi, phường Bến Thành, TP Hồ Chí Minh",
  note: "Viết lời chúc sinh nhật",
};
test("customer lifecycle: accounts, server cart, checkout, ownership, cancellation, reviews and password security", async (t) => {
  const { db, client } = await fixture(t),
    a = client(),
    b = client();
  assert.equal((await a("/cart")).status, 401);
  assert.equal(
    (await a("/auth/register", "POST", { ...account, confirm: "different" }))
      .status,
    400,
  );
  assert.equal((await a("/auth/register", "POST", account)).status, 201);
  assert.equal((await b("/auth/register", "POST", account)).status, 409);
  assert.equal(
    (
      await b("/auth/register", "POST", {
        ...account,
        email: "other@example.com",
        phone: "0912345678",
      })
    ).status,
    201,
  );
  assert.equal((await a("/auth/me")).user.email, account.email);
  assert.equal((await a("/products?q=dau")).products.length, 1);
  assert.equal(
    (await a("/products?max=100000&sort=price-asc")).products[0].price,
    65000,
  );
  assert.equal((await a("/cart/1", "PUT", { qty: 1.2 })).status, 400);
  assert.equal((await a("/cart/1", "PUT", { qty: 21 })).status, 409);
  assert.equal((await a("/cart/1", "PUT", { qty: 2 })).items[0].qty, 2);
  assert.equal((await b("/cart")).items.length, 0);
  assert.equal((await a("/favorites/1", "PUT", { saved: true })).status, 200);
  assert.deepEqual((await a("/favorites")).ids, [1]);
  assert.equal((await a("/favorites/1", "PUT", { saved: false })).status, 200);
  const before = (await a("/products/1")).product.stock;
  const bad = await a("/checkout", "POST", {
    key: "bad-checkout",
    payment: "cod",
    shipping: {},
  });
  assert.equal(bad.status, 400);
  assert.equal((await a("/products/1")).product.stock, before);
  const c = await a("/checkout", "POST", {
    key: "checkout-one",
    payment: "cod",
    shipping,
    total: 1,
  });
  assert.equal(c.status, 201);
  assert.equal(c.order.total, 370000);
  assert.equal(c.order.fee, 0);
  assert.equal(c.order.items.length, 1);
  assert.equal((await a("/cart")).items.length, 0);
  assert.equal((await a("/products/1")).product.stock, before - 2);
  assert.equal(
    (
      await a("/checkout", "POST", {
        key: "checkout-one",
        payment: "cod",
        shipping,
      })
    ).order.id,
    c.order.id,
  );
  assert.equal((await b("/orders/" + c.order.id)).status, 404);
  assert.equal(
    (await b("/orders/" + c.order.id + "/cancel", "POST")).status,
    404,
  );
  assert.equal(
    (
      await a("/products/1/reviews", "POST", {
        rating: 5,
        content: "Bánh rất ngon!",
      })
    ).status,
    403,
  );
  assert.equal(
    (await a("/orders/" + c.order.id + "/cancel", "POST")).order.status,
    "cancelled",
  );
  assert.equal((await a("/products/1")).product.stock, before);
  assert.equal(
    (await a("/orders/" + c.order.id + "/cancel", "POST")).status,
    409,
  );
  await a("/cart/1", "PUT", { qty: 1 });
  const delivered = (
    await a("/checkout", "POST", {
      key: "checkout-two",
      payment: "cod",
      shipping,
    })
  ).order;
  // Staff delivery is an external prerequisite; fixture represents an actually delivered order.
  db.prepare("UPDATE orders SET status='delivered' WHERE id=?").run(
    delivered.id,
  );
  assert.equal((await a("/products/1/reviews")).canReview, true);
  assert.equal(
    (
      await a("/products/1/reviews", "POST", {
        rating: 6,
        content: "Bánh rất ngon!",
      })
    ).status,
    400,
  );
  assert.equal(
    (await a("/products/1/reviews", "POST", { rating: 5, content: "x".repeat(2001) })).status,
    400,
  );
  // Stars alone are enough; the comment is optional.
  assert.equal((await a("/products/1/reviews", "POST", { rating: 5 })).status, 201);
  assert.equal(
    (
      await a("/products/1/reviews", "POST", {
        rating: 4,
        content: "Thêm đánh giá",
      })
    ).status,
    409,
  );
  const review = await b("/products/1/reviews");
  assert.equal(review.average, 5);
  assert.equal(review.reviews.length, 1);
  assert.equal(review.reviews[0].content, "");
  assert.equal(
    (
      await a("/profile", "PATCH", {
        ...account,
        email: "other@example.com",
        address: shipping.address,
      })
    ).status,
    409,
  );
  assert.equal(
    (
      await a("/profile", "PATCH", {
        ...account,
        name: "Tên mới",
        address: shipping.address,
      })
    ).user.name,
    "Tên mới",
  );
  assert.equal(
    (
      await a("/profile/password", "POST", {
        current: "bad",
        password: "Newpassword123",
        confirm: "Newpassword123",
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await a("/profile/password", "POST", {
        current: account.password,
        password: "Newpassword123",
        confirm: "Newpassword123",
      })
    ).status,
    200,
  );
  assert.equal((await a("/auth/me")).user, null);
  assert.equal(
    (
      await a("/auth/login", "POST", {
        email: account.email,
        password: account.password,
      })
    ).status,
    401,
  );
  assert.equal(
    (
      await a("/auth/login", "POST", {
        email: account.email,
        password: "Newpassword123",
      })
    ).status,
    200,
  );
  await a("/auth/logout", "POST");
  assert.equal((await a("/orders")).status, 401);
  assert.ok(
    !JSON.stringify(db.prepare("SELECT password FROM users").all()).includes(
      account.password,
    ),
  );
});
test("UC9.3 / 1.1.1 forgot password resets to an initial password sent only by email", async (t) => {
  const { client, mail, db } = await fixture(t),
    a = client(),
    admin = client();
  await a("/auth/register", "POST", account);
  // Unknown account: the report asks for an error.
  assert.equal((await a("/auth/forgot", "POST", { email: "missing@example.com" })).status, 404);
  assert.equal((await a("/auth/forgot", "POST", { email: "not-an-email" })).status, 400);
  const r = await a("/auth/forgot", "POST", { email: account.email });
  assert.equal(r.status, 200);
  assert.equal(mail.length, 1);
  const initial = mail[0].text.match(/khởi tạo lại: (\S+)/)[1];
  // The new password goes to the owner's mailbox only, never into the response.
  assert.ok(!JSON.stringify(r).includes(initial));
  assert.equal((await a("/auth/me")).user, null);
  assert.equal((await a("/auth/login", "POST", { email: account.email, password: account.password })).status, 401);
  assert.equal((await a("/auth/login", "POST", { email: account.email, password: initial })).status, 200);
  // Same flow for staff on the admin login page.
  createStaff(db, encode, { name: "Chủ tiệm", email: "boss@example.com", role: "admin", password: "1234" });
  assert.equal((await admin("/admin/forgot", "POST", { email: "nobody@example.com" })).status, 404);
  await admin("/admin/forgot", "POST", { email: "boss@example.com" });
  const staffInitial = mail[1].text.match(/khởi tạo lại: (\S+)/)[1];
  assert.equal((await admin("/admin/login", "POST", { email: "boss@example.com", password: "1234" })).status, 401);
  assert.equal((await admin("/admin/login", "POST", { email: "boss@example.com", password: staffInitial })).status, 200);
});
test("stock is transactional, checkout cannot oversell and failed checkout leaves cart intact", async (t) => {
  const { client, db } = await fixture(t),
    a = client(),
    b = client();
  await a("/auth/register", "POST", account);
  await b("/auth/register", "POST", {
    ...account,
    email: "second@example.com",
    phone: "0912345678",
  });
  db.prepare("UPDATE products SET stock=1 WHERE id=1").run();
  await a("/cart/1", "PUT", { qty: 1 });
  await b("/cart/1", "PUT", { qty: 1 });
  const results = await Promise.all([
    a("/checkout", "POST", { key: "parallel-aaa", payment: "cod", shipping }),
    b("/checkout", "POST", { key: "parallel-bbb", payment: "cod", shipping }),
  ]);
  assert.deepEqual(results.map((x) => x.status).sort(), [201, 409]);
  assert.equal((await a("/products/1")).product.stock, 0);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM orders").get().n, 1);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM cart").get().n, 1);
});
test("VNPay callback signatures, amounts, idempotency and failed/expired stock reservations", async (t) => {
  const previous = { ...process.env };
  process.env.VNPAY_TMN_CODE = "TESTTMN";
  process.env.VNPAY_HASH_SECRET = "test-secret-only";
  process.env.APP_URL = "http://localhost:5173";
  t.after(() => {
    for (const k of ["VNPAY_TMN_CODE", "VNPAY_HASH_SECRET", "APP_URL"])
      if (previous[k] === undefined) delete process.env[k];
      else process.env[k] = previous[k];
  });
  const { client, db } = await fixture(t),
    a = client();
  await a("/auth/register", "POST", account);
  await a("/cart/1", "PUT", { qty: 2 });
  const before = (await a("/products/1")).product.stock;
  const start = await a("/checkout", "POST", {
    key: "vnpay-first",
    payment: "vnpay",
    shipping,
  });
  assert.equal(start.status, 200);
  const url = new URL(start.redirect),
    id = url.searchParams.get("vnp_TxnRef");
  assert.equal((await a("/products/1")).product.stock, before - 2);
  assert.equal((await a("/orders")).orders.length, 0);
  function callback(id, success, amount = 37000000, signature = true) {
    const p = {
      vnp_TxnRef: id,
      vnp_Amount: String(amount),
      vnp_TmnCode: "TESTTMN",
      vnp_ResponseCode: success ? "00" : "24",
      vnp_TransactionStatus: success ? "00" : "02",
    };
    const query = Object.keys(p)
      .sort()
      .map(
        (k) =>
          encodeURIComponent(k) +
          "=" +
          encodeURIComponent(p[k]).replace(/%20/g, "+"),
      )
      .join("&");
    return (
      "/payments/vnpay/ipn?" +
      query +
      "&vnp_SecureHash=" +
      (signature
        ? createHmac("sha512", "test-secret-only").update(query).digest("hex")
        : "bad")
    );
  }
  assert.equal((await a(callback(id, true, 37000000, false))).RspCode, "97");
  assert.equal((await a(callback(id, true, 1))).RspCode, "97");
  assert.equal((await a(callback(id, false))).RspCode, "00");
  assert.equal((await a("/products/1")).product.stock, before);
  assert.equal((await a("/cart")).items.length, 1);
  const next = await a("/checkout", "POST", {
    key: "vnpay-second",
    payment: "vnpay",
    shipping,
  });
  const id2 = new URL(next.redirect).searchParams.get("vnp_TxnRef");
  await a("/cart/1", "PUT", { qty: 3 });
  assert.equal((await a(callback(id2, true))).RspCode, "00");
  assert.equal((await a(callback(id2, true))).RspCode, "00");
  assert.equal((await a("/orders")).orders.length, 1);
  assert.equal((await a("/orders")).orders[0].payment_status, "paid");
  assert.equal((await a("/cart")).items[0].qty, 1);
  assert.equal((await a("/products/1")).product.stock, before - 2);
  const third = await a("/checkout", "POST", {
    key: "vnpay-expiry",
    payment: "vnpay",
    shipping,
  });
  const id3 = new URL(third.redirect).searchParams.get("vnp_TxnRef");
  assert.equal(
    (
      await a("/checkout", "POST", {
        key: "vnpay-expiry",
        payment: "cod",
        shipping,
      })
    ).status,
    409,
  );
  db.prepare("UPDATE payment_attempts SET expires=0 WHERE id=?").run(id3);
  await a("/products");
  assert.equal((await a("/products/1")).product.stock, before - 2);
  assert.equal(
    db.prepare("SELECT status FROM payment_attempts WHERE id=?").get(id3)
      .status,
    "expired",
  );
  db.prepare("UPDATE products SET stock=0 WHERE id=1").run();
  assert.equal((await a(callback(id3, true, 21000000))).RspCode, "00");
  assert.equal((await a(callback(id3, true, 21000000))).RspCode, "00");
  const late = (await a("/orders")).orders.find(
    (o) => o.status === "payment_review",
  );
  assert.equal(late.payment_status, "paid");
  assert.equal((await a("/orders")).orders.length, 2);
  assert.equal((await a("/cart")).items[0].qty, 1);
  assert.equal((await a("/products/1")).product.stock, 0);
});
test("admin: staff accounts, permissions, orders, catalog, customers, reviews, stats and settings", async (t) => {
  const { db, client } = await fixture(t),
    shop = client(),
    admin = client(),
    clerk = client();
  createStaff(db, encode, { name: "Chủ tiệm", email: "boss@example.com", role: "admin", password: "1234" });
  // Staff and customers are separate: neither can log in on the other side.
  assert.equal((await admin("/admin/stats")).status, 401);
  assert.equal((await admin("/auth/login", "POST", { email: "boss@example.com", password: "1234" })).status, 401);
  await shop("/auth/register", "POST", account);
  assert.equal((await shop("/admin/login", "POST", { email: account.email, password: account.password })).status, 401);
  assert.equal((await shop("/admin/stats")).status, 401);
  assert.equal((await admin("/admin/login", "POST", { email: "boss@example.com", password: "1234" })).status, 200);
  assert.equal((await admin("/admin/me")).user.role, "admin");
  assert.equal((await admin("/auth/me")).user, null);

  // Staff management + permissions.
  const staffBody = { name: "Bé Na", email: "na@example.com", phone: "0911111111", role: "staff", perms: ["orders"], password: "Staff12345" };
  const made = await admin("/admin/staff", "POST", staffBody);
  assert.equal(made.status, 201);
  const na = made.staff.find((s) => s.email === "na@example.com");
  // An old-style whole-area permission still means every action of that area.
  assert.deepEqual(na.perms, ["orders.view", "orders.update", "orders.cancel"]);
  assert.equal((await clerk("/admin/login", "POST", { email: na.email, password: "Staff12345" })).status, 200);
  assert.equal((await clerk("/admin/orders")).status, 200);
  assert.equal((await clerk("/admin/products")).status, 403);
  assert.equal((await clerk("/admin/staff")).status, 403);
  assert.equal((await clerk("/admin/settings")).status, 403);
  const me = (await admin("/admin/me")).user;
  assert.equal((await admin(`/admin/staff/${me.id}`, "PUT", { ...me, role: "staff" })).status, 409);
  assert.equal((await admin(`/admin/staff/${me.id}`, "DELETE")).status, 409);
  await admin(`/admin/staff/${na.id}`, "PUT", { ...staffBody, active: false, password: "" });
  assert.equal((await clerk("/admin/orders")).status, 401);

  // Categories: add, rename carries to products, delete blocked while in use.
  let cats = (await admin("/admin/categories", "POST", { name: "Bánh su", description: "Su kem" })).categories;
  assert.equal((await admin("/admin/categories", "POST", { name: "Bánh su" })).status, 409);
  const kem = cats.find((x) => x.name === "Bánh kem");
  assert.equal(kem.products, 2);
  assert.equal((await admin(`/admin/categories/${kem.id}`, "DELETE")).status, 409);
  await admin(`/admin/categories/${kem.id}`, "PUT", { name: "Bánh kem sinh nhật" });
  assert.equal((await shop("/products/1")).product.type, "Bánh kem sinh nhật");
  assert.ok((await shop("/categories")).categories.includes("Bánh su"));

  // Products: validation, create, hide, delete.
  assert.equal((await admin("/admin/products", "POST", { name: "Su", type: "Không có", price: 20000, stock: 1 })).status, 400);
  const list = (await admin("/admin/products", "POST", { name: "Su kem", type: "Bánh su", price: 20000, stock: 3, img: "https://example.com/su.jpg" })).products;
  const su = list.find((p) => p.name === "Su kem");
  assert.equal(su.img, "https://example.com/su.jpg");
  await admin(`/admin/products/${su.id}`, "PUT", { ...su, active: false });
  assert.ok(!(await shop("/products")).products.some((p) => p.id === su.id));
  assert.ok(!(await admin(`/admin/products/${su.id}`, "DELETE")).products.some((p) => p.id === su.id));

  // Orders + stats.
  await shop("/cart/1", "PUT", { qty: 2 });
  const { order } = await shop("/checkout", "POST", { key: "admin-order-1", payment: "cod", shipping });
  // COD money is collected on delivery: a new order is pending money, not revenue.
  let stats = await admin("/admin/stats?group=month");
  assert.equal(stats.orders, 1);
  assert.equal(stats.revenue, 0);
  assert.equal(stats.pending, order.total);
  assert.equal(stats.customers, 1);
  assert.equal((await admin("/admin/stats?from=2026-02-01&to=2026-01-01")).status, 400);
  const move = (id, status) => admin(`/admin/orders/${id}/status`, "POST", { status });
  assert.equal((await move(order.id, "delivered")).status, 409);
  await move(order.id, "processing");
  await move(order.id, "shipping");
  assert.equal((await admin("/admin/stats")).revenue, 0);
  assert.equal((await move(order.id, "delivered")).order.status, "delivered");
  stats = await admin("/admin/stats?group=month");
  assert.equal(stats.revenue, order.total);
  assert.equal(stats.delivered, 1);
  assert.equal(stats.pending, 0);
  assert.equal(stats.series.at(-1).revenue, order.total);
  assert.equal(stats.categories[0].name, "Bánh kem sinh nhật");
  assert.equal((await admin("/admin/customers")).customers[0].spent, order.total);
  // Cancelling restores stock and never counts as revenue.
  await shop("/cart/1", "PUT", { qty: 1 });
  const { order: other } = await shop("/checkout", "POST", { key: "admin-order-1b", payment: "cod", shipping });
  await move(other.id, "processing");
  assert.equal((await move(other.id, "cancelled")).order.status, "cancelled");
  assert.equal((await admin("/admin/products")).products[0].stock, 18);
  assert.equal((await admin("/admin/stats")).revenue, order.total);
  assert.equal((await admin("/admin/orders")).orders[0].customer, account.name);

  // Customers: add, edit, details, lock blocks login and live session.
  const cust = (await admin("/admin/customers")).customers;
  assert.deepEqual(cust.map((x) => x.email), [account.email]);
  assert.equal((await admin("/admin/customers", "POST", { ...account, password: "Khach12345" })).status, 409);
  await admin("/admin/customers", "POST", { name: "Khách Mới", email: "new@example.com", phone: "0922222222", address: "", password: "Khach12345" });
  const id = cust[0].id;
  assert.equal((await admin(`/admin/customers/${id}`)).orders.length, 2);
  await admin(`/admin/customers/${id}`, "PUT", { ...account, name: "Khách Đổi Tên" });
  await admin(`/admin/customers/${id}/lock`, "POST", { locked: true });
  assert.equal((await shop("/cart")).status, 401);
  assert.equal((await shop("/auth/login", "POST", account)).status, 403);
  await admin(`/admin/customers/${id}/lock`, "POST", { locked: false });
  assert.equal((await shop("/auth/login", "POST", account)).user.name, "Khách Đổi Tên");

  // Settings: payment methods, shipping fee, closing the shop.
  const settings = (await admin("/admin/settings")).settings;
  assert.equal((await admin("/admin/settings", "PUT", { ...settings, cod: false, vnpay: false })).status, 400);
  await admin("/admin/settings", "PUT", { ...settings, shippingFee: 10000, freeShippingFrom: 99999999, cod: true, open: false });
  assert.equal((await shop("/config")).shippingFee, 10000);
  assert.equal((await shop("/cart/1", "PUT", { qty: 1 })).status, 503);
  await admin("/admin/settings", "PUT", { ...settings, shippingFee: 10000, freeShippingFrom: 99999999 });
  await shop("/cart/1", "PUT", { qty: 1 });
  assert.equal((await shop("/checkout", "POST", { key: "admin-order-2", payment: "cod", shipping })).order.fee, 10000);
  const backup = await fetch(admin.base + "/api/admin/backup", { headers: { Cookie: admin.cookie() } }).then((r) => r.text());
  assert.match(backup, /INSERT INTO "products"/);
  assert.doesNotMatch(backup, /staff_sessions/);

  // Reviews: reply, admin-only delete.
  assert.equal((await admin("/admin/reviews/nope/reply", "PUT", { reply: "Cảm ơn" })).status, 404);
  assert.equal((await admin("/admin/reviews/nope", "DELETE")).status, 404);
  await admin("/admin/logout", "POST");
  assert.equal((await admin("/admin/me")).status, 401);
});
test("SQL export restores staff, customers, catalog and settings into an empty database", () => {
  const db = openDatabase(":memory:");
  createStaff(db, encode, { name: "Chủ tiệm", email: "boss@example.com", role: "admin", password: "1234" });
  db.prepare("INSERT INTO users(id,name,email,phone,address,password,locked) VALUES('u1','Khách ''Rookie''','k@example.com','0900000000','',?,1)").run(encode("Khach12345"));
  db.prepare("INSERT INTO settings VALUES('shippingFee','15000')").run();
  db.prepare("INSERT INTO sessions VALUES('secret','u1',?)").run(Date.now() + 1000);
  const sql = dumpSql(db),
    copy = new DatabaseSync(":memory:");
  copy.exec(sql);
  assert.equal(copy.prepare("SELECT email FROM staff").get().email, "boss@example.com");
  assert.equal(copy.prepare("SELECT name,locked FROM users").get().name, "Khách 'Rookie'");
  assert.equal(copy.prepare("SELECT COUNT(*) n FROM products").get().n, 4);
  assert.equal(copy.prepare("SELECT value FROM settings WHERE key='shippingFee'").get().value, "15000");
  assert.doesNotMatch(sql, /secret/);
});
test("admin purchases add stock atomically and need the purchases permission", async (t) => {
  const { db, client } = await fixture(t),
    admin = client(),
    clerk = client();
  createStaff(db, encode, { name: "Chủ tiệm", email: "boss@example.com", role: "admin", password: "1234" });
  createStaff(db, encode, { name: "Bé Na", email: "na@example.com", perms: ["orders"], password: "Staff12345" });
  await admin("/admin/login", "POST", { email: "boss@example.com", password: "1234" });
  await clerk("/admin/login", "POST", { email: "na@example.com", password: "Staff12345" });
  assert.equal((await clerk("/admin/purchases")).status, 403);
  const stock = (id) => db.prepare("SELECT stock FROM products WHERE id=?").get(id).stock;
  assert.equal((await admin("/admin/purchases", "POST", { supplier: "Lò A", items: [] })).status, 400);
  assert.equal((await admin("/admin/purchases", "POST", { supplier: "Lò A", items: [{ id: 1, qty: 0, cost: 1 }] })).status, 400);
  // A bad line rolls back the whole receipt, including earlier valid lines.
  assert.equal((await admin("/admin/purchases", "POST", { supplier: "Lò A", items: [{ id: 1, qty: 5, cost: 1 }, { id: 999, qty: 1, cost: 1 }] })).status, 404);
  assert.equal(stock(1), 20);
  const r = await admin("/admin/purchases", "POST", { supplier: "Lò A", note: "Giao sáng", items: [{ id: 1, qty: 5, cost: 90000 }, { id: 3, qty: 10, cost: 30000 }] });
  assert.equal(r.status, 201);
  assert.equal(stock(1), 25);
  assert.equal(stock(3), 40);
  assert.equal(r.purchases[0].total, 5 * 90000 + 10 * 30000);
  assert.equal(r.purchases[0].staff, "Chủ tiệm");
  assert.equal(r.purchases[0].items[0].name, "Strawberry little love");
  assert.ok(r.products.some((p) => p.id === 1 && p.stock === 25));
});
test("old databases with JSON columns migrate to relational tables without losing data", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rookie-")),
    path = join(dir, "old.sqlite");
  const old = new DatabaseSync(path);
  old.exec(`CREATE TABLE users(id TEXT PRIMARY KEY,name TEXT NOT NULL,email TEXT UNIQUE NOT NULL,phone TEXT UNIQUE NOT NULL,address TEXT NOT NULL DEFAULT '',password TEXT NOT NULL);
    CREATE TABLE products(id INTEGER PRIMARY KEY,data TEXT NOT NULL,stock INTEGER NOT NULL CHECK(stock>=0),active INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE cart(user_id TEXT REFERENCES users(id),product_id INTEGER REFERENCES products(id),qty INTEGER NOT NULL CHECK(qty>0),PRIMARY KEY(user_id,product_id));
    CREATE TABLE orders(id TEXT PRIMARY KEY,user_id TEXT REFERENCES users(id),created TEXT NOT NULL,status TEXT NOT NULL,payment TEXT NOT NULL,payment_status TEXT NOT NULL,shipping TEXT NOT NULL,items TEXT NOT NULL,subtotal INTEGER NOT NULL,fee INTEGER NOT NULL,total INTEGER NOT NULL,request_key TEXT NOT NULL,UNIQUE(user_id,request_key));
    CREATE TABLE categories(id INTEGER PRIMARY KEY,name TEXT UNIQUE NOT NULL,description TEXT NOT NULL DEFAULT '');
    CREATE TABLE purchases(id TEXT PRIMARY KEY,created TEXT NOT NULL,staff TEXT NOT NULL,supplier TEXT NOT NULL,note TEXT NOT NULL DEFAULT '',items TEXT NOT NULL,total INTEGER NOT NULL);
    INSERT INTO categories(id,name) VALUES(1,'Bánh kem');
    INSERT INTO users VALUES('u1','Khách','k@example.com','0900000000','','x');
    INSERT INTO products VALUES(1,'{"id":1,"name":"Dâu","type":"Bánh kem","price":185000,"img":"berry.jpg","note":"n"}',7,1);
    INSERT INTO products VALUES(9,'{"id":9,"name":"Su kem","type":"Bánh su","price":20000}',3,0);
    INSERT INTO cart VALUES('u1',1,2);
    INSERT INTO orders VALUES('RK-1','u1','2026-01-01T00:00:00Z','delivered','cod','paid','{}','[{"id":1,"name":"Dâu","type":"Bánh kem","img":"berry.jpg","price":185000,"qty":2},{"id":5,"name":"Đã xóa","price":1000,"qty":1}]',371000,0,371000,'k1');
    INSERT INTO purchases VALUES('PN-1','2026-01-02T00:00:00Z','Chủ','Lò A','','[{"id":9,"name":"Su kem","qty":4,"cost":10000}]',40000);
    CREATE TABLE reviews(id TEXT PRIMARY KEY,user_id TEXT REFERENCES users(id),product_id INTEGER REFERENCES products(id),rating INTEGER NOT NULL CHECK(rating BETWEEN 1 AND 5),content TEXT NOT NULL,created TEXT NOT NULL,reply TEXT,UNIQUE(user_id,product_id));
    INSERT INTO reviews VALUES('rv1','u1',1,5,'Ngon','2026-01-03T00:00:00Z','Cảm ơn bạn');`);
  old.close();
  const db = openDatabase(path);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const cols = (table) => db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  assert.ok(!cols("products").includes("data") && cols("products").includes("category_id"));
  assert.ok(!cols("orders").includes("items") && !cols("purchases").includes("items"));
  const p = db.prepare(PRODUCTS + " WHERE p.id=9").get();
  assert.deepEqual([p.name, p.type, p.price, p.stock, p.active, p.img], ["Su kem", "Bánh su", 20000, 3, 0, "cake.jpg"]);
  assert.equal(db.prepare("SELECT qty FROM cart").get().qty, 2);
  const items = itemsOf(db, "RK-1");
  assert.deepEqual(items.map((i) => [i.id, i.name, i.qty]), [[1, "Dâu", 2], [null, "Đã xóa", 1]]);
  assert.equal(db.prepare("SELECT name,qty FROM purchase_items").get().qty, 4);
  // Old single reply text becomes a PhanHoi row; old orders get their ThanhToan record.
  assert.ok(!cols("reviews").includes("reply"));
  assert.equal(db.prepare("SELECT content FROM review_replies WHERE review_id='rv1'").get().content, "Cảm ơn bạn");
  assert.deepEqual({ ...db.prepare("SELECT method,amount,status FROM payments WHERE order_id='RK-1'").get() }, { method: "cod", amount: 371000, status: "paid" });
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  // Foreign keys now protect categories that still have products.
  assert.throws(() => db.prepare("DELETE FROM categories WHERE name='Bánh kem'").run());
});
test("UC4.3 staff in charge, ThanhToan records, UC15 PhanHoi, UC5.1.4 category detail, no hard delete", async (t) => {
  const { db, client } = await fixture(t),
    shop = client(),
    admin = client(),
    clerk = client();
  createStaff(db, encode, { name: "Chủ tiệm", email: "boss@example.com", role: "admin", password: "1234" });
  createStaff(db, encode, { name: "Bé Na", email: "na@example.com", perms: ["orders", "reviews"], password: "Staff12345" });
  await admin("/admin/login", "POST", { email: "boss@example.com", password: "1234" });
  await clerk("/admin/login", "POST", { email: "na@example.com", password: "Staff12345" });
  await shop("/auth/register", "POST", account);
  await shop("/cart/1", "PUT", { qty: 1 });
  const { order } = await shop("/checkout", "POST", { key: "uc-order-1", payment: "cod", shipping });
  assert.equal(order.staff_id, undefined);
  // ThanhToan: a COD order starts with one pending payment for the full amount.
  assert.deepEqual(order.payments.map((p) => [p.method, p.amount, p.status]), [["cod", order.total, "pending"]]);
  assert.equal((await admin("/admin/orders")).orders[0].staffName, null);
  // The staff member who confirms the order is in charge; later steps by others keep it.
  await clerk(`/admin/orders/${order.id}/status`, "POST", { status: "processing" });
  await admin(`/admin/orders/${order.id}/status`, "POST", { status: "shipping" });
  const done = (await admin(`/admin/orders/${order.id}/status`, "POST", { status: "delivered" })).order;
  assert.equal(done.payments[0].status, "paid");
  assert.equal((await admin("/admin/orders")).orders[0].staffName, "Bé Na");
  // Cancelling an unpaid order voids its payment record.
  await shop("/cart/2", "PUT", { qty: 1 });
  const { order: other } = await shop("/checkout", "POST", { key: "uc-order-2", payment: "cod", shipping });
  assert.equal((await shop(`/orders/${other.id}/cancel`, "POST")).order.payments[0].status, "cancelled");
  // UC15: several replies per review, each with its staff author, editable.
  await shop("/products/1/reviews", "POST", { rating: 4, content: "Ngon" });
  const rid = (await clerk("/admin/reviews")).reviews[0].id;
  assert.equal((await clerk(`/admin/reviews/${rid}/replies`, "POST", { content: "" })).status, 400);
  await clerk(`/admin/reviews/${rid}/replies`, "POST", { content: "Cảm ơn bạn!" });
  await admin(`/admin/reviews/${rid}/replies`, "POST", { content: "Hẹn gặp lại ♡" });
  let replies = (await admin("/admin/reviews")).reviews[0].replies;
  assert.deepEqual(replies.map((x) => [x.staff, x.content]), [["Bé Na", "Cảm ơn bạn!"], ["Chủ tiệm", "Hẹn gặp lại ♡"]]);
  await clerk(`/admin/replies/${replies[0].id}`, "PUT", { content: "Cảm ơn bạn nhiều!" });
  replies = (await admin("/admin/reviews")).reviews[0].replies;
  assert.equal(replies[0].content, "Cảm ơn bạn nhiều!");
  assert.ok(replies[0].updated);
  assert.deepEqual((await shop("/products/1/reviews")).reviews[0].replies.map((x) => x.content), ["Cảm ơn bạn nhiều!", "Hẹn gặp lại ♡"]);
  // 1.5.2.5: no hard delete once there is history — deactivate / hide instead.
  const na = (await admin("/admin/staff")).staff.find((s) => s.email === "na@example.com");
  assert.equal((await admin(`/admin/staff/${na.id}`, "DELETE")).status, 409);
  assert.equal((await admin("/admin/products/1", "DELETE")).status, 409);
  assert.equal((await admin("/admin/orders")).orders.find((o) => o.id === order.id).staffName, "Bé Na");
  // UC5.1.4: category detail lists its products.
  const kem = (await admin("/admin/categories")).categories.find((c) => c.name === "Bánh kem");
  assert.deepEqual(kem.items.map((p) => p.id), [1, 2]);
});
test("sequence diagrams 3.1.33–3.1.35, 3.1.54, 3.1.61: status checks, cancel rule, saved address", async (t) => {
  const { db, client } = await fixture(t),
    shop = client(),
    admin = client();
  createStaff(db, encode, { name: "Chủ tiệm", email: "boss@example.com", role: "admin", password: "1234" });
  await admin("/admin/login", "POST", { email: "boss@example.com", password: "1234" });
  assert.equal((await shop("/auth/forgot", "POST", { email: "missing@example.com" })).error, "Tài khoản không tồn tại.");
  await shop("/auth/register", "POST", { ...account, address: "" });
  await shop("/cart/1", "PUT", { qty: 1 });
  // 3.1.61: the delivery address can be saved as the default one.
  const { order } = await shop("/checkout", "POST", { key: "seq-order-1", payment: "cod", shipping, saveAddress: true });
  assert.equal((await shop("/auth/me")).user.address, shipping.address);
  const move = (status) => admin(`/admin/orders/${order.id}/status`, "POST", { status });
  // 3.1.34: a status that does not fit the current one is rejected.
  assert.equal((await move("delivered")).error, "Trạng thái không hợp lệ.");
  await move("processing");
  // 3.1.33: confirming twice fails.
  assert.match((await move("processing")).error, /Xác nhận không thành công/);
  await move("shipping");
  // 3.1.35: an order already on its way cannot be cancelled.
  assert.equal((await move("cancelled")).error, "Không thể hủy đơn hàng.");
  assert.equal((await move("delivered")).order.status, "delivered");
});
test("fine-grained staff permissions, 30-minute sliding admin session, customers edit their review", async (t) => {
  const { db, client } = await fixture(t),
    shop = client(),
    admin = client(),
    viewer = client();
  createStaff(db, encode, { name: "Chủ tiệm", email: "boss@example.com", role: "admin", password: "1234" });
  await admin("/admin/login", "POST", { email: "boss@example.com", password: "1234" });
  // Admin picks Sản phẩm → only "Xem sản phẩm"; picking an action also grants its area's view.
  const made = await admin("/admin/staff", "POST", { name: "Bé Xem", email: "xem@example.com", role: "staff", perms: ["products.view", "orders.cancel"], password: "Staff12345" });
  const xem = made.staff.find((s) => s.email === "xem@example.com");
  assert.deepEqual(xem.perms, ["orders.view", "orders.cancel", "products.view"]);
  await viewer("/admin/login", "POST", { email: "xem@example.com", password: "Staff12345" });
  const list = await viewer("/admin/products");
  assert.equal(list.status, 200);
  assert.ok(list.categories.includes("Bánh kem"));
  const p = list.products[0];
  assert.equal((await viewer(`/admin/products/${p.id}`, "PUT", { ...p, price: 1000 })).status, 403);
  assert.equal((await viewer(`/admin/products/${p.id}`, "DELETE")).status, 403);
  assert.equal((await viewer("/admin/categories")).status, 403);

  // Orders: this staff may cancel but not move an order forward.
  await shop("/auth/register", "POST", account);
  await shop("/cart/1", "PUT", { qty: 1 });
  const { order } = await shop("/checkout", "POST", { key: "perm-order-1", payment: "cod", shipping });
  assert.equal((await viewer(`/admin/orders/${order.id}/status`, "POST", { status: "processing" })).status, 403);
  assert.equal((await viewer(`/admin/orders/${order.id}/status`, "POST", { status: "cancelled" })).order.status, "cancelled");

  // Session: activity keeps it alive (F5 works); 30 minutes idle ends it.
  const before = db.prepare("SELECT MAX(expires) e FROM staff_sessions").get().e;
  assert.ok(before - Date.now() <= 30 * 60000 && before - Date.now() > 29 * 60000);
  db.prepare("UPDATE staff_sessions SET expires=?").run(Date.now() + 1000);
  assert.equal((await admin("/admin/me")).status, 200);
  assert.ok(db.prepare("SELECT MAX(expires) e FROM staff_sessions").get().e > Date.now() + 29 * 60000);
  db.prepare("UPDATE staff_sessions SET expires=?").run(Date.now() - 1);
  assert.equal((await admin("/admin/me")).status, 401);

  // Review editing: only one's own review, same validation as writing it.
  await admin("/admin/login", "POST", { email: "boss@example.com", password: "1234" });
  await shop("/cart/1", "PUT", { qty: 1 });
  const { order: o2 } = await shop("/checkout", "POST", { key: "perm-order-2", payment: "cod", shipping });
  for (const st of ["processing", "shipping", "delivered"]) await admin(`/admin/orders/${o2.id}/status`, "POST", { status: st });
  assert.equal((await shop("/products/1/reviews", "PUT", { rating: 3 })).status, 404);
  await shop("/products/1/reviews", "POST", { rating: 5, content: "Ngon" });
  assert.equal((await shop("/products/1/reviews", "PUT", { rating: 9 })).status, 400);
  assert.equal((await shop("/products/1/reviews", "PUT", { rating: 3, content: "Hơi ngọt" })).status, 200);
  const r = await shop("/products/1/reviews");
  assert.deepEqual([r.reviews.length, r.reviews[0].rating, r.reviews[0].content, !!r.reviews[0].updated], [1, 3, "Hơi ngọt", true]);
  assert.deepEqual([r.mine.rating, r.mine.content], [3, "Hơi ngọt"]);
  assert.equal(r.average, 3);
});
