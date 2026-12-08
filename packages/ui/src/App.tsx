import { useResource, useConnected } from "./api";
import { useRoute, Link } from "./router";
import { Icon } from "./icons";
import { Toasts } from "./components/ui";
import { RunsPage } from "./pages/Runs";
import { RunDetailPage } from "./pages/RunDetail";
import { WorkflowsPage } from "./pages/Workflows";
import { EditorPage } from "./pages/Editor";
import { InboxPage } from "./pages/Inbox";
import { SettingsPage } from "./pages/Settings";

export function App() {
  const route = useRoute();
  const connected = useConnected();
  const { data: inbox } = useResource<unknown[]>("/v1/interventions?status=open", (e) => e.type.startsWith("intervention."));
  const [section, a, b] = route;
  const nav = (to: string, icon: string, label: string, badge?: number) => (
    <Link to={to} className={`nav ${section === to ? "active" : ""}`}><Icon name={icon} /><span>{label}</span>{badge ? <span className="badge">{badge}</span> : null}</Link>
  );
  let page;
  if (section === "runs" && a) page = <RunDetailPage runId={a} stepParam={b} />;
  else if (section === "workflows" && a) page = <EditorPage key={a} id={a} />;
  else if (section === "workflows") page = <WorkflowsPage />;
  else if (section === "inbox") page = <InboxPage />;
  else if (section === "settings") page = <SettingsPage />;
  else page = <RunsPage />;
  return (
    <div className="app">
      <nav className="sidebar">
        <div className="brand"><span className="brand-mark"><Icon name="workflows" size={15} /></span><span>Oridag</span></div>
        {nav("runs", "runs", "Runs")}
        {nav("workflows", "workflows", "Workflows")}
        {nav("inbox", "inbox", "Inbox", inbox?.length)}
        {nav("settings", "settings", "Settings")}
        <div className="sidebar-foot" title={connected ? "Connected to the Oridag daemon" : "Not connected"}><span className={`live-dot ${connected ? "" : "off"}`} /><span>{connected ? "Daemon running" : "Reconnecting…"}</span></div>
      </nav>
      <main className="main">{page}</main>
      <Toasts />
    </div>
  );
}
