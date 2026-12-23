import { useResource, useConnected, type Intervention } from "./api";
import { useRoute, Link } from "./router";
import { Icon } from "./icons";
import { Toasts } from "./components/ui";
import { ColorLogo } from "./components/Logo";
import { signedOut, useHarnesses } from "./components/SignIn";
import { RunsPage } from "./pages/Runs";
import { RunDetailPage } from "./pages/RunDetail";
import { WorkflowsPage } from "./pages/Workflows";
import { EditorPage } from "./pages/Editor";
import { InboxPage } from "./pages/Inbox";
import { SettingsPage } from "./pages/Settings";

export function App() {
  const route = useRoute();
  const connected = useConnected();
  const { data: inbox, reload } = useResource<Intervention[]>("/v1/interventions?status=open", (e) => e.type.startsWith("intervention."));
  const { data: harnesses } = useHarnesses();
  const needSignIn = signedOut(harnesses).length > 0;
  const [section, a, b] = route;
  const nav = (to: string, icon: string, label: string, badge?: number, warn?: string) => (
    <Link to={to} className={`nav ${section === to ? "active" : ""}`}><Icon name={icon} size={19} /><span>{label}</span>
      {badge ? <span className="badge">{badge}</span> : warn ? <span className="badge" title={warn} data-testid="nav-warn">!</span> : null}</Link>
  );
  let page;
  if (section === "runs" && a) page = <RunDetailPage runId={a} stepParam={b} />;
  else if (section === "workflows" && a) page = <EditorPage key={a} id={a} />;
  else if (section === "workflows") page = <WorkflowsPage />;
  else if (section === "inbox") page = <InboxPage items={inbox} reload={reload} />;
  else if (section === "settings") page = <SettingsPage />;
  else page = <RunsPage />;
  return (
    <div className="app" onFocus={({ target }) => {
      if (target instanceof HTMLInputElement && target.type === "text") target.select();
    }}>
      <nav className="sidebar">
        <div className="brand"><span className="brand-mark"><ColorLogo size={24} /></span><span>Oridag</span></div>
        {nav("runs", "runs", "Runs")}
        {nav("workflows", "workflows", "Workflows")}
        {nav("inbox", "inbox", "Inbox", inbox?.filter(i => i.kind !== "waiting").length)}
        <div className="sidebar-foot">
          {nav("settings", "settings", "Settings", undefined, needSignIn ? "A harness isn't signed in" : undefined)}
          <div className="daemon-status" title={connected ? "Connected to the Oridag daemon" : "Not connected"}>
            <span className={`live-dot ${connected ? "" : "off"}`} aria-hidden="true" />
            <span>{connected ? "Daemon running" : "Reconnecting…"}</span>
          </div>
        </div>
      </nav>
      <main className="main">{page}</main>
      <Toasts />
    </div>
  );
}
