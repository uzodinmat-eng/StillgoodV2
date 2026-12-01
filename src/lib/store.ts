"use server";

import { revalidatePath } from "next/cache";
import { cookies } from "next/headers";
import { createHmac, randomBytes, scrypt as nodeScrypt } from "node:crypto";
import { promisify } from "node:util";
import { getSession } from "./auth";
import { customerIsAdmin } from "./auth-utils";
import { loadCatalog } from "./db/catalog";
import { completeStorePickup, decideStoreOrderItem, findOrdersForStore } from "./db/orders";
import { findProductById, findProductsForStore, insertProduct, updateProduct } from "./db/products";
import { createStoreWithdrawal, findStoreById, findStoreByOwnerId, getStoreBalances, listStores, markStoreWithdrawal, noteStoreWithdrawalSubmitted, saveStorePayoutRecipient, updateStoreImage } from "./db/stores";
import { validateStoreImage } from "./store-image";
import { createServerSupabase } from "./supabase/server";
import { listStoreThread, markThreadRead, sendStoreMessage, StoreMessage } from "./db/messages";
import { withdrawalFeeFor } from "./pricing";
import { Category, Customer, DateType, Order, Product, Store } from "./types";
import { initiatePaystackTransfer } from "./paystack";

const scrypt = promisify(nodeScrypt);
const ADMIN_VIEW_COOKIE = "stillgood_admin_store_view";
const ADMIN_VIEW_TTL = 15 * 60;

async function hashStorePassword(
  password: string,
  salt = randomBytes(16).toString("hex")
): Promise<string> {
  const derived = (await scrypt(password, salt, 64)) as Buffer;
  return `${salt}:${derived.toString("hex")}`;
}

async function verifyStorePassword(password: string, encoded: string): Promise<boolean> {
  const [salt, expected] = encoded.split(":");
  if (!salt || !expected) return false;
  const actual = (await scrypt(password, salt, 64)) as Buffer;
  return actual.toString("hex") === expected;
}

function signAdminView(storeId: string, expires: number): string {
  const value = `${storeId}.${expires}`;
  const secret = process.env.ADMIN_STORE_VIEW_PASSWORD || "stillgood-admin-view";
  const sig = createHmac("sha256", secret).update(value).digest("hex");
  return `${value}.${sig}`;
}

function validAdminView(value: string | undefined, storeId: string): boolean {
  if (!value) return false;
  const [id, exp, sig] = value.split(".");
  if (id !== storeId || Number(exp) <= Math.floor(Date.now() / 1000)) return false;
  const expected = createHmac("sha256", process.env.ADMIN_STORE_VIEW_PASSWORD || "stillgood-admin-view")
    .update(`${id}.${exp}`)
    .digest("hex");
  return sig === expected;
}

export type ProductListingInput = {
  storeId: string;
  name: string;
  brand: string;
  category: string;
  description: string;
  unit: string;
  images: string[];
  /** Optional: original shelf price before markdown. */
  originalPrice?: number | null;
  /** Optional: markdown %, only meaningful together with originalPrice. */
  baseDiscountPercent?: number | null;
  /** Mandatory: the price the customer pays today. */
  currentPrice: number;
  dateType: DateType;
  expiryDate: string;
  stockQuantity: number;
  storageCondition: Product["storageCondition"];
  nafdacRegNo?: string;
  conditionNotes?: string;
};

async function getAuthorizedStore(targetStoreId?: string): Promise<{ customer: Customer; store: Store }> {
  const customer = await getSession();
  if (!customer) {
    throw new Error("Please log in to access the store portal.");
  }

  let store: Store | null = null;
  const isAdmin = customerIsAdmin(customer);

  if (targetStoreId) {
    // Owners may act on their own store without the admin-view cookie; the
    // signed cookie is only required to open a *different* store as admin.
    const ownStore = customer.storeId
      ? await findStoreById(customer.storeId)
      : await findStoreByOwnerId(customer.id);
    if (ownStore && ownStore.id === targetStoreId) {
      store = ownStore;
    } else {
      const adminView = (await cookies()).get(ADMIN_VIEW_COOKIE)?.value;
      if (!isAdmin || !validAdminView(adminView, targetStoreId)) throw new Error("Store selection is restricted to an active admin store view.");
      store = await findStoreById(targetStoreId);
    }
  } else if (customer.storeId) {
    store = await findStoreById(customer.storeId);
  } else {
    store = await findStoreByOwnerId(customer.id);
  }

  // If still not found and user is admin, default to first store
  if (!store && isAdmin) {
    const stores = await listStores({ all: true });
    store = stores[0] || null;
  }

  if (!store) {
    throw new Error("No supermarket found linked to your account.");
  }

  // Permission check: only admin or assigned owner
  if (!isAdmin && store.ownerId && store.ownerId !== customer.id && customer.storeId !== store.id) {
    throw new Error("You do not have permission to manage this supermarket.");
  }

  return { customer, store };
}

export async function getStorePortalData(targetStoreId?: string): Promise<{
  customer: Customer | null;
  store: Store | null;
  products: Product[];
  orders: Order[];
  categories: Category[];
  allStores: Store[];
  error?: string;
  balances?: { confirmed: number; available: number };
}> {
  const customer = await getSession();
  if (!customer) {
    return {
      customer: null,
      store: null,
      products: [],
      orders: [],
      categories: [],
      allStores: [],
    };
  }

  try {
    const { store } = await getAuthorizedStore(targetStoreId);
    const [products, orders, catalog, allStores, balances] = await Promise.all([
      findProductsForStore(store.id),
      findOrdersForStore(store.id, 100),
      loadCatalog(),
      customerIsAdmin(customer) ? listStores({ all: true }) : Promise.resolve([store]),
      getStoreBalances(store.id),
    ]);

    return {
      customer,
      store,
      products,
      orders,
      categories: catalog.categories,
      allStores,
      balances,
    };
  } catch (error) {
    const catalog = await loadCatalog();
    return {
      customer,
      store: null,
      products: [],
      orders: [],
      categories: catalog.categories,
      allStores: [],
      error: error instanceof Error ? error.message : "Access error",
    };
  }
}

export async function createProductAction(
  input: ProductListingInput
): Promise<{ success: boolean; product?: Product; error?: string }> {
  try {
    const { store } = await getAuthorizedStore(input.storeId);

    if (store.status !== "approved") {
      return { success: false, error: "Cannot list items: supermarket is pending approval." };
    }

    if (!input.name.trim()) return { success: false, error: "Enter item name." };
    if (!input.category) return { success: false, error: "Select a category." };
    if (!input.images || input.images.length === 0) {
      return { success: false, error: "Add at least one product photo before publishing." };
    }
    if (!input.currentPrice || input.currentPrice <= 0) {
      return { success: false, error: "Enter the current selling price." };
    }
    if (input.expiryDate) {
      const expiry = new Date(`${input.expiryDate}T23:59:59`);
      const today = new Date();
      today.setHours(0, 0, 0, 0);
      if (!Number.isNaN(expiry.getTime()) && expiry < today) {
        return { success: false, error: "Expiry date has already passed." };
      }
    }
    if (input.stockQuantity < 0) return { success: false, error: "Stock quantity cannot be negative." };

    const product = await insertProduct({
      storeId: store.id,
      name: input.name,
      brand: input.brand,
      category: input.category,
      description: input.description,
      unit: input.unit,
      images: input.images,
      originalPrice: input.originalPrice ?? null,
      baseDiscountPercent: null,
      currentPrice: input.currentPrice,
      dateType: input.dateType,
      expiryDate: input.expiryDate,
      stockQuantity: input.stockQuantity,
      storageCondition: input.storageCondition,
      nafdacRegNo: input.nafdacRegNo,
      conditionNotes: input.conditionNotes,
    });

    revalidatePath("/");
    revalidatePath("/stores");
    revalidatePath(`/stores/${store.slug}`);
    revalidatePath(`/product/${product.slug}`);
    revalidatePath("/store");

    return { success: true, product };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : "Failed to create product listing.",
    };
  }
}

export async function updateProductAction(
  productId: string,
  input: Partial<ProductListingInput>
): Promise<{ success: boolean; product?: Product; error?: string }> {
  try {
    const existing = await findProductById(productId);
    if (!existing) return { success: false, error: "Product not found." };

    await getAuthorizedStore(existing.storeId);

    if (input.images !== undefined && (!input.images || input.images.length === 0)) {
      return { success: false, error: "Add at least one product photo before saving." };
    }
    if (input.currentPrice !== undefined && input.currentPrice <= 0) {
      return { success: false, error: "Enter the current selling price." };
    }

    const updated = await updateProduct(productId, {
      name: input.name,
      brand: input.brand,
      category: input.category,
      description: input.description,
      unit: input.unit,
      images: input.images,
      originalPrice: input.originalPrice ?? null,
      baseDiscountPercent: null,
      currentPrice: input.currentPrice,
      dateType: input.dateType,
      expiryDate: input.expiryDate,
      stockQuantity: input.stockQuantity,
      storageCondition: input.storageCondition,
      nafdacRegNo: input.nafdacRegNo,
      conditionNotes: input.conditionNotes,
    });

    if (!updated) return { success: false, error: "Failed to update item." };

    revalidatePath("/");
    revalidatePath("/stores");
    revalidatePath(`/product/${updated.slug}`);
    revalidatePath("/store");

    return { success: true, product: updated };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : "Failed to update product.",
    };
  }
}


export async function decideStoreOrderItemAction(input: { orderId: string; storeId: string; productId: string; available: boolean }): Promise<{ success: boolean; order?: Order; balances?: { confirmed: number; available: number }; error?: string }> {
  try {
    const { store } = await getAuthorizedStore(input.storeId);
    const order = await decideStoreOrderItem({ ...input, storeId: store.id });
    if (!order) return { success: false, error: "Order item could not be updated." };
    revalidatePath("/store");
    revalidatePath(`/order/${order.id}`);
    return { success: true, order, balances: await getStoreBalances(store.id) };
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : "Could not update item." };
  }
}

export async function completeStorePickupAction(input: {
  orderId: string;
  storeId: string;
  pickupCode: string;
}): Promise<{ success: boolean; order?: Order; balances?: { confirmed: number; available: number }; error?: string }> {
  try {
    const { store } = await getAuthorizedStore(input.storeId);
    if (store.status !== "approved") {
      return { success: false, error: "This supermarket is not approved for pickup handoff." };
    }
    const code = input.pickupCode.trim();
    if (!/^\d{4}$/.test(code)) {
      return { success: false, error: "Enter the customer's 4-digit pickup code." };
    }
    const order = await completeStorePickup(input.orderId, store.id, code);
    if (!order) return { success: false, error: "Pickup could not be completed." };
    revalidatePath("/store");
    revalidatePath("/");
    revalidatePath(`/order/${order.id}`);
    return { success: true, order, balances: await getStoreBalances(store.id) };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Pickup verification failed.";
    return { success: false, error: message.replace(/^.*ERROR:\s*/i, "") };
  }
}
export async function enterAdminStoreViewAction(
  storeId: string,
  password: string
): Promise<{ success: boolean; error?: string }> {
  const customer = await getSession();
  if (!customer || !customerIsAdmin(customer)) {
    return { success: false, error: "Admin access required." };
  }
  // Shared secret lives in the database (app_settings) so it can be rotated
  // from the admin dashboard without a redeploy. Falls back to the env var
  // only if no DB value exists yet.
  if (!password) return { success: false, error: "Enter the admin store-view password." };
  const { queryOne } = await import("./db/client");
  const row = await queryOne<{ value: string }>(
    "select value from public.app_settings where key = 'admin_store_view_password' limit 1"
  );
  let ok: boolean;
  if (row?.value) {
    ok = await verifyStorePassword(password, row.value);
  } else {
    ok = Boolean(process.env.ADMIN_STORE_VIEW_PASSWORD) && password === process.env.ADMIN_STORE_VIEW_PASSWORD;
  }
  if (!ok) return { success: false, error: "Invalid admin store-view password." };
  if (!(await findStoreById(storeId))) return { success: false, error: "Store not found." };
  (await cookies()).set(
    ADMIN_VIEW_COOKIE,
    signAdminView(storeId, Math.floor(Date.now() / 1000) + ADMIN_VIEW_TTL),
    {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      maxAge: ADMIN_VIEW_TTL,
      path: "/",
    }
  );
  revalidatePath("/store");
  return { success: true };
}

export async function setAdminStoreViewPasswordAction(input: {
  currentPassword: string;
  newPassword: string;
}): Promise<{ success: boolean; error?: string }> {
  const customer = await getSession();
  if (!customer || !customerIsAdmin(customer)) {
    return { success: false, error: "Admin access required." };
  }
  if (!input.newPassword || input.newPassword.length < 6) {
    return { success: false, error: "New password must be at least 6 characters." };
  }
  const { queryOne, execute } = await import("./db/client");
  const row = await queryOne<{ value: string }>(
    "select value from public.app_settings where key = 'admin_store_view_password' limit 1"
  );
  if (row?.value) {
    if (!(await verifyStorePassword(input.currentPassword, row.value))) {
      return { success: false, error: "Current password is incorrect." };
    }
  } else if (
    process.env.ADMIN_STORE_VIEW_PASSWORD &&
    input.currentPassword !== process.env.ADMIN_STORE_VIEW_PASSWORD
  ) {
    return { success: false, error: "Current password is incorrect." };
  }
  const hash = await hashStorePassword(input.newPassword);
  await execute(
    `insert into public.app_settings (key, value, updated_at)
     values ('admin_store_view_password', $1, now())
     on conflict (key) do update set value = $1, updated_at = now()`,
    [hash]
  );
  revalidatePath("/admin");
  return { success: true };
}

export async function exitAdminStoreViewAction(): Promise<{ success: boolean }> {
  (await cookies()).delete(ADMIN_VIEW_COOKIE);
  revalidatePath("/store");
  return { success: true };
}

export async function changeStorePasswordAction(input: {
  storeId: string;
  oldPassword: string;
  newPassword: string;
}): Promise<{ success: boolean; error?: string }> {
  const customer = await getSession();
  if (!customer) return { success: false, error: "Please log in first." };
  const store = await findStoreById(input.storeId);
  if (
    !store ||
    (store.ownerId !== customer.id && customer.storeId !== store.id && !customerIsAdmin(customer))
  ) {
    return { success: false, error: "You can only change your own store password." };
  }
  if (!input.newPassword || input.newPassword.length < 6) {
    return { success: false, error: "Password must be at least 6 characters." };
  }
  const { queryOne, execute } = await import("./db/client");
  const row = await queryOne<{ password_hash: string | null }>(
    "select password_hash from public.stores where id = $1",
    [store.id]
  );
  if (
    !customerIsAdmin(customer) &&
    row?.password_hash &&
    !(await verifyStorePassword(input.oldPassword, row.password_hash))
  ) {
    return { success: false, error: "Current password is incorrect." };
  }
  await execute("update public.stores set password_hash = $2, updated_at = now() where id = $1", [
    store.id,
    await hashStorePassword(input.newPassword),
  ]);
  revalidatePath("/store");
  return { success: true };
}

/* Legacy auth password action retained for compatibility. */
export async function changeLegacyAuthPasswordAction(newPassword: string): Promise<{ success: boolean; error?: string }> {
  if (!newPassword || newPassword.length < 6) {
    return { success: false, error: "Password must be at least 6 characters." };
  }

  try {
    const supabase = await createServerSupabase();
    const { error } = await supabase.auth.updateUser({ password: newPassword });
    if (error) {
      return { success: false, error: error.message };
    }
    return { success: true };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : "Failed to update password.",
    };
  }
}

export async function withdrawStoreBalanceAction(input: { storeId: string; amount: number }): Promise<{ success: boolean; pending?: boolean; error?: string; transferCode?: string; fee?: number; netAmount?: number }> {
  try {
    const { store } = await getAuthorizedStore(input.storeId);
    const balances = await getStoreBalances(store.id);
    if (!store.paystackRecipientCode) return { success: false, error: "Attach a Paystack payout account before withdrawing." };
    if (!Number.isInteger(input.amount) || input.amount <= 0) return { success: false, error: "Enter a valid withdrawal amount." };
    if (input.amount > balances.available) return { success: false, error: "Withdrawal exceeds your available balance." };
    const { fee, net } = withdrawalFeeFor(input.amount);
    const withdrawalId = await createStoreWithdrawal(store.id, input.amount, store.paystackRecipientCode);
    try {
      const transfer = await initiatePaystackTransfer({ amountNaira: net, recipientCode: store.paystackRecipientCode, reference: withdrawalId, reason: `Stillgood payout for ${store.name}` });
      await noteStoreWithdrawalSubmitted(withdrawalId, transfer.transfer_code);
      if (transfer.status === "success") {
        await markStoreWithdrawal(withdrawalId, "success", transfer.transfer_code);
        return { success: true, pending: false, transferCode: transfer.transfer_code, fee, netAmount: net };
      }
      if (transfer.status === "failed" || transfer.status === "reversed") {
        await markStoreWithdrawal(withdrawalId, "failed");
        return { success: false, error: "Paystack rejected the transfer. The available balance was restored." };
      }
      return { success: true, pending: true, transferCode: transfer.transfer_code, fee, netAmount: net };
    } catch (error) {
      await markStoreWithdrawal(withdrawalId, "failed");
      return { success: false, error: error instanceof Error ? error.message : "Paystack transfer failed." };
    }
  } catch (error) { return { success: false, error: error instanceof Error ? error.message : "Withdrawal failed." };
  }
}

export async function getStoreMessagesAction(
  storeId: string
): Promise<{ success: boolean; messages?: StoreMessage[]; error?: string }> {
  try {
    const { store } = await getAuthorizedStore(storeId);
    const messages = await listStoreThread(store.id);
    return { success: true, messages };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : "Could not load messages.",
    };
  }
}

export async function sendStoreMessageAction(
  storeId: string,
  body: string
): Promise<{ success: boolean; error?: string }> {
  try {
    const { customer, store } = await getAuthorizedStore(storeId);
    await sendStoreMessage({
      storeId: store.id,
      senderRole: "store",
      senderCustomerId: customer.id,
      body,
    });
    revalidatePath("/store");
    return { success: true };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : "Could not send the message.",
    };
  }
}

export async function markStoreThreadReadAction(
  storeId: string
): Promise<{ success: boolean; error?: string }> {
  try {
    const { store } = await getAuthorizedStore(storeId);
    await markThreadRead(store.id, "store");
    revalidatePath("/store");
    return { success: true };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : "Could not mark the thread as read.",
    };
  }
}

export async function updateStoreImageAction(input: { storeId: string; image: string }): Promise<{ success: boolean; error?: string }> {
  try {
    const { store } = await getAuthorizedStore(input.storeId);
    const image = input.image.trim();
    const photoError = validateStoreImage(image);
    if (photoError) return { success: false, error: photoError };
    await updateStoreImage(store.id, image);
    revalidatePath("/", "layout");
    revalidatePath("/store");
    return { success: true };
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : "Could not save the store photo." };
  }
}

export async function saveStorePayoutRecipientAction(input: { storeId: string; recipientCode: string; bankName: string; accountName: string; accountNumber: string }): Promise<{ success: boolean; error?: string }> {
  try {
    const { store } = await getAuthorizedStore(input.storeId);
    if (!input.recipientCode.trim() || !input.bankName.trim() || !input.accountName.trim() || !/^\d{10}$/.test(input.accountNumber.trim())) return { success: false, error: "Enter the Paystack recipient code and a valid 10-digit account number." };
    await saveStorePayoutRecipient({ ...input, storeId: store.id });
    revalidatePath("/store");
    return { success: true };
  } catch (error) { return { success: false, error: error instanceof Error ? error.message : "Could not save payout account." }; }
}
