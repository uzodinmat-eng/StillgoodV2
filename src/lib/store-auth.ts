"use server";

import { revalidatePath } from "next/cache";
import { getSession } from "./auth";
import { normalizeNgPhone } from "./auth-utils";
import { createServerSupabase } from "./supabase/server";
import { getSiteOrigin } from "./supabase/env";
import { findCustomerByAuthUserId, findCustomerByEmail, findCustomerByPhone, insertCustomer, saveCustomer } from "./db/customers";
import { findStoreById, findStoreByOwnerId, insertStore, STORE_AREAS } from "./db/stores";
import { validateStoreImage } from "./store-image";
import { Customer, Store } from "./types";

export type StoreRegistrationInput = {
  businessName: string;
  area: Store["area"];
  address: string;
  phone: string;
  email: string;
  password: string;
  ownerName: string;
  cacNumber?: string;
  storeType?: string;
  openHours?: string;
  pickupInstructions?: string;
  /** Optional store front photo as a data URL. */
  image?: string;
};

function friendlyRegistrationError(error: unknown): string {
  const code = typeof error === "object" && error !== null && "code" in error
    ? String((error as { code?: unknown }).code)
    : "";
  const constraint = typeof error === "object" && error !== null && "constraint_name" in error
    ? String((error as { constraint_name?: unknown }).constraint_name)
    : "";

  if (code === "23505" && constraint === "customers_phone_key") {
    return "This phone number is already linked to an account. Use another number or log in with the existing account.";
  }
  if (code === "23505") {
    return "An account or store with these details already exists. Check your email and phone number, then try again.";
  }
  return error instanceof Error ? error.message : "Could not complete store registration.";
}
export async function registerStoreAction(
  input: StoreRegistrationInput
): Promise<{
  success: boolean;
  message?: string;
  needsEmailConfirm?: boolean;
  store?: Store;
  error?: string;
}> {
  const businessName = input.businessName.trim();
  const address = input.address.trim();
  const email = input.email.trim().toLowerCase();
  const password = input.password;
  const ownerName = input.ownerName.trim();
  const phone = normalizeNgPhone(input.phone) || input.phone.trim();

  if (!businessName) return { success: false, error: "Enter the supermarket or business name." };
  if (!address) return { success: false, error: "Enter the physical store address." };
  if (!email || !email.includes("@")) return { success: false, error: "Enter a valid contact email." };
  if (!password || password.length < 6) return { success: false, error: "Password must be at least 6 characters." };
  if (!phone) return { success: false, error: "Enter a valid phone number." };
  if (!ownerName) return { success: false, error: "Enter the owner or manager's full name." };
  if (!STORE_AREAS.includes(input.area)) {
    return { success: false, error: "Please select a valid Abuja area." };
  }
  const storePhoto = input.image?.trim() || "";
  if (storePhoto) {
    const photoError = validateStoreImage(storePhoto);
    if (photoError) return { success: false, error: photoError };
  }

  const existingPhoneCustomer = await findCustomerByPhone(phone);
  if (existingPhoneCustomer) {
    return {
      success: false,
      error: "This phone number is already linked to an account. Use another number or log in with the existing account.",
    };
  }

  const supabase = await createServerSupabase();

  // 1. If this email already has an account, authenticate with the supplied
  // password and UPGRADE that customer instead of failing with a raw
  // signup-duplicate error. The store is then linked to the existing account.
  let authData: { user: import("@supabase/supabase-js").User } | null = null;
  const existingEmailCustomer = await findCustomerByEmail(email);
  if (existingEmailCustomer) {
    const { data: signInData, error: signInError } = await supabase.auth.signInWithPassword({
      email,
      password,
    });
    if (signInError || !signInData.user) {
      return {
        success: false,
        error: "This email already has an account. Log in with your existing password to register the store under it.",
      };
    }
    authData = { user: signInData.user };
  } else {
    const { data: signUpData, error: authError } = await supabase.auth.signUp({
      email,
      password,
      options: {
        data: {
          full_name: ownerName,
          business_name: businessName,
        },
        // Confirmation emails must land on the live domain, never the Supabase
        // default Site URL (which may point at an old deployment).
        emailRedirectTo: `${getSiteOrigin()}/auth/callback?next=${encodeURIComponent("/store")}`,
      },
    });
    if (authError) {
      return { success: false, error: friendlyRegistrationError(authError) };
    }
    authData = signUpData as { user: import("@supabase/supabase-js").User };
  }

  const user = authData.user;
  if (!user) {
    return { success: false, error: "Unable to create store login credentials." };
  }

  // 2. Ensure customer record exists with role 'store_owner'
  let customer =
    (await findCustomerByAuthUserId(user.id)) ||
    (await findCustomerByEmail(email));

  if (!customer) {
    customer = {
      id: `cus_${user.id.replace(/-/g, "").slice(0, 12)}`,
      name: ownerName,
      phone,
      email,
      walletBalance: 0,
      createdAt: new Date().toISOString(),
      authUserId: user.id,
      role: "store_owner",
    };
    try {
      await insertCustomer(customer);
    } catch (error) {
      return { success: false, error: friendlyRegistrationError(error) };
    }
  } else {
    customer = {
      ...customer,
      name: ownerName || customer.name,
      phone: phone || customer.phone,
      authUserId: user.id,
      role: "store_owner",
    };
    try {
      await saveCustomer(customer);
    } catch (error) {
      return { success: false, error: friendlyRegistrationError(error) };
    }
  }

  // 3. Create store with pending status linked to owner
  let store: Store;
  try {
    store = await insertStore({
      name: businessName,
      area: input.area,
      address,
      phone,
      openHours: input.openHours?.trim() || "8:00 AM – 9:00 PM (Daily)",
      pickupInstructions:
        input.pickupInstructions?.trim() ||
        "Pick up in person or send a dispatch rider. Present your order number SG-XXXXX and 4-digit PIN at the customer care desk.",
      status: "pending",
      ownerId: customer.id,
      cacNumber: input.cacNumber?.trim() || undefined,
      storeType: input.storeType?.trim() || "supermarket",
      // The uploaded front photo also fills the banner; otherwise the store page keeps the default banner.
      image: storePhoto || undefined,
      bannerImage: storePhoto || undefined,
    });
  } catch (error) {
    return { success: false, error: friendlyRegistrationError(error) };
  }

  // Link store_id on customer
  customer.storeId = store.id;
  try {
    await saveCustomer(customer);
  } catch (error) {
    return { success: false, error: friendlyRegistrationError(error) };
  }

  revalidatePath("/admin");
  revalidatePath("/stores");

  const needsEmailConfirm = !("session" in authData && authData.session);

  return {
    success: true,
    needsEmailConfirm,
    store,
    message: needsEmailConfirm
      ? "Store registered! Please check your email to confirm your account. Admin will review your application."
      : "Store registered successfully! Your account is pending admin approval before listing items.",
  };
}
