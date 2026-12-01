"use server";

import { cookies } from "next/headers";
import { revalidatePath } from "next/cache";
import {
  findProductInCatalog,
  findStoreInCatalog,
} from "./catalog";
import { loadCatalog } from "./db/catalog";
import { calculateOrderSummary } from "./fees";
import { CartItem, CartSummary, Order, OrderItemRecord, PaymentMethod, PopulatedCartItem, Store } from "./types";
import { calculatePickupFeeForMode } from "./fees";
import {
  autoAssignHubBatch,
  isValidPickupSlot,
  needsConsolidation,
  toOriginStoreRefs,
} from "./fulfillment";
import { getSession, updateCustomerProfile } from "./auth";
import { customerIsAdmin, normalizeNgPhone } from "./auth-utils";
import { findOrderById, insertOrder } from "./db/orders";

import {
  completeWalletOrderPayment,
  createOrderPayment,
  findOrderPayment,
  markPaystackPaymentSuccessful,
  releaseWalletOrderCredit,
  reserveWalletOrderCredit,
} from "./db/payments";
import { verifyPaystackTransaction } from "./paystack";
import { getSiteOrigin } from "./supabase/env";
import { initializePaystackTransaction } from "./paystack";

const CART_COOKIE_NAME = "stillgood_cart";

type StoredCart = { owner: string | null; items: CartItem[] };

// The basket cookie is browser-local and shared across logins on one device,
// so it carries an owner key (`guest`, `legacy`, or `auth:<supabase-user-id>`).
// Auth transitions adopt or reset the basket instead of leaking it across accounts.
async function readStoredCart(): Promise<StoredCart> {
  const cookieStore = await cookies();
  const cartCookie = cookieStore.get(CART_COOKIE_NAME);
  if (!cartCookie || !cartCookie.value) return { owner: null, items: [] };
  try {
    const parsed = JSON.parse(cartCookie.value);
    if (Array.isArray(parsed)) {
      return { owner: "legacy", items: parsed };
    }
    if (parsed && Array.isArray(parsed.items)) {
      return {
        owner: typeof parsed.owner === "string" ? parsed.owner : null,
        items: parsed.items,
      };
    }
    return { owner: null, items: [] };
  } catch {
    return { owner: null, items: [] };
  }
}

async function writeStoredCart(owner: string | null, items: CartItem[]): Promise<void> {
  const cookieStore = await cookies();
  cookieStore.set(CART_COOKIE_NAME, JSON.stringify({ owner, items }), {
    path: "/",
    httpOnly: true,
    sameSite: "lax",
    maxAge: 60 * 60 * 24 * 7, // 7 days
  });
}

// Helper to safely parse cart from cookie
async function getRawCartItems(): Promise<CartItem[]> {
  return (await readStoredCart()).items;
}

// Helper to save raw cart items to cookie (preserves the current owner key)
async function saveRawCartItems(items: CartItem[]): Promise<void> {
  const stored = await readStoredCart();
  await writeStoredCart(stored.owner ?? "guest", items);
}

/**
 * Reconcile the basket when the signed-in identity changes. A guest basket is
 * adopted into the new account; a basket owned by a *different* account is
 * discarded so one account never sees another's items. Never throws.
 */
export async function syncCartOwnershipKey(key: string): Promise<void> {
  try {
    const stored = await readStoredCart();
    if (!stored.owner || stored.owner === "guest" || stored.owner === "legacy") {
      await writeStoredCart(key, stored.items);
      return;
    }
    if (stored.owner !== key) {
      await writeStoredCart(key, []);
    }
  } catch {
    // ignore — a stale basket must never break auth
  }
}

/** Reset to an empty guest basket on logout. Never throws. */
export async function resetCartToGuest(): Promise<void> {
  try {
    await writeStoredCart("guest", []);
  } catch {
    // ignore
  }
}

/**
 * Retrieves the fully hydrated cart summary using the server-side cookie
 */
export async function getCart(): Promise<CartSummary> {
  const rawItems = await getRawCartItems();
  const catalog = await loadCatalog();
  
  const populatedItems: PopulatedCartItem[] = [];

  for (const raw of rawItems) {
    const product = findProductInCatalog(catalog, raw.productId);
    if (product) {
      const store = findStoreInCatalog(catalog, product.storeId);
      if (store) {
        const itemTotal = product.currentPrice * raw.quantity;
        const originalItemTotal = product.originalPrice * raw.quantity;
        const savingsTotal = Math.max(0, originalItemTotal - itemTotal);

        populatedItems.push({
          product,
          store,
          quantity: raw.quantity,
          itemTotal,
          originalItemTotal,
          savingsTotal,
        });
      }
    }
  }

  return calculateOrderSummary(populatedItems);
}

/**
 * Server Action: Add product to cart via Form Action or Direct Call
 */
export async function addToCart(
  formDataOrData: FormData | { productId: string; quantity?: number }
): Promise<{ success: boolean; message: string; cartSummary?: CartSummary }> {
  let productId = "";
  let quantity = 1;

  if (formDataOrData instanceof FormData) {
    productId = (formDataOrData.get("productId") as string) || "";
    const qtyStr = formDataOrData.get("quantity") as string;
    if (qtyStr) quantity = parseInt(qtyStr, 10) || 1;
  } else {
    productId = formDataOrData.productId;
    quantity = formDataOrData.quantity || 1;
  }

  if (!productId) {
    return { success: false, message: "Invalid product identifier" };
  }

  const catalog = await loadCatalog();
  const product = findProductInCatalog(catalog, productId);
  if (!product) {
    return { success: false, message: "Product not found" };
  }

  if (product.stockQuantity < 1) {
    return { success: false, message: "Item is currently sold out" };
  }

  const rawItems = await getRawCartItems();
  const existingIndex = rawItems.findIndex((item) => item.productId === productId);

  if (existingIndex > -1) {
    const newQty = rawItems[existingIndex].quantity + quantity;
    if (newQty > product.stockQuantity) {
      rawItems[existingIndex].quantity = product.stockQuantity;
    } else {
      rawItems[existingIndex].quantity = newQty;
    }
  } else {
    rawItems.push({
      productId,
      quantity: Math.min(quantity, product.stockQuantity),
      addedAt: Date.now(),
    });
  }

  await saveRawCartItems(rawItems);
  revalidatePath("/");
  revalidatePath("/cart");

  const updatedCart = await getCart();
  return {
    success: true,
    message: `Added ${product.name} to cart`,
    cartSummary: updatedCart,
  };
}

/**
 * Server Action: Update item quantity
 */
export async function updateCartQuantity(
  productId: string,
  quantity: number
): Promise<{ success: boolean; cartSummary: CartSummary }> {
  let rawItems = await getRawCartItems();

  if (quantity <= 0) {
    rawItems = rawItems.filter((item) => item.productId !== productId);
  } else {
    const catalog = await loadCatalog();
    const product = findProductInCatalog(catalog, productId);
    const maxStock = product ? product.stockQuantity : 99;
    const finalQty = Math.min(quantity, maxStock);

    const index = rawItems.findIndex((item) => item.productId === productId);
    if (index > -1) {
      rawItems[index].quantity = finalQty;
    }
  }

  await saveRawCartItems(rawItems);
  revalidatePath("/");
  revalidatePath("/cart");

  const summary = await getCart();
  return { success: true, cartSummary: summary };
}

/**
 * Server Action: Remove item from cart
 */
export async function removeFromCart(
  productId: string
): Promise<{ success: boolean; cartSummary: CartSummary }> {
  let rawItems = await getRawCartItems();
  rawItems = rawItems.filter((item) => item.productId !== productId);

  await saveRawCartItems(rawItems);
  revalidatePath("/");
  revalidatePath("/cart");

  const summary = await getCart();
  return { success: true, cartSummary: summary };
}

/**
 * Server Action: Clear the cart
 */
export async function clearCart(): Promise<{ success: boolean }> {
  await saveRawCartItems([]);
  revalidatePath("/");
  revalidatePath("/cart");
  return { success: true };
}

/**
 * Remove only the items belonging to a paid order from the basket.
 * Items added after checkout started (a new basket) are preserved.
 */
export async function clearPaidOrderItems(productIds: string[]): Promise<{ success: boolean }> {
  if (productIds.length === 0) return { success: true };
  const wanted = new Set(productIds);
  const stored = await readStoredCart();
  const remaining = stored.items.filter((item) => !wanted.has(item.productId));
  if (remaining.length === stored.items.length) return { success: true };
  await writeStoredCart(stored.owner ?? "guest", remaining);
  revalidatePath("/");
  revalidatePath("/cart");
  return { success: true };
}

/**
 * Generate a randomized Nigerian order number in format SG-XXXXX
 * e.g., SG-48291, SG-81043, SG-59328
 */
function generateOrderNumber(): string {
  const randomNum = Math.floor(10000 + Math.random() * 90000);
  return `SG-${randomNum}`;
}

/**
 * Generate 4-digit pickup verification PIN
 */
function generatePickupPin(): string {
  return String(Math.floor(1000 + Math.random() * 9000));
}

/**
 * Server Action: Create Order from Cart and checkout form
 */
export async function createOrder(data: {
  customerName: string;
  customerEmail: string;
  customerPhone: string;
  storeId: string;
  pickupDate: string;
  pickupTimeSlot: string;
  paymentMethod: PaymentMethod;
  pickupMode: "store" | "hub";
  }): Promise<{ success: boolean; order?: Order; checkoutUrl?: string; error?: string }> {
  const cart = await getCart();

  if (cart.items.length === 0) {
    return { success: false, error: "Your basket is empty." };
  }

  const consolidating = needsConsolidation(cart.storesInvolved);
  const requestedPickupMode = consolidating ? "hub" : data.pickupMode;
  if (!consolidating && requestedPickupMode !== "store" && requestedPickupMode !== "hub") {
    return { success: false, error: "Choose a pickup location." };
  }
  const originStores = toOriginStoreRefs(cart.storesInvolved);
  const originStore = cart.storesInvolved[0];

  // Hub assignment is server-side for consolidation orders: the client cannot
  // choose the batch, and orders.store_id anchors to a real partner store.
  let selectedStore: Store | undefined;
  let pickupDate = data.pickupDate;
  let pickupTimeSlot = data.pickupTimeSlot;
  let hubBatch: "noon" | "evening" | null = null;

  if (consolidating) {
    const assignment = autoAssignHubBatch();
    pickupDate = assignment.pickupDate;
    pickupTimeSlot = assignment.pickupTimeSlot;
    hubBatch = assignment.batch;
    selectedStore = originStore;
  } else {
    if (!originStore || data.storeId !== originStore.id) {
      return {
        success: false,
        error: "Pickup must be at the supermarket that holds your items.",
      };
    }
    const catalog = await loadCatalog();
    selectedStore = findStoreInCatalog(catalog, data.storeId);
    if (!selectedStore) {
      return { success: false, error: "Please select a valid store for pickup." };
    }
    if (!isValidPickupSlot({ consolidating, pickupDate, pickupTimeSlot })) {
      return {
        success: false,
        error: "Please choose a valid pickup time window.",
      };
    }
  }

  if (!selectedStore) {
    return { success: false, error: "Please select a valid store for pickup." };
  }

  const customerPhone = normalizeNgPhone(data.customerPhone);
  if (!customerPhone) {
    return {
      success: false,
      error: "Enter a valid Nigerian WhatsApp number (e.g. 0803 456 7890).",
    };
  }

  const customerEmail = data.customerEmail.trim().toLowerCase();
  if (!customerEmail || !customerEmail.includes("@")) {
    return { success: false, error: "Enter a valid email for your pickup receipt." };
  }

  const session = await getSession();
  if (!session) {
    return { success: false, error: "Create an account or log in before placing an order." };
  }

  if (data.paymentMethod !== "paystack" && data.paymentMethod !== "wallet") {
    return { success: false, error: "Choose a supported payment method." };
  }

  // Single-store store pickup is free; hub pickup keeps the base pickup fee.
  const storeCount = cart.storesInvolved.length;
  const pickupFee = calculatePickupFeeForMode(storeCount, requestedPickupMode);
  const payableTotal = Math.max(0, cart.subtotal + pickupFee);

  const orderId = generateOrderNumber();
  const pickupPin = generatePickupPin();

  const orderItems: OrderItemRecord[] = cart.items.map((item) => ({
    productId: item.product.id,
    productName: item.product.name,
    brand: item.product.brand,
    unit: item.product.unit,
    price: item.product.currentPrice,
    originalPrice: item.product.originalPrice,
    quantity: item.quantity,
    image: item.product.images[0] || "",
    storeId: item.store.id,
    storeName: item.store.name,
    expiryDate: item.product.expiryDate,
  }));

  const order: Order = {
    id: orderId,
    customerId: session.id,
    customerName: data.customerName.trim() || session.name,
    customerEmail: session.email || customerEmail,
    customerPhone: data.customerPhone || session.phone,
    items: orderItems,
    storeId: selectedStore.id,
    storeName: selectedStore.name,
    storeAddress: selectedStore.address,
    storeArea: selectedStore.area,
    subtotal: cart.subtotal,
    platformFee: cart.platformFee,
    pickupFee,
    pickupMode: requestedPickupMode,
    pickupDestinationName: requestedPickupMode === "hub" ? "Stillgood Central Pickup Hub" : selectedStore.name,
    pickupDestinationAddress: requestedPickupMode === "hub" ? "Petra Printing Press, Abuja" : selectedStore.address,
    savingsTotal: cart.savingsTotal,
    total: payableTotal,
    status: "pending_payment",
    paymentMethod: data.paymentMethod,
    paymentReference: `ref_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
    pickupDate,
    pickupTimeSlot,
    pickupVerificationCode: pickupPin,
    requiresConsolidation: consolidating,
    originStores,
    hubBatch,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  let inserted = false;
  for (let attempt = 0; attempt < 5 && !inserted; attempt += 1) {
    try {
      await insertOrder(order);
      inserted = true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!/unique|duplicate|orders_pkey/i.test(message) || attempt === 4) throw error;
      // A customer should never be asked to resubmit because a random display ID collided.
      order.id = generateOrderNumber();
      order.paymentReference = `ref_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    }
  }

  const paymentId = `pay_${order.id}`;
  const useWallet = data.paymentMethod === "wallet";
  const walletApplied = useWallet ? Math.min(session.walletBalance, order.total) : 0;
  const paystackAmount = order.total - walletApplied;
  if (useWallet && walletApplied <= 0) {
    return { success: false, error: "You do not have any Stillgood credit to use." };
  }
  const paymentReference =
    paystackAmount > 0
      ? `sg_${order.id.toLowerCase()}_${Date.now()}`
      : `wallet_${order.id.toLowerCase()}_${Date.now()}`;

  if (session) {
    await updateCustomerProfile(session.id, {
      name: data.customerName.trim() || session.name,
      email: customerEmail || session.email,
      phone: customerPhone || session.phone,
    });
  }

  const origin = getSiteOrigin();

  await createOrderPayment({
    id: paymentId,
    orderId: order.id,
    amount: paystackAmount,
    reference: paymentReference,
    walletApplied,
  });

  if (walletApplied > 0) {
    try {
      await reserveWalletOrderCredit({
        orderId: order.id,
        paymentId,
        amount: walletApplied,
      });
    } catch (error) {
      await releaseWalletOrderCredit(paymentId).catch(() => undefined);
      return {
        success: false,
        error: error instanceof Error
          ? error.message
          : "Could not reserve your Stillgood credit.",
      };
    }
  }

  if (paystackAmount === 0) {
    try {
      await completeWalletOrderPayment({
        orderId: order.id,
        paymentId,
        reference: paymentReference,
        amount: walletApplied,
      });
      const paidOrder = await findOrderById(order.id);
      return {
        success: true,
        order: paidOrder || { ...order, status: "awaiting_store_confirmation", paymentReference },
        checkoutUrl: `${origin}/order/${order.id}?paid=1`,
      };
    } catch (error) {
      await releaseWalletOrderCredit(paymentId).catch(() => undefined);
      return {
        success: false,
        error: error instanceof Error ? error.message : "Could not use your Stillgood credit.",
      };
    }
  }

  let checkoutUrl: string;
  try {
    const payment = await initializePaystackTransaction({
      email: customerEmail,
      amountNaira: paystackAmount,
      reference: paymentReference,
      callbackUrl: `${origin}/order/${order.id}?paid=1`,
      metadata: { order_id: order.id, payment_id: paymentId },
    });
    checkoutUrl = payment.authorization_url;
  } catch (error) {
    await releaseWalletOrderCredit(paymentId).catch(() => undefined);
    return {
      success: false,
      error: error instanceof Error
        ? error.message
        : "Paystack could not start the transfer. Your items are still in the basket.",
    };
  }

  // Keep the cart until Paystack confirms payment.

  revalidatePath("/");
  revalidatePath("/account");
  revalidatePath(`/order/${order.id}`);

  return { success: true, order, checkoutUrl };
}

/**
 * Server Action: Retrieve Order by ID
 */
export async function getOrderById(orderId: string): Promise<Order | null> {
  const normalized = orderId.trim().toUpperCase();
  const session = await getSession();
  if (!session) return null;
  const order = await findOrderById(normalized);
  if (order && !customerIsAdmin(session)) {
    const owns = order.customerId === session.id || order.customerEmail.toLowerCase() === session.email.toLowerCase() || (order.customerPhone && order.customerPhone === session.phone);
    if (!owns) return null;
  }

  // Self-healing path: if the webhook is delayed or never fired, verify the
  // payment directly with Paystack when the customer opens the order page.
  // On success the paid items leave the basket (anything added afterwards —
  // a new basket — is preserved).
  if (order && order.status === "pending_payment") {
    const payment = await findOrderPayment(order.id);
    if (payment && payment.status === "pending") {
      const verified = await verifyPaystackTransaction(payment.gatewayReference);
      if (verified && verified.status === "success" && verified.currency === "NGN") {
        const naira = Math.round(verified.amount / 100);
        await markPaystackPaymentSuccessful(payment.gatewayReference, naira);
        const paid = await findOrderById(normalized);
        if (paid) {
          await clearPaidOrderItems(paid.items.map((item) => item.productId));
        }
        return paid;
      }
    }
  }

  return order;
}
