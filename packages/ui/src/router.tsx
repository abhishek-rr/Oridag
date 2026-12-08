import { useEffect, useState } from "react";

export function useRoute(): string[] {
  const read = () => (window.location.hash.replace(/^#\/?/, "") || "runs").split("/").map(decodeURIComponent);
  const [r, setR] = useState(read);
  useEffect(() => {
    const f = () => setR(read());
    window.addEventListener("hashchange", f);
    return () => window.removeEventListener("hashchange", f);
  }, []);
  return r;
}

export const navigate = (path: string) => { window.location.hash = "#/" + path.replace(/^\//, ""); };

export function Link(p: { to: string; className?: string; children: React.ReactNode; title?: string }) {
  return <a href={"#/" + p.to.replace(/^\//, "")} className={p.className} title={p.title}>{p.children}</a>;
}
