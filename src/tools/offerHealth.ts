// Detects listings whose offer is missing — Seller Central's "Missing Offer" state.
//
// For brand-new ASINs, Amazon sometimes creates the product but silently skips the offer:
// the listing stores purchasable_offer, yet `offers` is empty, the SKU is not BUYABLE, and
// no issue is reported. Re-sending the offer (resend_offer tool) fixes it within ~10 minutes.

export const MISSING_OFFER_HINT =
  "Missing Offer: the product exists but Amazon has no live offer (no price shown, not buyable). " +
  "If the SKU was created in the last ~15 minutes, wait and re-check; otherwise run resend_offer for this SKU.";

interface ListingLike {
  sku?: string;
  summaries?: { status?: string[] }[];
  offers?: { price?: { amount?: string | number } }[];
  attributes?: Record<string, unknown>;
  relationships?: { relationships?: { childSkus?: string[]; parentSkus?: string[] }[] }[];
}

/** True when the SKU is a variation parent (parents never carry an offer). */
export function isVariationParent(item: ListingLike): boolean {
  const parentage = (item.attributes?.parentage_level as { value?: string }[] | undefined)?.[0]?.value;
  if (parentage) return parentage === "parent";
  return !!item.relationships?.some((r) => r.relationships?.some((x) => (x.childSkus?.length ?? 0) > 0));
}

/**
 * Returns "missing" when a sellable SKU has no live offer, "ok" when it has one,
 * and "n/a" for variation parents.
 *  - With attributes available: missing = purchasable_offer is set but `offers` is empty.
 *  - Without attributes (e.g. list_listings): missing = not BUYABLE and no offers.
 */
export function offerState(item: ListingLike): "ok" | "missing" | "n/a" {
  if (isVariationParent(item)) return "n/a";
  const hasLiveOffer = !!item.offers?.some((o) => o.price?.amount !== undefined && o.price?.amount !== null);
  if (hasLiveOffer) return "ok";
  if (item.attributes) return item.attributes.purchasable_offer ? "missing" : "n/a";
  const buyable = item.summaries?.[0]?.status?.includes("BUYABLE") ?? false;
  return buyable ? "ok" : "missing";
}
