import { execute, queryOne } from "./client";
import { notifyStoresOfPaidOrder } from "../store-alerts";

export async function createOrderPayment(input: {
  id: string;
  orderId: string;
  amount: number;
  reference: string;
  walletApplied?: number;
}): Promise<void> {
  await execute(
    `insert into public.order_payments (id, order_id, amount, wallet_applied, gateway_ref)
     values ($1, $2, $3, $4, $5)`,
    [input.id, input.orderId, input.amount, input.walletApplied ?? 0, input.reference]
  );
}

export async function findOrderPayment(orderId: string): Promise<{ id: string; status: string; gatewayReference: string } | null> {
  await execute(`select public.expire_wallet_order_reservation($1)`, [orderId]);
  return queryOne<{ id: string; status: string; gatewayReference: string }>(
    `select id, status, gateway_ref as "gatewayReference" from public.order_payments where order_id = $1 order by created_at desc limit 1`,
    [orderId]
  );
}

export async function markPaystackPaymentSuccessful(reference: string, amountNaira: number): Promise<boolean> {
  const payment = await queryOne<{ id: string; status: string }>(
    `select id, status from public.order_payments where gateway_ref = $1 limit 1`,
    [reference]
  );
  if (!payment) return false;
  if (payment.status === "success") return true;
  const paid = await queryOne<{ order_id: string }>(
    `select order_id from public.order_payments where id = $1`,
    [payment.id]
  );
  await execute(`select public.settle_paystack_order_payment($1, $2)`, [reference, amountNaira]);
  if (paid?.order_id) {
    await notifyStoresOfPaidOrder(paid.order_id).catch((error) => {
      console.error("Store alert failed", error instanceof Error ? error.message : error);
    });
  }
  return true;
}

export async function markPaystackPaymentFailed(reference: string): Promise<boolean> {
  const payment = await queryOne<{ id: string; status: string }>(
    `select id, status from public.order_payments where gateway_ref = $1 limit 1`,
    [reference]
  );
  if (!payment) return false;
  if (payment.status !== "pending") return true;
  await execute(`select public.release_wallet_order_credit($1)`, [payment.id]);
  return true;
}

export async function reserveWalletOrderCredit(input: {
  orderId: string;
  paymentId: string;
  amount: number;
}): Promise<void> {
  if (input.amount <= 0) return;
  await execute(`select public.reserve_wallet_order_credit($1, $2, $3)`, [
    input.orderId,
    input.paymentId,
    input.amount,
  ]);
}

export async function completeWalletOrderPayment(input: {
  orderId: string;
  paymentId: string;
  reference: string;
  amount: number;
}): Promise<void> {
  await execute(`select public.complete_wallet_order_payment($1, $2, $3, $4)`, [
    input.orderId,
    input.paymentId,
    input.reference,
    input.amount,
  ]);
  await notifyStoresOfPaidOrder(input.orderId).catch((error) => {
    console.error("Store alert failed", error instanceof Error ? error.message : error);
  });
}

export async function releaseWalletOrderCredit(paymentId: string): Promise<void> {
  await execute(`select public.release_wallet_order_credit($1)`, [paymentId]);
}

