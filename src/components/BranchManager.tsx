import { useLiveRefresh } from "../hooks/useLiveRefresh";
import { ArrowRightLeft, Building2, MapPin, Pencil, Plus, RefreshCw, Store, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { isSupabaseUuid } from "../services/catalogService";
import { listStoreBranches, saveStoreBranch, transferBranchInventory } from "../services/branchService";
import { isSupabaseConfigured } from "../services/supabase";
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
  const [transfer, setTransfer] = useState({ destinationBranchId: "", productId: "", quantity: "", reason: "" });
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
      setNote(result.error ?? result.skippedReason ?? "Could not load branches.");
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
      setNote("Branch name is required.");
      return;
    }
    if (!canManageBranches) {
      setNote("Connect this shop to Supabase before managing branches.");
      return;
    }
    if (!form.id && !multiBranchEnabled) {
      setNote("Ask the platform administrator to enable Multi-branch before adding another location.");
      return;
    }

    setLoading(true);
    setNote("");
    try {
      const result = await saveStoreBranch(storeId, form);
      if (!result.branch) {
        setNote(result.error ?? result.skippedReason ?? "Could not save the branch.");
        return;
      }

      await refresh();
      setForm(emptyBranchForm());
      setNote(`${result.branch.name} saved.`);
      onChanged?.();
    } catch (error) {
      setNote(errorText(error, "Could not save the branch."));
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
      setNote("Choose an active source branch.");
      return;
    }
    const quantity = Number(transfer.quantity);
    if (!transfer.destinationBranchId || !transfer.productId || !Number.isFinite(quantity) || quantity <= 0) {
      setNote("Choose a product, destination branch, and quantity greater than zero.");
      return;
    }

    setLoading(true);
    setNote("");
    try {
      const result = await transferBranchInventory(storeId, {
        sourceBranchId: activeBranch.id,
        destinationBranchId: transfer.destinationBranchId,
        productId: transfer.productId,
        quantity,
        reason: transfer.reason
      });
      if (!result.result) {
        setNote(result.error ?? result.skippedReason ?? "Could not transfer branch stock.");
        return;
      }

      const movedProduct = products.find((product) => product.id === transfer.productId);
      const destination = activeBranches.find((branch) => branch.id === transfer.destinationBranchId);
      setTransfer((current) => ({ ...current, productId: "", quantity: "", reason: "" }));
      setNote(`${movedProduct?.name ?? "Stock"} moved to ${destination?.name ?? "the selected branch"}.`);
      onChanged?.();
    } catch (error) {
      setNote(errorText(error, "Could not transfer branch stock."));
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
            <strong>Branch locations</strong>
          </div>
          <button type="button" className="icon-toggle" onClick={() => void refresh()} title="Refresh branches" disabled={loading}>
            <RefreshCw size={17} />
          </button>
        </header>

        {!canManageBranches ? (
          <p className="empty-note">Connect this shop to Supabase to manage branch locations and branch stock.</p>
        ) : (
          <>
            <div className="branch-management-grid">
              <section className="branch-form-panel">
                <h2>{form.id ? "Edit branch" : "Add branch"}</h2>
                <div className="branch-form-grid">
                  <label>
                    <Store size={17} />
                    <input
                      value={form.name}
                      onChange={(event) => setForm((current) => ({ ...current, name: event.target.value }))}
                      placeholder="Branch name"
                      maxLength={100}
                    />
                  </label>
                  <label>
                    <input
                      value={form.code}
                      onChange={(event) => setForm((current) => ({ ...current, code: event.target.value.toUpperCase() }))}
                      placeholder="Code"
                      maxLength={24}
                    />
                  </label>
                  <label className="branch-form-wide">
                    <MapPin size={17} />
                    <input
                      value={form.address}
                      onChange={(event) => setForm((current) => ({ ...current, address: event.target.value }))}
                      placeholder="Address"
                    />
                  </label>
                  <label>
                    <input
                      value={form.phone}
                      onChange={(event) => setForm((current) => ({ ...current, phone: event.target.value }))}
                      placeholder="Phone"
                    />
                  </label>
                  {form.id && (
                    <label className="branch-active-toggle">
                      <input
                        checked={form.isActive}
                        onChange={(event) => setForm((current) => ({ ...current, isActive: event.target.checked }))}
                        type="checkbox"
                      />
                      Active branch
                    </label>
                  )}
                </div>
                <div className="branch-form-actions">
                  <button type="button" onClick={() => void saveBranch()} disabled={loading}>
                    {form.id ? <Pencil size={17} /> : <Plus size={17} />}
                    {form.id ? "Save branch" : "Add branch"}
                  </button>
                  {form.id && (
                    <button type="button" className="secondary" onClick={() => setForm(emptyBranchForm())} disabled={loading}>
                      <X size={17} />
                      Cancel
                    </button>
                  )}
                </div>
              </section>

              <section className="branch-list" aria-label="Shop branches">
                {branches.map((branch) => (
                  <article key={branch.id} className={`${branch.id === activeBranch?.id ? "current" : ""} ${!branch.isActive ? "inactive" : ""}`}>
                    <div>
                      <strong>{branch.name}</strong>
                      <span>{branch.code ?? "No code"}{branch.isDefault ? " · Main branch" : ""}</span>
                      {(branch.address || branch.phone) && <small>{[branch.address, branch.phone].filter(Boolean).join(" · ")}</small>}
                    </div>
                    <div>
                      <span className={branch.isActive ? "status-chip" : "status-chip muted"}>{branch.isActive ? "Active" : "Inactive"}</span>
                      <button type="button" onClick={() => editBranch(branch)} title={`Edit ${branch.name}`} disabled={loading}>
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
                  <span>Transfers update both branch ledgers and the movement history.</span>
                </header>
                <div className="branch-transfer-grid">
                  <select
                    value={transfer.productId}
                    onChange={(event) => setTransfer((current) => ({ ...current, productId: event.target.value }))}
                  >
                    <option value="">Product with stock</option>
                    {products.filter((product) => product.stock > 0).map((product) => (
                      <option key={product.id} value={product.id}>
                        {product.name} · {product.stock}
                      </option>
                    ))}
                  </select>
                  <select
                    value={transfer.destinationBranchId}
                    onChange={(event) => setTransfer((current) => ({ ...current, destinationBranchId: event.target.value }))}
                  >
                    <option value="">Destination branch</option>
                    {activeBranches.filter((branch) => branch.id !== activeBranch.id).map((branch) => (
                      <option key={branch.id} value={branch.id}>{branch.name}</option>
                    ))}
                  </select>
                  <input
                    value={transfer.quantity}
                    onChange={(event) => setTransfer((current) => ({ ...current, quantity: event.target.value }))}
                    inputMode="decimal"
                    placeholder="Quantity"
                  />
                  <input
                    value={transfer.reason}
                    onChange={(event) => setTransfer((current) => ({ ...current, reason: event.target.value }))}
                    placeholder="Reference or note"
                  />
                  <button type="button" onClick={() => void transferStock()} disabled={loading || !products.some((product) => product.stock > 0)}>
                    <ArrowRightLeft size={17} />
                    Transfer stock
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
