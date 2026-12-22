import type { Intervention } from "../api";
import { InterventionCard, openRequests } from "../components/InterventionCard";
import { Empty, Skeleton, useTicker } from "../components/ui";

export function InboxPage({ items, reload }: { items?: Intervention[]; reload: () => Promise<void> }) {
  useTicker(!!items?.length);
  return (
    <div className="page narrow">
      <div className="page-head"><h1>Inbox</h1><span className="sub">Approvals, questions and scheduled checks</span></div>
      {!items ? <Skeleton rows={2} /> : !items.length ? (
        <div className="card"><Empty icon="check" title="Nothing needs you">Requests from your workflows will appear here.</Empty></div>
      ) : openRequests(items).map((iv) => <InterventionCard key={iv.id} iv={iv} inbox onDone={reload} />)}
    </div>
  );
}
