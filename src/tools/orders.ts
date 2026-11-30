// Orders API tools (Orders API v2026-01-01).
// v0 getOrders/getOrderItems are deprecated and stop working on 2027-03-27.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { SpApiClient } from "../spapi/client.js";
import { jsonResult, errorResult } from "./shared.js";

const INCLUDED_DATA = [
  "BUYER", "RECIPIENT", "PROCEEDS", "EXPENSE", "PROMOTION", "CANCELLATION",
  "FULFILLMENT", "PACKAGES", "TAX", "PAYMENT", "FULFILLMENT_ORDERS",
] as const;

export function registerOrderTools(server: McpServer, client: SpApiClient): void {
  server.registerTool(
    "get_orders",
    {
      title: "Get orders",
      description:
        "Searches orders (Orders API v2026-01-01 searchOrders). Defaults to orders created in the last 30 days. " +
        "Status is at order.fulfillment.fulfillmentStatus; order total needs includedData PROCEEDS " +
        "(order.proceeds.grandTotal). Buyer/address data needs includedData BUYER/RECIPIENT and the matching role.",
      inputSchema: {
        createdAfter: z.string().optional().describe("ISO 8601 datetime. Default: 30 days ago."),
        createdBefore: z.string().optional().describe("ISO 8601 datetime; at least 2 minutes before now."),
        lastUpdatedAfter: z
          .string()
          .optional()
          .describe("ISO 8601 datetime. Use instead of createdAfter (the two cannot be combined)."),
        lastUpdatedBefore: z.string().optional().describe("ISO 8601 datetime, with lastUpdatedAfter."),
        orderStatuses: z
          .array(z.string())
          .optional()
          .describe(
            "Filter, e.g. ['UNSHIPPED','SHIPPED','PENDING','CANCELLED','PARTIALLY_SHIPPED']. " +
              "Legacy names like 'Unshipped' or 'Canceled' are accepted and converted."
          ),
        fulfilledBy: z.array(z.enum(["MERCHANT", "AMAZON"])).optional().describe("MERCHANT = self-ship, AMAZON = FBA."),
        includedData: z.array(z.enum(INCLUDED_DATA)).optional().describe("Extra data sets. Default: ['FULFILLMENT','PROCEEDS'] (status + order total)."),
        maxResults: z.number().int().min(1).max(100).optional(),
        nextToken: z.string().optional().describe("pagination.nextToken from a previous response."),
      },
    },
    async (args) => {
      try {
        return jsonResult(
          await client.searchOrders({
            createdAfter: args.createdAfter,
            createdBefore: args.createdBefore,
            lastUpdatedAfter: args.lastUpdatedAfter,
            lastUpdatedBefore: args.lastUpdatedBefore,
            statuses: args.orderStatuses,
            fulfilledBy: args.fulfilledBy,
            // v0 always returned status and order total; v2026 only does with these data sets.
            includedData: args.includedData ?? ["FULFILLMENT", "PROCEEDS"],
            maxResults: args.maxResults,
            paginationToken: args.nextToken,
          })
        );
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    "get_order_items",
    {
      title: "Get order items",
      description:
        "Returns one order with its line items (Orders API v2026-01-01 getOrder → order.orderItems: " +
        "product.sellerSku, quantityOrdered, product.price.unitPrice).",
      inputSchema: {
        orderId: z.string().describe("The Amazon order ID."),
        includedData: z.array(z.enum(INCLUDED_DATA)).optional().describe("Extra data sets, e.g. ['PROCEEDS','PACKAGES']."),
      },
    },
    async ({ orderId, includedData }) => {
      try {
        return jsonResult(await client.getOrder(orderId, includedData));
      } catch (err) {
        return errorResult(err);
      }
    }
  );
}
