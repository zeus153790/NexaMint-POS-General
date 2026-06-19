import { Check, Plus, Trash2 } from "lucide-react";
import { useState, type CSSProperties } from "react";
import { usePOSStore } from "../stores/posStore";

const counterColors = ["#0f766e", "#2563eb", "#16a34a", "#f59e0b", "#d946ef", "#64748b", "#dc2626"];

export function CounterManager() {
  const counters = usePOSStore((state) => state.counters);
  const createCounter = usePOSStore((state) => state.createCounter);
  const updateCounter = usePOSStore((state) => state.updateCounter);
  const deleteCounter = usePOSStore((state) => state.deleteCounter);
  const [name, setName] = useState("");
  const [accent, setAccent] = useState(counterColors[0]);
  const [note, setNote] = useState("");

  const submitCounter = () => {
    const counterName = name.trim();
    if (!counterName) {
      setNote("Counter name is required.");
      return;
    }

    const counter = createCounter({ name: counterName, accent });
    setName("");
    setNote(`${counter.name} counter is ready.`);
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
        <input value={name} onChange={(event) => setName(event.target.value)} placeholder="New counter name" />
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
        <button type="button" onClick={submitCounter}>
          <Plus size={18} />
          Add counter
        </button>
      </div>

      <div className="counter-edit-list">
        {counters.map((counter) => (
          <div key={counter.id}>
            <input
              value={counter.name}
              onChange={(event) => updateCounter(counter.id, { name: event.target.value })}
              aria-label={`${counter.name} counter name`}
            />
            <input
              type="color"
              value={counter.accent}
              onChange={(event) => updateCounter(counter.id, { accent: event.target.value })}
              aria-label={`${counter.name} counter color`}
            />
            <span style={{ "--counter-color": counter.accent } as CSSProperties}>{counter.name}</span>
            <button
              type="button"
              onClick={() => deleteCounter(counter.id)}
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
