import { Check, Plus, Trash2 } from "lucide-react";
import { useState, type CSSProperties } from "react";
import { isSupabaseUuid } from "../services/catalogService";
import { queueCatalogOperation } from "../services/offlineQueue";
import { isSupabaseConfigured } from "../services/supabase";
import { syncQueuedCatalogOperations } from "../services/syncService";
import { usePOSStore } from "../stores/posStore";

const counterColors = ["#0f766e", "#2563eb", "#16a34a", "#f59e0b", "#d946ef", "#64748b", "#dc2626"];

export function CounterManager() {
  const counters = usePOSStore((state) => state.counters);
  const clients = usePOSStore((state) => state.clients);
  const activeClientId = usePOSStore((state) => state.activeClientId);
  const createCounter = usePOSStore((state) => state.createCounter);
  const updateCounter = usePOSStore((state) => state.updateCounter);
  const deleteCounter = usePOSStore((state) => state.deleteCounter);
  const forceOffline = usePOSStore((state) => state.forceOffline);
  const [name, setName] = useState("");
  const [accent, setAccent] = useState(counterColors[0]);
  const [note, setNote] = useState("");
  const activeClient = clients.find((client) => client.id === activeClientId);

  const persistCounter = async (counter: { id: string; name: string; accent: string }) => {
    const storeId = activeClient?.storeId;
    if (!isSupabaseConfigured || !isSupabaseUuid(storeId) || !isSupabaseUuid(counter.id)) {
      setNote(`${counter.name} is saved locally.`);
      return;
    }

    try {
      await queueCatalogOperation({
        localId: `counter:${counter.id}`,
        storeId,
        operation: "counter_upsert",
        payload: counter,
        createdAt: new Date().toISOString(),
        syncStatus: "queued"
      });
      if (!forceOffline && navigator.onLine) {
        const result = await syncQueuedCatalogOperations(storeId);
        setNote(
          result.failed || result.skippedReason || result.synced === 0
            ? `${counter.name} is saved locally and queued for Supabase. ${result.lastError ?? "Sync will retry later."}`
            : `${counter.name} counter is synced.`
        );
      } else {
        setNote(`${counter.name} is saved locally and queued for Supabase.`);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "Local queue unavailable.";
      setNote(`${counter.name} is saved locally. Could not queue the Supabase sync: ${message}`);
    }
  };

  const submitCounter = async () => {
    const counterName = name.trim();
    if (!counterName) {
      setNote("Counter name is required.");
      return;
    }
    if (counterName.length > 80) {
      setNote("Counter names can be up to 80 characters.");
      return;
    }
    if (counters.some((counter) => counter.name.trim().toLowerCase() === counterName.toLowerCase())) {
      setNote("A counter with this name already exists for this shop.");
      return;
    }

    const counter = createCounter({ name: counterName, accent });
    setName("");
    await persistCounter(counter);
  };

  const changeCounter = (counterId: string, values: { name?: string; accent?: string }, sync = false) => {
    const current = counters.find((counter) => counter.id === counterId);
    if (!current) {
      return;
    }
    const requestedName = values.name?.trim();
    if (
      requestedName &&
      counters.some((counter) => counter.id !== counterId && counter.name.trim().toLowerCase() === requestedName.toLowerCase())
    ) {
      setNote("Counter names must be unique for this shop.");
      return;
    }
    const next = {
      ...current,
      ...values,
      name: requestedName || current.name
    };
    updateCounter(counterId, { ...values, name: requestedName || current.name });
    if (sync) {
      void persistCounter(next);
    }
  };

  const removeCounter = async (counterId: string) => {
    if (counters.length <= 1) {
      return;
    }

    const counter = counters.find((item) => item.id === counterId);
    const fallback = counters.find((item) => item.id !== counterId);
    if (!counter || !fallback) {
      return;
    }

    if (!window.confirm(`Retire ${counter.name}? Products will move to ${fallback.name}.`)) {
      return;
    }

    const storeId = activeClient?.storeId;
    let resultNote = "";
    if (isSupabaseConfigured && isSupabaseUuid(storeId) && isSupabaseUuid(counterId) && isSupabaseUuid(fallback.id)) {
      try {
        await queueCatalogOperation({
          localId: `counter-retire:${counterId}`,
          storeId,
          operation: "counter_retire",
          payload: { counterId, fallbackCounterId: fallback.id },
          createdAt: new Date().toISOString(),
          syncStatus: "queued"
        });
        if (!forceOffline && navigator.onLine) {
          const result = await syncQueuedCatalogOperations(storeId);
          resultNote = result.failed || result.skippedReason || result.synced === 0
            ? `${counter.name} is retired locally and queued for Supabase. ${result.lastError ?? "Sync will retry later."}`
            : `${counter.name} is retired and synced. Products moved to ${fallback.name}.`;
        } else {
          resultNote = `${counter.name} is retired locally and queued for Supabase.`;
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : "Local queue unavailable.";
        resultNote = `${counter.name} is retired locally. Could not queue the Supabase sync: ${message}`;
      }
    }

    deleteCounter(counterId);
    setNote(resultNote || (
      isSupabaseConfigured && isSupabaseUuid(storeId)
        ? `${counter.name} retired. Products moved to ${fallback.name}; the change will sync when online.`
        : `${counter.name} was removed locally and products moved to ${fallback.name}.`
    ));
  };

  return (
    <article className="counter-manager">
      <header>
        <Check size={20} />
        <div>
          <strong>Counters / departments</strong>
          <span>Customize sections like clothing, accessories, food, parts, or upstairs counter.</span>
        </div>
      </header>

      <div className="counter-create-row">
        <input
          value={name}
          onChange={(event) => setName(event.target.value)}
          placeholder="New counter name"
          maxLength={80}
        />
        <div className="color-swatches" aria-label="Counter color">
          {counterColors.map((color) => (
            <button
              key={color}
              className={accent === color ? "active" : ""}
              type="button"
              onClick={() => setAccent(color)}
              style={{ "--counter-color": color } as CSSProperties}
              title={color}
            />
          ))}
        </div>
        <button type="button" onClick={() => void submitCounter()}>
          <Plus size={18} />
          Add counter
        </button>
      </div>

      <div className="counter-edit-list">
        {counters.map((counter) => (
          <div key={counter.id}>
            <input
              value={counter.name}
              onChange={(event) => changeCounter(counter.id, { name: event.target.value })}
              onBlur={(event) => changeCounter(counter.id, { name: event.target.value }, true)}
              aria-label={`${counter.name} counter name`}
              maxLength={80}
            />
            <input
              type="color"
              value={counter.accent}
              onChange={(event) => changeCounter(counter.id, { accent: event.target.value }, true)}
              aria-label={`${counter.name} counter color`}
            />
            <span style={{ "--counter-color": counter.accent } as CSSProperties}>{counter.name}</span>
            <button
              type="button"
              onClick={() => void removeCounter(counter.id)}
              disabled={counters.length <= 1}
              title="Remove counter"
            >
              <Trash2 size={16} />
            </button>
          </div>
        ))}
      </div>

      {note && <p className="admin-provision-note">{note}</p>}
    </article>
  );
}
