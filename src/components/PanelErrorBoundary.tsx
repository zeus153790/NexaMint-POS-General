import { Component, type ErrorInfo, type ReactNode } from "react";
import { createTranslator, type Language } from "../i18n/strings";
import { useLanguageStore } from "../i18n/language";
import { reportClientError } from "../services/errorBeacon";

interface PanelErrorBoundaryProps {
  children: ReactNode;
  /** Changing this value (e.g. switching tabs) clears a caught error. */
  resetKey?: string;
}

interface PanelErrorBoundaryState {
  error: Error | null;
  resetKey?: string;
}

/**
 * A crashing panel must never white-screen the whole till. The workspace
 * is wrapped in this boundary: a render error shows a message with a
 * retry button, and the cashier can switch to another tab to recover.
 * The class component reads the language store directly (hooks are not
 * available here) and re-renders its fallback when retried.
 */
export class PanelErrorBoundary extends Component<PanelErrorBoundaryProps, PanelErrorBoundaryState> {
  state: PanelErrorBoundaryState = { error: null, resetKey: this.props.resetKey };

  static getDerivedStateFromError(error: Error): Partial<PanelErrorBoundaryState> {
    return { error };
  }

  static getDerivedStateFromProps(
    props: PanelErrorBoundaryProps,
    state: PanelErrorBoundaryState
  ): Partial<PanelErrorBoundaryState> | null {
    if (props.resetKey !== state.resetKey) {
      return { error: null, resetKey: props.resetKey };
    }
    return null;
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    // Keep the failure visible in the console for support/debugging;
    // the shop-facing UI only shows the friendly fallback below.
    console.error("Panel crashed:", error, info.componentStack);
    // S2: also beacon it to Supabase so Zeus sees shop crashes without
    // opening devtools on the tablet. Fail-silent.
    void reportClientError("panel", error);
  }

  private retry = () => {
    this.setState({ error: null });
  };

  render() {
    if (!this.state.error) return this.props.children;
    const language: Language = useLanguageStore.getState().language;
    const t = createTranslator(language);
    return (
      <div className="panel-error" role="alert">
        <h2>{t("common.panelErrorTitle")}</h2>
        <p>{t("common.panelErrorBody")}</p>
        <button type="button" className="secondary-action" onClick={this.retry}>
          {t("common.panelErrorRetry")}
        </button>
      </div>
    );
  }
}
