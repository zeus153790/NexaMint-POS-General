import { defaultPreset, shopPresets } from "./presets";
import type { ClientAccount } from "../types/pos";

function daysFromNow(days: number) {
  const date = new Date();
  date.setDate(date.getDate() + days);
  return date.toISOString();
}

const miniMartPreset = shopPresets.find((preset) => preset.id === "mini-mart") ?? defaultPreset;
const carPreset = shopPresets.find((preset) => preset.id === "car-accessories") ?? defaultPreset;

export const defaultClients: ClientAccount[] = [
  {
    id: "client-demo-general",
    businessName: "Three Points Demo Store",
    ownerName: "Demo Owner",
    ownerEmail: "owner@example.com",
    plan: "growth",
    presetId: defaultPreset.id,
    modules: defaultPreset.modules,
    counters: defaultPreset.counters,
    monthlyPrice: 90000,
    setupFee: 250000,
    trialEndsAt: daysFromNow(30),
    isActive: true,
    cashierPin: "1234",
    provisionStatus: "local",
    notes: "Default general POS client.",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  },
  {
    id: "client-demo-mart",
    businessName: "Mingalar Mini Mart",
    ownerName: "Daw May",
    ownerEmail: "mart@example.com",
    plan: "starter",
    presetId: miniMartPreset.id,
    modules: miniMartPreset.modules,
    counters: miniMartPreset.counters,
    monthlyPrice: 70000,
    setupFee: 180000,
    trialEndsAt: daysFromNow(14),
    isActive: true,
    cashierPin: "2468",
    provisionStatus: "local",
    notes: "Mini mart demo with batch and expiry modules.",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  },
  {
    id: "client-demo-car",
    businessName: "Auto Parts Counter",
    ownerName: "Ko Aung",
    ownerEmail: "auto@example.com",
    plan: "pro",
    presetId: carPreset.id,
    modules: carPreset.modules,
    counters: carPreset.counters,
    monthlyPrice: 120000,
    setupFee: 300000,
    trialEndsAt: daysFromNow(45),
    isActive: true,
    cashierPin: "1357",
    provisionStatus: "local",
    notes: "Car accessories demo with serial and warranty tracking.",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  }
];
