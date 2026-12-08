import { useEffect, useState } from "react";

const read = () => (window.location.hash.replace(/^#\/?/, "") || "runs").split("/").map(decodeURIComponent);

let guard: (() => boolean) | null = null;
let skipGuard = false;
let lastHash = typeof window !== "undefined" ? window.location.hash : "";
const subs = new Set<(r: string[]) => void>();
if (typeof window !== "undefined") {
  window.addEventListener("hashchange", () => {
    // A page with unsaved work can veto leaving it; put the old address back without a new history entry.
    const skip = skipGuard; skipGuard = false;
    if (!skip && guard && !guard()) { history.replaceState(null, "", lastHash || "#/"); return; }
    lastHash = window.location.hash;
    const r = read();
    subs.forEach((f) => f(r));
  });
}

/** Ask before navigating away while `shouldBlock()` is true. Returns a cleanup function. */
export function setLeaveGuard(shouldBlock: () => boolean, message = "You have unsaved changes. Leave without saving?") {
  guard = () => !shouldBlock() || confirm(message);
  return () => { guard = null; };
}

export function useRoute(): string[] {
  const [r, setR] = useState(read);
  useEffect(() => { subs.add(setR); return () => { subs.delete(setR); }; }, []);
  return r;
}

export const navigate = (path: string) => { window.location.hash = "#/" + path.replace(/^\//, ""); };

/** Navigate without the leave guard (after a save, for example). */
export const navigateNow = (path: string) => {
  const target = "#/" + path.replace(/^\//, "");
  if (window.location.hash === target) return;
  skipGuard = true;
  window.location.hash = target;
};

export function Link(p: { to: string; className?: string; children: React.ReactNode; title?: string }) {
  return <a href={"#/" + p.to.replace(/^\//, "")} className={p.className} title={p.title}>{p.children}</a>;
}
