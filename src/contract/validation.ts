/** Address validation shared by the checkout form (client) and the API (server). Returns field -> message. */
import type { Address } from "./types.js";

export type AddressErrors = Partial<Record<keyof Address, string>>;

export function validateAddress(a: Partial<Address>): AddressErrors {
  const e: AddressErrors = {};
  const s = (v?: string) => (v ?? "").trim();
  if (s(a.fullName).length < 2) e.fullName = "Enter your full name";
  if (!/^\+?[0-9 ()-]{10,15}$/.test(s(a.phone))) e.phone = "Enter a valid phone number";
  if (s(a.email) && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s(a.email))) e.email = "Enter a valid email";
  if (s(a.line1).length < 5) e.line1 = "Enter your street address";
  if (s(a.city).length < 2) e.city = "Enter your city";
  if (s(a.state).length < 2) e.state = "Enter your state";
  if (!/^[0-9]{6}$/.test(s(a.pincode))) e.pincode = "Enter a 6-digit PIN code";
  return e;
}
