import { Download, FileSpreadsheet, FileUp, X } from "lucide-react";
import { useRef, useState } from "react";
import { isSupabaseUuid } from "../services/catalogService";
import { queueCatalogOperation } from "../services/offlineQueue";
import { isSupabaseConfigured } from "../services/supabase";
import { syncQueuedCatalogOperations } from "../services/syncService";
import { usePOSStore } from "../stores/posStore";
import type { Product } from "../types/pos";
import {
  MAX_IMPORT_ROWS,
  planProductImport,
  productCsvTemplate,
  productsToCsv,
  type ProductImportPlan
} from "../utils/productCsv";

const MAX_FILE_BYTES = 10 * 1024 * 1024;
const PREVIEW_ROW_LIMIT = 200;

function todayInYangon() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Yangon", year: "numeric", month: "2-digit", day: "2-digit"
  }).formatToParts(new Date());
  const get = (key: string) => parts.find((part) => part.type === key)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

function downloadCsv(name: string, contents: string) {
  const blob = new Blob([contents], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = name;
  anchor.click();
  URL.revokeObjectURL(url);
}

interface ImportResult {
  created: number;
  duplicatesSkipped: number;
  errorRowsSkipped: number;
  failed: number;
  note: string;
}

export function ProductCsvPanel() {
  const products = usePOSStore((state) => state.products);
  const counters = usePOSStore((state) => state.counters);
  const activeCounterId = usePOSStore((state) => state.activeCounterId);
  const forceOffline = usePOSStore((state) => state.forceOffline);
  const createProduct = usePOSStore((state) => state.createProduct);
  const defaultCounterId = activeCounterId === "all" ? counters[0]?.id ?? "general" : activeCounterId;
  const defaultCounterName = counters.find((counter) => counter.id === defaultCounterId)?.name;

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [fileName, setFileName] = useState("");
  const [fileText, setFileText] = useState("");
  const [plan, setPlan] = useState<ProductImportPlan | null>(null);
  const [planStaleNote, setPlanStaleNote] = useState("");
  const [applying, setApplying] = useState(false);
  const [progress, setProgress] = useState("");
  const [result, setResult] = useState<ImportResult | null>(null);

  const resetImport = () => {
    setPlan(null);
    setFileText("");
    setPlanStaleNote("");
    setFileName("");
    setResult(null);
    setProgress("");
    if (fileInputRef.current) {
      fileInputRef.current.value = "";
    }
  };

  const handleFile = async (file: File | undefined) => {
    if (!file) {
      return;
    }
    setResult(null);
    setFileName(file.name);
    if (file.size > MAX_FILE_BYTES) {
      setPlan({
        rows: [],
        fileError: `This file is ${(file.size / 1024 / 1024).toFixed(1)} MB. Import a CSV under 10 MB (at most ${MAX_IMPORT_ROWS.toLocaleString()} product rows).`,
        fileWarnings: [],
        blankRowsSkipped: 0,
        readyCount: 0,
        duplicateCount: 0,
        errorCount: 0
      });
      return;
    }
    const text = await file.text();
    setFileText(text);
    setPlanStaleNote("");
    setPlan(planProductImport(text, products, counters, defaultCounterId));
  };

  const applyImport = async () => {
    if (!plan || applying) {
      return;
    }
    // If the catalog changed while the preview was open (e.g. a product was
    // added by hand above), re-validate and ask for a fresh confirmation
    // instead of applying a stale plan.
    const freshPlan = planProductImport(fileText, products, counters, defaultCounterId);
    if (
      freshPlan.readyCount !== plan.readyCount ||
      freshPlan.duplicateCount !== plan.duplicateCount ||
      freshPlan.errorCount !== plan.errorCount
    ) {
      setPlan(freshPlan);
      setPlanStaleNote("The catalog changed since this preview was made, so the counts were refreshed. Review and confirm again.");
      return;
    }
    const readyInputs = freshPlan.rows.flatMap((row) =>
      row.status === "ready" && row.input ? [row.input] : []
    );
    if (!readyInputs.length) {
      return;
    }
    setApplying(true);
    setResult(null);
    let failed = 0;
    const created: Product[] = [];
    try {
      // Create locally first in one pass, then queue sync operations, then
      // sync once — the same store + offline-queue + RPC path as adding a
      // product by hand, so RLS and owner permissions apply unchanged.
      for (const input of readyInputs) {
        try {
          created.push(createProduct(input));
        } catch {
          failed += 1;
        }
      }

      let queued = 0;
      let queueError = "";
      const storeId = created.find((product) => product.storeId)?.storeId;
      if (isSupabaseConfigured && storeId && isSupabaseUuid(storeId)) {
        for (const product of created) {
          try {
            await queueCatalogOperation({
              localId: `product:${product.id}`,
              storeId,
              operation: "product_create",
              payload: product,
              createdAt: new Date().toISOString(),
              syncStatus: "queued"
            });
            queued += 1;
            if (queued % 250 === 0) {
              setProgress(`Saved ${created.length} products locally. Queued ${queued} of ${created.length} for sync…`);
              await new Promise((resolve) => setTimeout(resolve, 0));
            }
          } catch (error) {
            queueError = error instanceof Error ? error.message : "Local queue unavailable.";
            break;
          }
        }
      }

      let note = `${created.length} product${created.length === 1 ? "" : "s"} created locally.`;
      if (queueError) {
        note += ` Could not queue the Supabase sync: ${queueError}`;
      } else if (queued > 0 && storeId) {
        if (!forceOffline && navigator.onLine) {
          setProgress(`Syncing ${queued} products to Supabase…`);
          const sync = await syncQueuedCatalogOperations(storeId);
          note = sync.failed || sync.skippedReason || sync.synced === 0
            ? `${created.length} products are saved locally and queued for Supabase. ${sync.lastError ?? sync.skippedReason ?? "Sync will retry later."}`
            : `${created.length} products created and synced.`;
        } else {
          note = `${created.length} products are saved locally and queued for Supabase.`;
        }
      }

      setResult({
        created: created.length,
        duplicatesSkipped: plan.duplicateCount,
        errorRowsSkipped: plan.errorCount,
        failed,
        note
      });
      setPlan(null);
      setFileText("");
      setPlanStaleNote("");
      setFileName("");
      if (fileInputRef.current) {
        fileInputRef.current.value = "";
      }
    } finally {
      setApplying(false);
      setProgress("");
    }
  };

  const previewRows = plan?.rows.slice(0, PREVIEW_ROW_LIMIT) ?? [];

  return (
    <article className="product-create-panel product-csv-panel">
      <header>
        <FileSpreadsheet size={20} />
        <strong>Import / export products (CSV)</strong>
      </header>
      <p className="product-csv-help">
        Export the full catalog, or import new products from a spreadsheet (up to {MAX_IMPORT_ROWS.toLocaleString()} rows).
        Import only creates: a row whose SKU, barcode, or QR code already exists is skipped and reported — existing
        products are never overwritten. Edit prices in the product list and change stock in the Stock workspace.
        Rows without a counter go to {defaultCounterName ? `the ${defaultCounterName} counter` : "the selected counter"}.
        Variants and batch/serial tracking are not part of the CSV.
      </p>
      <div className="product-csv-actions">
        <button
          className="form-secondary-action"
          type="button"
          disabled={!products.length || applying}
          onClick={() => downloadCsv(`nexamint-products-${todayInYangon()}.csv`, productsToCsv(products, counters))}
        >
          <Download size={17} />
          Export all {products.length} products
        </button>
        <button
          className="form-secondary-action"
          type="button"
          disabled={applying}
          onClick={() => downloadCsv("nexamint-product-import-template.csv", productCsvTemplate(defaultCounterName))}
        >
          <Download size={17} />
          Download template
        </button>
        <button
          className="form-secondary-action"
          type="button"
          disabled={applying}
          onClick={() => fileInputRef.current?.click()}
        >
          <FileUp size={17} />
          Choose CSV to import
        </button>
        <input
          ref={fileInputRef}
          type="file"
          accept=".csv,.tsv,text/csv,text/tab-separated-values"
          hidden
          onChange={(event) => void handleFile(event.target.files?.[0])}
        />
      </div>

      {plan && (
        <div className="product-csv-preview">
          <p className="admin-provision-note">
            {fileName}: {plan.readyCount} ready to import, {plan.duplicateCount} duplicate
            {plan.duplicateCount === 1 ? "" : "s"} to skip, {plan.errorCount} row
            {plan.errorCount === 1 ? "" : "s"} with errors
            {plan.blankRowsSkipped ? `, ${plan.blankRowsSkipped} blank row${plan.blankRowsSkipped === 1 ? "" : "s"} ignored` : ""}.
            Nothing has been imported yet — review below, then confirm.
          </p>
          {planStaleNote && <p className="admin-provision-note error">{planStaleNote}</p>}
          {plan.fileWarnings.map((warning) => (
            <p key={warning} className="admin-provision-note">{warning}</p>
          ))}
          {plan.fileError && <p className="admin-provision-note error">{plan.fileError}</p>}

          {previewRows.length > 0 && (
            <div className="product-table product-csv-table">
              <table>
                <thead>
                  <tr>
                    <th>Row</th>
                    <th>Product</th>
                    <th>SKU / barcode</th>
                    <th>Price</th>
                    <th>Stock</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {previewRows.map((row) => (
                    <tr key={row.rowNumber}>
                      <td>{row.rowNumber}</td>
                      <td>
                        <strong>{row.name || "(no name)"}</strong>
                        {row.input?.nameMm && <span>{row.input.nameMm}</span>}
                      </td>
                      <td>
                        <strong>{row.sku || "—"}</strong>
                        <span>{row.barcode || "No barcode"}</span>
                      </td>
                      <td>{row.priceText || "—"}</td>
                      <td>{row.stockText || "0"}</td>
                      <td>
                        <span className={`import-status-badge ${row.status}`}>
                          {row.status === "ready" ? "Ready" : row.status === "duplicate" ? "Duplicate — skip" : "Error — skip"}
                        </span>
                        {row.duplicateReason && <span>{row.duplicateReason}</span>}
                        {row.errors.map((error) => (
                          <span key={error} className="import-row-error">{error}</span>
                        ))}
                        {row.warnings.map((warning) => (
                          <span key={warning}>{warning}</span>
                        ))}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {plan.rows.length > PREVIEW_ROW_LIMIT && (
            <p className="product-csv-help">
              Showing the first {PREVIEW_ROW_LIMIT} of {plan.rows.length.toLocaleString()} rows. The counts above cover the whole file.
            </p>
          )}

          <div className="product-form-actions">
            <button
              className="admin-primary"
              type="button"
              disabled={!plan.readyCount || applying}
              onClick={() => void applyImport()}
            >
              <FileUp size={18} />
              {applying ? "Importing…" : `Import ${plan.readyCount} product${plan.readyCount === 1 ? "" : "s"}`}
            </button>
            <button className="form-secondary-action" type="button" disabled={applying} onClick={resetImport}>
              <X size={18} />
              Cancel
            </button>
          </div>
          {progress && <p className="admin-provision-note">{progress}</p>}
        </div>
      )}

      {result && (
        <p className="admin-provision-note">
          Import finished: {result.created} created, {result.duplicatesSkipped} duplicates skipped,{" "}
          {result.errorRowsSkipped} error rows skipped
          {result.failed ? `, ${result.failed} failed` : ""}. {result.note}
        </p>
      )}
    </article>
  );
}
