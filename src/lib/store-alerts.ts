import { findOrderById } from "./db/orders";
import { execute, query, queryOne } from "./db/client";
import { sendBrevoEmail } from "./brevo";
import { getSiteOrigin } from "./supabase/env";
import { formatNaira } from "./pricing";

function isEmail(value: string | null | undefined): value is string {
  return Boolean(value && value.includes("@") && !value.includes(" "));
}

export async function notifyStoresOfPaidOrder(orderId: string): Promise<void> {
  if (!process.env.BREVO_API_KEY?.trim()) return;
  const order = await findOrderById(orderId);
  if (!order) return;

  const storeIds = [...new Set(order.items.map((item) => item.storeId).filter(Boolean))];
  if (storeIds.length === 0) return;

  const owners = await query<{ store_id: string; store_name: string; email: string | null }>(
    `select s.id as store_id, s.name as store_name, c.email
     from public.stores s
     left join public.customers c on c.id = s.owner_id
     where s.id = any($1::text[])`,
    [storeIds]
  );
  const ownerByStore = new Map(owners.map((row) => [row.store_id, row]));
  const origin = getSiteOrigin();

  for (const storeId of storeIds) {
    const owner = ownerByStore.get(storeId);
    const email = owner?.email?.trim().toLowerCase();
    if (!isEmail(email)) continue;

    const claimed = await queryOne<{ order_id: string }>(
      `insert into public.store_order_alerts (order_id, store_id)
       values ($1, $2)
       on conflict (order_id, store_id) do nothing
       returning order_id`,
      [order.id, storeId]
    );
    if (!claimed) continue;

    const items = order.items.filter((item) => item.storeId === storeId);
    const lines = items.map(
      (item) => `- ${item.quantity} x ${item.productName} (${formatNaira(item.price * item.quantity)})`
    );
    const storeName = owner?.store_name || items[0]?.storeName || "your store";
    try {
      await sendBrevoEmail({
        to: email,
        subject: `New Stillgood order ${order.id}`,
        text: [
          `A paid order is waiting at ${storeName}.`,
          "",
          `Order: ${order.id}`,
          `Pickup: ${order.pickupDate} · ${order.pickupTimeSlot}`,
          "",
          "Items for your store:",
          ...lines,
          "",
          `Open the store portal to confirm what is still on the shelf: ${origin}/store`,
          "",
          "The customer's pickup PIN is shown only on their pickup pass.",
        ].join("\n"),
      });
    } catch (error) {
      await execute(
        `delete from public.store_order_alerts where order_id = $1 and store_id = $2`,
        [order.id, storeId]
      );
      console.error(
        "Store order email failed",
        order.id,
        storeId,
        error instanceof Error ? error.message : error
      );
    }
  }
}
