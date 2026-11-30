import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { SpApiClient, normalizeOrderStatus } from "../src/spapi/client.js";
import { offerState } from "../src/tools/offerHealth.js";

const config = {
  clientId: "cid",
  clientSecret: "sec",
  refreshToken: "ref",
  sellerId: "A123456789",
  marketplaceId: "A21TJRUUN4KGV",
  endpoint: "https://sellingpartnerapi-eu.amazon.com",
  tokenEndpoint: "https://api.amazon.com/auth/o2/token",
};

const res = (status: number, body: unknown) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: () => null },
  json: async () => body,
  text: async () => JSON.stringify(body),
});

let originalFetch: typeof globalThis.fetch;
beforeEach(() => (originalFetch = globalThis.fetch));
afterEach(() => (globalThis.fetch = originalFetch));

// --- offer health ---------------------------------------------------------

const OFFER = [{ currency: "INR", our_price: [{ schedule: [{ value_with_tax: 599 }] }] }];

test("offerState: stored offer but no live offer is 'missing'", () => {
  assert.equal(offerState({ attributes: { purchasable_offer: OFFER, parentage_level: [{ value: "child" }] }, offers: [] }), "missing");
});

test("offerState: live priced offer is 'ok'", () => {
  assert.equal(
    offerState({ attributes: { purchasable_offer: OFFER }, offers: [{ price: { amount: "599.0" } }] }),
    "ok"
  );
});

test("offerState: variation parents are 'n/a'", () => {
  assert.equal(offerState({ attributes: { parentage_level: [{ value: "parent" }] }, offers: [] }), "n/a");
  assert.equal(
    offerState({ summaries: [{ status: ["DISCOVERABLE"] }], relationships: [{ relationships: [{ childSkus: ["A-1"] }] }] }),
    "n/a"
  );
});

test("offerState without attributes (list view): not BUYABLE and no offers is 'missing'", () => {
  assert.equal(offerState({ summaries: [{ status: ["DISCOVERABLE"] }], offers: [] }), "missing");
  assert.equal(offerState({ summaries: [{ status: ["DISCOVERABLE", "BUYABLE"] }], offers: [] }), "ok");
});

test("offerState: SKU with no offer attribute at all is 'n/a'", () => {
  assert.equal(offerState({ attributes: { item_name: [] }, offers: [] }), "n/a");
});

// --- resendOffer ----------------------------------------------------------

test("resendOffer PATCHes only the stored offer attributes", async () => {
  const calls: { url: string; method?: string; body?: unknown }[] = [];
  globalThis.fetch = (async (url: unknown, init?: { method?: string; body?: string }) => {
    const u = String(url);
    if (u.includes("/auth/o2/token")) return res(200, { access_token: "tok", expires_in: 3600 });
    calls.push({ url: u, method: init?.method, body: init?.body ? JSON.parse(init.body) : undefined });
    if (init?.method === "PATCH") return res(200, { status: "ACCEPTED", sku: "SKU-1", issues: [] });
    return res(200, {
      sku: "SKU-1",
      productTypes: [{ productType: "SHIRT" }],
      attributes: {
        item_name: [{ value: "Tee" }],
        purchasable_offer: OFFER,
        fulfillment_availability: [{ fulfillment_channel_code: "DEFAULT", quantity: 100 }],
        condition_type: [{ value: "new_new" }],
      },
    });
  }) as typeof fetch;

  const out = (await new SpApiClient(config).resendOffer("SKU-1")) as { status: string };
  assert.equal(out.status, "ACCEPTED");
  const patch = calls.find((c) => c.method === "PATCH")!;
  const body = patch.body as { productType: string; patches: { path: string }[] };
  assert.equal(body.productType, "SHIRT");
  assert.deepEqual(
    body.patches.map((p) => p.path).sort(),
    ["/attributes/condition_type", "/attributes/fulfillment_availability", "/attributes/purchasable_offer"]
  );
});

test("resendOffer refuses when there is no stored offer (e.g. a parent SKU)", async () => {
  globalThis.fetch = (async (url: unknown) =>
    String(url).includes("/auth/o2/token")
      ? res(200, { access_token: "tok", expires_in: 3600 })
      : res(200, { sku: "P", productTypes: [{ productType: "SHIRT" }], attributes: { item_name: [] } })) as typeof fetch;
  await assert.rejects(new SpApiClient(config).resendOffer("P"), /no purchasable_offer/);
});

// --- orders v2026-01-01 ---------------------------------------------------

test("normalizeOrderStatus maps v0 names to v2026 values", () => {
  assert.equal(normalizeOrderStatus("Unshipped"), "UNSHIPPED");
  assert.equal(normalizeOrderStatus("PartiallyShipped"), "PARTIALLY_SHIPPED");
  assert.equal(normalizeOrderStatus("Canceled"), "CANCELLED");
  assert.equal(normalizeOrderStatus("SHIPPED"), "SHIPPED");
  assert.equal(normalizeOrderStatus("PENDING_AVAILABILITY"), "PENDING_AVAILABILITY");
});

test("searchOrders calls /orders/2026-01-01/orders with v2026 query names", async () => {
  let apiUrl = "";
  globalThis.fetch = (async (url: unknown) => {
    const u = String(url);
    if (u.includes("/auth/o2/token")) return res(200, { access_token: "tok", expires_in: 3600 });
    apiUrl = u;
    return res(200, { orders: [], pagination: {} });
  }) as typeof fetch;

  await new SpApiClient(config).searchOrders({ statuses: ["Unshipped", "Canceled"], maxResults: 10, includedData: ["PROCEEDS"] });
  const u = new URL(apiUrl);
  assert.equal(u.pathname, "/orders/2026-01-01/orders");
  assert.equal(u.searchParams.get("marketplaceIds"), "A21TJRUUN4KGV");
  assert.equal(u.searchParams.get("fulfillmentStatuses"), "UNSHIPPED,CANCELLED");
  assert.equal(u.searchParams.get("maxResultsPerPage"), "10");
  assert.equal(u.searchParams.get("includedData"), "PROCEEDS");
  assert.ok(u.searchParams.get("createdAfter"), "defaults createdAfter");
  assert.equal(u.searchParams.get("lastUpdatedAfter"), null);
});

test("searchOrders with lastUpdatedAfter does not send createdAfter", async () => {
  let apiUrl = "";
  globalThis.fetch = (async (url: unknown) => {
    const u = String(url);
    if (u.includes("/auth/o2/token")) return res(200, { access_token: "tok", expires_in: 3600 });
    apiUrl = u;
    return res(200, { orders: [] });
  }) as typeof fetch;
  await new SpApiClient(config).searchOrders({ lastUpdatedAfter: "2026-11-01T00:00:00Z", paginationToken: "abc" });
  const u = new URL(apiUrl);
  assert.equal(u.searchParams.get("createdAfter"), null);
  assert.equal(u.searchParams.get("lastUpdatedAfter"), "2026-11-01T00:00:00Z");
  assert.equal(u.searchParams.get("paginationToken"), "abc");
});

test("getOrder calls /orders/2026-01-01/orders/{id}", async () => {
  let apiUrl = "";
  globalThis.fetch = (async (url: unknown) => {
    const u = String(url);
    if (u.includes("/auth/o2/token")) return res(200, { access_token: "tok", expires_in: 3600 });
    apiUrl = u;
    return res(200, { order: { orderId: "123-1", orderItems: [] } });
  }) as typeof fetch;
  await new SpApiClient(config).getOrder("123-1", ["PACKAGES"]);
  const u = new URL(apiUrl);
  assert.equal(u.pathname, "/orders/2026-01-01/orders/123-1");
  assert.equal(u.searchParams.get("includedData"), "PACKAGES");
});
