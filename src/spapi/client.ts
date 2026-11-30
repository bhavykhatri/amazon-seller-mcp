// SP-API client: LWA access-token caching + a typed request wrapper, plus
// helpers for the Sellers, Listings Items, and Product Type Definitions APIs.
// Auth is LWA-only (no AWS SigV4). All tools should go through this client.
import { gunzipSync } from "node:zlib";
import type { SpApiConfig } from "../config.js";

interface TokenCache {
  accessToken: string;
  expiresAt: number; // epoch ms
}

const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);
const MAX_RETRIES = 3;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Listing attributes that make up a merchant offer. */
export const OFFER_ATTRIBUTES = [
  "condition_type",
  "purchasable_offer",
  "fulfillment_availability",
  "merchant_shipping_group",
] as const;

export interface SearchOrdersParams {
  createdAfter?: string;
  createdBefore?: string;
  lastUpdatedAfter?: string;
  lastUpdatedBefore?: string;
  /** v2026 statuses (UNSHIPPED, ...) or legacy v0 names (Unshipped, Canceled, ...). */
  statuses?: string[];
  fulfilledBy?: ("MERCHANT" | "AMAZON")[];
  maxResults?: number;
  paginationToken?: string;
  includedData?: string[];
}

const ORDER_STATUS_V0_TO_V2026: Record<string, string> = {
  pendingavailability: "PENDING_AVAILABILITY",
  pending: "PENDING",
  unshipped: "UNSHIPPED",
  partiallyshipped: "PARTIALLY_SHIPPED",
  shipped: "SHIPPED",
  canceled: "CANCELLED",
  cancelled: "CANCELLED",
  unfulfillable: "UNFULFILLABLE",
};

/** Maps v0 order status names (e.g. "PartiallyShipped", "Canceled") to v2026-01-01 values. */
export function normalizeOrderStatus(status: string): string {
  const key = status.replace(/[\s_-]/g, "").toLowerCase();
  return ORDER_STATUS_V0_TO_V2026[key] ?? status.toUpperCase();
}

export class SpApiClient {
  private tokenCache: TokenCache | null = null;
  // Coalesces concurrent token refreshes into a single in-flight request.
  private tokenPromise: Promise<string> | null = null;

  constructor(private readonly config: SpApiConfig) {}

  private requireCreds(): void {
    const missing = (["clientId", "clientSecret", "refreshToken"] as const).filter(
      (k) => !this.config[k]
    );
    if (missing.length) {
      throw new Error(
        `Missing SP-API credentials: ${missing.join(", ")}. Set them in .env or the MCP host env.`
      );
    }
  }

  private requireSellerId(): string {
    if (!this.config.sellerId) {
      throw new Error("SP_API_SELLER_ID (Merchant Token) is required for this operation.");
    }
    return this.config.sellerId;
  }

  async getAccessToken(): Promise<string> {
    this.requireCreds();
    const now = Date.now();
    if (this.tokenCache && this.tokenCache.expiresAt > now + 60_000) {
      return this.tokenCache.accessToken;
    }
    this.tokenPromise ??= this.fetchAccessToken().finally(() => {
      this.tokenPromise = null;
    });
    return this.tokenPromise;
  }

  private async fetchAccessToken(): Promise<string> {
    const body = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: this.config.refreshToken,
      client_id: this.config.clientId,
      client_secret: this.config.clientSecret,
    });
    const res = await fetch(this.config.tokenEndpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
    });
    const data = (await res.json()) as { access_token?: string; expires_in?: number };
    if (!res.ok || !data.access_token) {
      throw new Error(`LWA token request failed (${res.status}): ${JSON.stringify(data)}`);
    }
    this.tokenCache = {
      accessToken: data.access_token,
      expiresAt: Date.now() + (data.expires_in ?? 3600) * 1000,
    };
    return data.access_token;
  }

  async request<T = unknown>(
    method: string,
    path: string,
    opts: { query?: Record<string, string | undefined>; body?: unknown } = {}
  ): Promise<T> {
    const url = new URL(path, this.config.endpoint);
    for (const [k, v] of Object.entries(opts.query ?? {})) {
      if (v !== undefined) url.searchParams.set(k, v);
    }
    const payload = opts.body !== undefined ? JSON.stringify(opts.body) : undefined;

    for (let attempt = 0; ; attempt++) {
      const token = await this.getAccessToken();
      const res = await fetch(url, {
        method,
        headers: { "x-amz-access-token": token, "Content-Type": "application/json" },
        body: payload,
      });

      // Back off and retry on throttling (429) and transient server errors.
      if (RETRYABLE_STATUS.has(res.status) && attempt < MAX_RETRIES) {
        const retryAfter = Number(res.headers.get("retry-after"));
        const delayMs =
          Number.isFinite(retryAfter) && retryAfter > 0
            ? retryAfter * 1000
            : Math.min(1000 * 2 ** attempt, 8000) + Math.floor(Math.random() * 250);
        await sleep(delayMs);
        continue;
      }

      const text = await res.text();
      if (!res.ok) {
        throw new Error(`${method} ${path} failed (${res.status}): ${text}`);
      }
      return text ? (JSON.parse(text) as T) : ({} as T);
    }
  }

  // --- Sellers API ---
  getMarketplaceParticipations(): Promise<unknown> {
    return this.request("GET", "/sellers/v1/marketplaceParticipations");
  }

  // --- Listings Items API ---
  async searchListingsItems(pageToken?: string): Promise<unknown> {
    const sellerId = this.requireSellerId();
    return this.request("GET", `/listings/2021-08-01/items/${encodeURIComponent(sellerId)}`, {
      query: {
        marketplaceIds: this.config.marketplaceId,
        includedData: "summaries,offers,fulfillmentAvailability,relationships",
        pageSize: "20",
        pageToken,
      },
    });
  }

  getListingItem(sku: string, includedData = "summaries,attributes,offers,issues,fulfillmentAvailability"): Promise<unknown> {
    const sellerId = this.requireSellerId();
    return this.request("GET", `/listings/2021-08-01/items/${encodeURIComponent(sellerId)}/${encodeURIComponent(sku)}`, {
      query: { marketplaceIds: this.config.marketplaceId, includedData },
    });
  }

  putListingItem(sku: string, productType: string, attributes: Record<string, unknown>, requirements = "LISTING"): Promise<unknown> {
    const sellerId = this.requireSellerId();
    return this.request("PUT", `/listings/2021-08-01/items/${encodeURIComponent(sellerId)}/${encodeURIComponent(sku)}`, {
      query: { marketplaceIds: this.config.marketplaceId },
      body: { productType, requirements, attributes },
    });
  }

  patchListingItem(sku: string, productType: string, patches: unknown[]): Promise<unknown> {
    const sellerId = this.requireSellerId();
    return this.request("PATCH", `/listings/2021-08-01/items/${encodeURIComponent(sellerId)}/${encodeURIComponent(sku)}`, {
      query: { marketplaceIds: this.config.marketplaceId },
      body: { productType, patches },
    });
  }

  deleteListingItem(sku: string): Promise<unknown> {
    const sellerId = this.requireSellerId();
    return this.request("DELETE", `/listings/2021-08-01/items/${encodeURIComponent(sellerId)}/${encodeURIComponent(sku)}`, {
      query: { marketplaceIds: this.config.marketplaceId },
    });
  }

  // --- Product Type Definitions API ---
  getProductTypeDefinition(productType: string, locale = "en_IN"): Promise<unknown> {
    return this.request("GET", `/definitions/2020-09-01/productTypes/${encodeURIComponent(productType)}`, {
      query: { marketplaceIds: this.config.marketplaceId, requirements: "LISTING", locale },
    });
  }

  /**
   * Re-sends a listing's offer (price, quantity, condition, shipping template) as a PATCH,
   * using the offer attributes already stored on the listing. Fixes "Missing Offer": for
   * brand-new ASINs Amazon sometimes creates the product but silently skips the offer.
   */
  async resendOffer(sku: string): Promise<unknown> {
    const item = (await this.getListingItem(sku, "attributes,productTypes")) as {
      attributes?: Record<string, unknown[]>;
      productTypes?: { productType: string }[];
      summaries?: { productType?: string }[];
    };
    const attrs = item.attributes ?? {};
    if (!attrs.purchasable_offer) {
      throw new Error(
        `SKU ${sku} has no purchasable_offer attribute to re-send (parent SKUs have no offer). ` +
          "Set a price first with update_price or upsert_listing."
      );
    }
    const productType = item.productTypes?.[0]?.productType ?? item.summaries?.[0]?.productType;
    if (!productType) throw new Error(`Could not determine productType for SKU ${sku}.`);
    const patches = OFFER_ATTRIBUTES.filter((k) => attrs[k]).map((k) => ({
      op: "replace",
      path: `/attributes/${k}`,
      value: attrs[k],
    }));
    return this.patchListingItem(sku, productType, patches);
  }

  // --- Orders API (v2026-01-01) ---
  // Replaces Orders v0 (getOrders/getOrderItems), which Amazon removes on 2027-03-27.
  searchOrders(params: SearchOrdersParams = {}): Promise<unknown> {
    const query: Record<string, string | undefined> = {
      marketplaceIds: this.config.marketplaceId,
      maxResultsPerPage: params.maxResults ? String(params.maxResults) : undefined,
      paginationToken: params.paginationToken,
      includedData: params.includedData?.length ? params.includedData.join(",") : undefined,
      fulfillmentStatuses: params.statuses?.length
        ? params.statuses.map(normalizeOrderStatus).join(",")
        : undefined,
      fulfilledBy: params.fulfilledBy?.length ? params.fulfilledBy.join(",") : undefined,
    };
    // Exactly one of createdAfter / lastUpdatedAfter may be set.
    if (params.lastUpdatedAfter) {
      query.lastUpdatedAfter = params.lastUpdatedAfter;
      query.lastUpdatedBefore = params.lastUpdatedBefore;
    } else {
      query.createdAfter = params.createdAfter ?? new Date(Date.now() - 30 * 864e5).toISOString();
      query.createdBefore = params.createdBefore;
    }
    return this.request("GET", "/orders/2026-01-01/orders", { query });
  }

  /** One order, including its line items (`order.orderItems`). */
  getOrder(orderId: string, includedData?: string[]): Promise<unknown> {
    return this.request("GET", `/orders/2026-01-01/orders/${encodeURIComponent(orderId)}`, {
      query: { includedData: includedData?.length ? includedData.join(",") : undefined },
    });
  }

  // --- Reports API (2021-06-30) ---
  createReport(reportType: string): Promise<{ reportId: string }> {
    return this.request("POST", "/reports/2021-06-30/reports", {
      body: { reportType, marketplaceIds: [this.config.marketplaceId] },
    });
  }
  getReport(reportId: string): Promise<{ processingStatus: string; reportDocumentId?: string }> {
    return this.request("GET", `/reports/2021-06-30/reports/${encodeURIComponent(reportId)}`);
  }
  getReportDocument(documentId: string): Promise<{ url: string; compressionAlgorithm?: string }> {
    return this.request("GET", `/reports/2021-06-30/documents/${encodeURIComponent(documentId)}`);
  }

  // --- Feeds API (2021-06-30) ---
  createFeedDocument(contentType: string): Promise<{ feedDocumentId: string; url: string }> {
    return this.request("POST", "/feeds/2021-06-30/documents", { body: { contentType } });
  }
  createFeed(feedType: string, inputFeedDocumentId: string): Promise<{ feedId: string }> {
    return this.request("POST", "/feeds/2021-06-30/feeds", {
      body: { feedType, marketplaceIds: [this.config.marketplaceId], inputFeedDocumentId },
    });
  }
  getFeed(feedId: string): Promise<{ processingStatus: string; resultFeedDocumentId?: string }> {
    return this.request("GET", `/feeds/2021-06-30/feeds/${encodeURIComponent(feedId)}`);
  }

  // --- Document I/O (plain presigned URLs, no access token) ---
  async uploadToUrl(url: string, content: string, contentType: string): Promise<void> {
    const res = await fetch(url, { method: "PUT", headers: { "Content-Type": contentType }, body: content });
    if (!res.ok) throw new Error(`Document upload failed (${res.status}): ${await res.text()}`);
  }
  async downloadText(url: string, compressionAlgorithm?: string): Promise<string> {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Document download failed (${res.status})`);
    const buf = Buffer.from(await res.arrayBuffer());
    return compressionAlgorithm === "GZIP" ? gunzipSync(buf).toString("utf8") : buf.toString("utf8");
  }

  get marketplaceId(): string {
    return this.config.marketplaceId;
  }
}
