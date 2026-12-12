// A readable message instead of a blank page when something throws while
// rendering. The app-wide boundary offers a reload; the one around each page
// also offers the markets list, and is reset by navigating.

import { Component, type ErrorInfo, type ReactNode } from "react";
import { href } from "../lib/router";

interface Props {
  children: ReactNode;
  /** "page": one page failed and the header still works; "app": nothing else is shown. */
  scope: "app" | "page";
}

interface State {
  error: Error | null;
}

export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: unknown): State {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  componentDidCatch(error: unknown, info: ErrorInfo): void {
    console.error("Verdict could not show this page:", error, info.componentStack);
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    const body = (
      <div className="card err-screen" role="alert">
        <span className="eyebrow">Error</span>
        <h1>{this.props.scope === "app" ? "Verdict could not start" : "This page could not be shown"}</h1>
        <p>Something went wrong in the app while showing it. Reloading usually helps.</p>
        <p className="mono small muted break">{error.message || error.name}</p>
        <div className="row gap wrap">
          <button type="button" className="btn primary" onClick={() => window.location.reload()}>
            Reload
          </button>
          {this.props.scope === "page" && (
            <a className="btn" href={href.markets}>
              Go to markets
            </a>
          )}
        </div>
      </div>
    );
    return this.props.scope === "app" ? <div className="main">{body}</div> : body;
  }
}
