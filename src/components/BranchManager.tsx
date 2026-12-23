import { useLiveRefresh } from "../hooks/useLiveRefresh";
import { ArrowRightLeft, Building2, MapPin, Pencil, Plus, RefreshCw, Store, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { isSupabaseUuid } from "../services/catalogService";
import { listStoreBranches, saveStoreBranch, transferBranchInventory } from "../services/branchService";
import { isSupabaseConfigured } from "../services/supabase";
import { useT } from "../i18n/language";
import { localizeServiceError } from "../utils/serviceErrors";
import { usePOSStore } from "../stores/posStore";
import type { Branch } from "../types/pos";

interface BranchManagerProps {
  onChanged?: () => void;
}

function emptyBranchForm() {
  return { id: "", name: "", code: "", address: "", phone: "", isActive: true };
}

function branchForm(branch: Branch) {
  return {
    id: branch.id,
    name: branch.name,
    code: branch.code ?? "",
    address: branch.address ?? "",
    phone: branch.phone ?? "",
    isActive: branch.isActive
  };
}

function errorText(error: unknown, fallback: string) {
  return error instanceof Error && error.message ? error.message : fallback;
}

export function BranchManager({ onChanged }: BranchManagerProps) {
  const t = useT();
  const clients = usePOSStore((state) => state.clients);
  const activeClientId = usePOSStore((state) => state.activeClientId);
  const activeClient = clients.find((client) => client.id === activeClientId);
  const storeId = activeClient?.storeId ?? "";
  const branches = usePOSStore((state) => state.branches);
  const activeBranchId = usePOSStore((state) => state.activeBranchId);
  const setBranches = usePOSStore((state) => state.setBranches);
  const products = usePOSStore((state) => state.products);
  const enabledModules = usePOSStore((state) => state.enabledModules);
  const [form, setForm] = useState(emptyBranchForm);
  const [transfer, setTransfer] = useState({ destinationBranchId: "", productId: "", variantId: "", quantity: "", reason: "" });
  const [note, setNote] = useState("");
  const [loading, setLoading] = useState(false);
  const activeBranches = useMemo(() => branches.filter((branch) => branch.isActive), [branches]);
  const activeBranch = activeBranches.find((branch) => branch.id === activeBranchId) ?? activeBranches[0];
  const canManageBranches = isSupabaseConfigured && isSupabaseUuid(storeId);
  const multiBranchEnabled = enabledModules.includes("multi_branch");

  const refresh = useCallback(
    async (preferredBranchId?: string) => {
      if (!canManageBranches) {
        return;
      }

      const result = await listStoreBranches(storeId);
      if (result.branches) {
        setBranches(result.branches, preferredBranchId ?? activeBranchId);
        return result.branches;
      }
      setNote(localizeServiceError(t, result.error ?? result.skippedReason) ?? t("settings.couldNotLoadBranches"));
      return undefined;
    },
    [activeBranchId, canManageBranches, setBranches, storeId]
  );

    // Cross-device: pick up other devices' changes without manual refresh.
  useLiveRefresh(async () => { await refresh(); }, { intervalMs: 30000, runImmediately: false });

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (!activeBranch) {
      return;
    }
    setTransfer((current) => ({
      ...current,
      destinationBranchId:
        current.destinationBranchId && current.destinationBranchId !== activeBranch.id
          ? current.destinationBranchId
          : activeBranches.find((branch) => branch.id !== activeBranch.id)?.id ?? ""
    }));
  }, [activeBranch?.id, activeBranches]);

  const saveBranch = async () => {
    if (!form.name.trim()) {
      setNote(t("settings.branchNameIsRequired"));
      return;
    }
    if (!canManageBranches) {
      setNote(t("settings.connectThisShopToSupabaseBefore6"));
      return;
    }
    if (!form.id && !multiBranchEnabled) {
      setNote(t("settings.askThePlatformAdministratorToEnable"));
      return;
    }

    setLoading(true);
    setNote("");
    try {
      const result = await saveStoreBranch(storeId, form);
      if (!result.branch) {
        setNote(localizeServiceError(t, result.error ?? result.skippedReason) ?? t("settings.couldNotSaveTheBranch"));
        return;
      }

      await refresh();
      setForm(emptyBranchForm());
      setNote(t("settings.branchSaved", { name: result.branch.name }));
      onChanged?.();
    } catch (error) {
      setNote(localizeServiceError(t, errorText(error, t("settings.couldNotSaveTheBranch"))) ?? t("settings.couldNotSaveTheBranch"));
    } finally {
      setLoading(false);
    }
  };

  const editBranch = (branch: Branch) => {
    setForm(branchForm(branch));
    setNote("");
  };

  const transferStock = async () => {
    if (!activeBranch) {
      setNote(t("settings.chooseAnActiveSourceBranch"));
      return;
    }
    const quantity = Number(transfer.quantity);
    if (!transfer.destinationBranchId || !transfer.productId || !Number.isFinite(quantity) || quantity <= 0) {
      setNote(t("settings.chooseAProductDestinationBranchAnd"));
      return;
    }

    setLoading(true);
    setNote("");
    try {
      const result = await transferBranchInventory(storeId, {
        sourceBranchId: activeBranch.id,
        destinationBranchId: transfer.destinationBranchId,
        productId: transfer.productId,
        variantId: transfer.variantId || undefined,
        quantity,
        reason: transfer.reason
      });
      if (!result.result) {
        setNote(localizeServiceError(t, result.error ?? result.skippedReason) ?? t("settings.couldNotTransferBranchStock"));
        return;
      }

      const movedProduct = products.find((product) => product.id === transfer.productId);
      const destination = activeBranches.find((branch) => branch.id === transfer.destinationBranchId);
      setTransfer((current) => ({ ...current, productId: "", variantId: "", quantity: "", reason: "" }));
      setNote(t("settings.stockMoved", { name: movedProduct?.name ?? t("settings.stock"), branch: destination?.name ?? t("settings.theSelectedBranch") }));
      onChanged?.();
    } catch (error) {
      setNote(localizeServiceError(t, errorText(error, t("settings.couldNotTransferBranchStock"))) ?? t("settings.couldNotTransferBranchStock"));
    } finally {
      setLoading(false);
    }
  };

  return (
    <section className="branch-manager-shell">
      <article className="branch-manager-card">
        <header>
          <div>
            <Building2 size={20} />
            <strong>{t("settings.branchLocations")}</strong>
          </div>
          <button type="button" className="icon-toggle" onClick={() => void refresh()} title={t("settings.refreshBranches")} disabled={loading}>
            <RefreshCw size={17} />
          </button>
        </header>

        {!canManageBranches ? (
          <p className="empty-note">{t("settings.connectThisShopToSupabaseTo")}</p>
        ) : (
          <>
            <div className="branch-management-grid">
              <section className="branch-form-panel">
                <h2>{form.id ? t("settings.editBranch") : t("settings.addBranch")}</h2>
                <div className="branch-form-grid">
                  <label>
                    <Store size={17} />
                    <input
                      value={form.name}
                      onChange={(event) => setForm((current) => ({ ...current, name: event.target.value }))}
                      placeholder={t("settings.branchName")}
                      maxLength={100}
                    />
                  </label>
                  <label>
                    <input
                      value={form.code}
                      onChange={(event) => setForm((current) => ({ ...current, code: event.target.value.toUpperCase() }))}
                      placeholder={t("settings.code")}
                      maxLength={24}
                    />
                  </label>
                  <label className="branch-form-wide">
                    <MapPin size={17} />
                    <input
                      value={form.address}
                      onChange={(event) => setForm((current) => ({ ...current, address: event.target.value }))}
                      placeholder={t("settings.address")}
                    />
                  </label>
                  <label>
                    <input
                      value={form.phone}
                      onChange={(event) => setForm((current) => ({ ...current, phone: event.target.value }))}
                      placeholder={t("settings.phone")}
                    />
                  </label>
                  {form.id && (
                    <label className="branch-active-toggle">
                      <input
                        checked={form.isActive}
                        onChange={(event) => setForm((current) => ({ ...current, isActive: event.target.checked }))}
                        type="checkbox"
                      />
                      {t("settings.activeBranch")}
                    </label>
                  )}
                </div>
                <div className="branch-form-actions">
                  <button type="button" onClick={() => void saveBranch()} disabled={loading}>
                    {form.id ? <Pencil size={17} /> : <Plus size={17} />}
                    {form.id ? t("settings.saveBranch") : t("settings.addBranch")}
                  </button>
                  {form.id && (
                    <button type="button" className="secondary" onClick={() => setForm(emptyBranchForm())} disabled={loading}>
                      <X size={17} />
                      {t("settings.cancel")}
                    </button>
                  )}
                </div>
              </section>

              <section className="branch-list" aria-label={t("settings.shopBranches")}>
                {branches.map((branch) => (
                  <article key={branch.id} className={`${branch.id === activeBranch?.id ? "current" : ""} ${!branch.isActive ? "inactive" : ""}`}>
                    <div>
                      <strong>{branch.name}</strong>
                      <span>{branch.code ?? t("settings.noCode")}{branch.isDefault ? t("settings.mainBranch") : ""}</span>
                      {(branch.address || branch.phone) && <small>{[branch.address, branch.phone].filter(Boolean).join(" · ")}</small>}
                    </div>
                    <div>
                      <span className={branch.isActive ? "status-chip" : "status-chip muted"}>{branch.isActive ? t("settings.active") : t("settings.inactive")}</span>
                      <button type="button" onClick={() => editBranch(branch)} title={t("settings.editNamed", { name: branch.name })} disabled={loading}>
                        <Pencil size={16} />
                      </button>
                    </div>
                  </article>
                ))}
              </section>
            </div>

            {multiBranchEnabled && activeBranches.length > 1 && activeBranch && (
              <section className="branch-transfer-panel">
                <header>
                  <div>
                    <ArrowRightLeft size={19} />
                    <strong>Transfer stock from {activeBranch.name}</strong>
                  </div>
                  <span>{t("settings.transfersUpdateBothBranchLedgersAnd")}</span>
                </header>
                <div className="branch-transfer-grid">
                  <select
                    value={transfer.productId}
                    onChange={(event) => setTransfer((current) => ({ ...current, productId: event.target.value, variantId: "" }))}
                  >
                    <option value="">{t("settings.productWithStock")}</option>
                    {products.filter((product) => product.stock > 0).map((product) => (
                      <option key={product.id} value={product.id}>
                        {product.name} · {product.stock}
                      </option>
                    ))}
                  </select>
                  {(products.find((product) => product.id === transfer.productId)?.variants?.length ?? 0) > 0 && (
                    <select
                      value={transfer.variantId}
                      onChange={(event) => setTransfer((current) => ({ ...current, variantId: event.target.value }))}
                      aria-label={t("trade.variants")}
                    >
                      <option value="">{t("settings.nonVariantStock")}</option>
                      {(products.find((product) => product.id === transfer.productId)?.variants ?? []).map((variant) => (
                        <option key={variant.id} value={variant.id}>
                          {variant.label} · {variant.stock}
                        </option>
                      ))}
                    </select>
                  )}
                  <select
                    value={transfer.destinationBranchId}
                    onChange={(event) => setTransfer((current) => ({ ...current, destinationBranchId: event.target.value }))}
                  >
                    <option value="">{t("settings.destinationBranch")}</option>
                    {activeBranches.filter((branch) => branch.id !== activeBranch.id).map((branch) => (
                      <option key={branch.id} value={branch.id}>{branch.name}</option>
                    ))}
                  </select>
                  <input
                    value={transfer.quantity}
                    onChange={(event) => setTransfer((current) => ({ ...current, quantity: event.target.value }))}
                    inputMode="decimal"
                    placeholder={t("settings.quantity")}
                  />
                  <input
                    value={transfer.reason}
                    onChange={(event) => setTransfer((current) => ({ ...current, reason: event.target.value }))}
                    placeholder={t("settings.referenceOrNote")}
                  />
                  <button type="button" onClick={() => void transferStock()} disabled={loading || !products.some((product) => product.stock > 0)}>
                    <ArrowRightLeft size={17} />
                    {t("settings.transferStock")}
                  </button>
                </div>
              </section>
            )}
          </>
        )}
        {note && <p className="admin-provision-note">{note}</p>}
      </article>
    </section>
  );
}
